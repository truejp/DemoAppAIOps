/* Aurora Coffee Co. — storefront + Ops Console (vanilla JS, no build step). */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const eur = (cents) => `€${(cents / 100).toFixed(2)}`;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ineum = (...args) => typeof window.ineum === 'function' && window.ineum(...args);

  const state = {
    view: 'shop',
    products: [],
    roast: '',
    cart: new Map(), // productId -> { product, quantity }
    history: {},     // service -> [latency]
    last: null,      // previous /api/status snapshot (for transition events)
    trafficTimer: null,
  };

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      ...opts,
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status });
    return data;
  }

  function toast(msg, kind = 'ok') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.innerHTML = `<span>${kind === 'ok' ? '✅' : '⚠️'}</span><span>${esc(msg)}</span>`;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  // ------------------------------------------------------------------ navigation
  function show(view) {
    state.view = view;
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
    history.replaceState(null, '', `#${view}`);
    ineum('page', view);
    if (view === 'ops') refreshOps();
  }
  $$('[data-view]').forEach((el) => el.addEventListener('click', (e) => { e.preventDefault(); show(el.dataset.view); }));

  // ------------------------------------------------------------------ shop
  async function loadProducts() {
    const grid = $('#products');
    if (!state.products.length) grid.innerHTML = '<div class="skeleton"></div>'.repeat(8);
    try {
      const q = $('#search').value.trim();
      state.products = await api(`/api/products${q ? `?search=${encodeURIComponent(q)}` : ''}`);
      renderProducts();
    } catch (err) {
      grid.innerHTML = `<div class="empty glass"><h3>☁️ The catalog is taking a break</h3><p class="muted">${esc(err.message)} — our ops automation is probably on it already.</p><button class="btn ghost small" id="retry">Try again</button></div>`;
      $('#retry').onclick = loadProducts;
    }
  }

  function renderProducts() {
    const items = state.products.filter((p) => !state.roast || p.roast === state.roast);
    $('#products').innerHTML = items.length
      ? items.map((p) => `
        <article class="card glass" style="--hue:${p.hue}">
          <div class="art"><span class="roast">${esc(p.roast)} roast</span>${esc(p.emoji)}</div>
          <div><h3>${esc(p.name)}</h3><div class="origin">${esc(p.origin)} · ${esc(p.sku)}</div></div>
          <div class="notes">${esc(p.notes)}</div>
          <div class="row">
            <div><div class="price">${eur(p.price_cents)}</div><div class="stock ${p.stock < 20 ? 'low' : ''}">${p.stock > 0 ? `${p.stock} bags in stock` : 'Sold out'}</div></div>
            <button class="btn primary small" data-add="${p.id}" ${p.stock > 0 ? '' : 'disabled'}>Add</button>
          </div>
        </article>`).join('')
      : '<div class="empty glass muted">No coffees match that search.</div>';
  }

  async function loadRecommendations() {
    try {
      const recs = await api('/api/recommendations');
      $('#recommendations').innerHTML = recs.map((p) => `
        <div class="rec glass" style="--hue:${p.hue}" data-add="${p.id}">
          <div class="dot">${esc(p.emoji)}</div>
          <div><strong>${esc(p.name)}</strong><span>${esc(p.notes)}</span></div>
        </div>`).join('');
    } catch (_) {
      $('#recommendations').innerHTML = '<p class="muted">Recommendations unavailable right now.</p>';
    }
  }

  document.addEventListener('click', async (e) => {
    const add = e.target.closest('[data-add]');
    if (!add) return;
    const id = Number(add.dataset.add);
    let product = state.products.find((p) => p.id === id);
    if (!product) product = await api(`/api/products/${id}`).catch(() => null);
    if (!product) return toast('Could not load that product', 'bad');
    const line = state.cart.get(id) || { product, quantity: 0 };
    line.quantity += 1;
    state.cart.set(id, line);
    renderCart();
    toast(`${product.emoji} ${product.name} added to your bag`);
  });

  let searchTimer;
  $('#search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadProducts, 250); });
  $$('#roast-filter .chip').forEach((c) => c.addEventListener('click', () => {
    $$('#roast-filter .chip').forEach((x) => x.classList.toggle('active', x === c));
    state.roast = c.dataset.roast;
    renderProducts();
  }));

  // ------------------------------------------------------------------ cart
  const openCart = (open) => {
    $('#cart').classList.toggle('open', open);
    $('#cart').setAttribute('aria-hidden', String(!open));
    $('#scrim').hidden = !open;
  };
  $('#cart-button').onclick = () => openCart(true);
  $('#cart-close').onclick = () => openCart(false);
  $('#scrim').onclick = () => openCart(false);

  function renderCart() {
    const lines = [...state.cart.values()];
    const count = lines.reduce((s, l) => s + l.quantity, 0);
    const total = lines.reduce((s, l) => s + l.quantity * l.product.price_cents, 0);
    $('#cart-count').hidden = count === 0;
    $('#cart-count').textContent = count;
    $('#cart-total').textContent = eur(total);
    $('#checkout').disabled = count === 0;
    $('#cart-items').innerHTML = lines.length
      ? lines.map(({ product: p, quantity }) => `
        <li style="--hue:${p.hue}">
          <div class="dot">${esc(p.emoji)}</div>
          <div><strong>${esc(p.name)}</strong><br><small>${eur(p.price_cents)} each</small></div>
          <div class="qty"><button data-qty="${p.id}" data-d="-1">−</button><span>${quantity}</span><button data-qty="${p.id}" data-d="1">+</button></div>
        </li>`).join('')
      : '<li class="muted" style="display:block;background:none">Your bag is empty. Time for coffee?</li>';
  }

  $('#cart-items').addEventListener('click', (e) => {
    const b = e.target.closest('[data-qty]');
    if (!b) return;
    const id = Number(b.dataset.qty);
    const line = state.cart.get(id);
    line.quantity += Number(b.dataset.d);
    if (line.quantity <= 0) state.cart.delete(id);
    renderCart();
  });

  $('#checkout').onclick = async () => {
    const btn = $('#checkout');
    btn.disabled = true;
    btn.textContent = 'Placing order…';
    try {
      const order = await api('/api/checkout', {
        method: 'POST',
        body: {
          customer: $('#customer').value.trim() || 'Guest',
          items: [...state.cart.values()].map((l) => ({ productId: l.product.id, quantity: l.quantity })),
        },
      });
      ineum('reportEvent', 'checkout', { meta: { orderId: order.id, total: order.total_cents } });
      toast(`Order ${order.id} placed — ${eur(order.total_cents)}. Thank you!`);
      state.cart.clear();
      renderCart();
      openCart(false);
      setTimeout(loadProducts, 1500);
    } catch (err) {
      toast(`Checkout failed: ${err.message}`, 'bad');
    } finally {
      btn.textContent = 'Checkout';
      btn.disabled = state.cart.size === 0;
    }
  };

  // ------------------------------------------------------------------ ops console
  const fmtBytes = (b) => (b ? `${Math.round(b / 1048576)} Mi` : '–');
  const fmtUptime = (s) => (s == null ? '–' : s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`);
  const ICONS = { frontend: '⚡', catalog: '📦', orders: '🧾' };

  function sparkline(values) {
    const w = 300, h = 44, max = Math.max(200, ...values);
    if (values.length < 2) return `<svg class="spark" viewBox="0 0 ${w} ${h}"></svg>`;
    const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - 4 - (v / max) * (h - 8)}`);
    return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
      <defs><linearGradient id="sg" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#22d3ee" stop-opacity=".35"/><stop offset="1" stop-color="#22d3ee" stop-opacity="0"/></linearGradient></defs>
      <polygon points="0,${h} ${pts.join(' ')} ${w},${h}" fill="url(#sg)"/>
      <polyline points="${pts.join(' ')}" fill="none" stroke="#22d3ee" stroke-width="2" vector-effect="non-scaling-stroke"/>
    </svg>`;
  }

  function renderServices(status) {
    const deps = status.kubernetes?.deployments || [];
    $('#services').innerHTML = status.services.map((s) => {
      const hist = (state.history[s.name] = [...(state.history[s.name] || []), s.status === 'down' ? 0 : s.latency_ms].slice(-40));
      const dep = deps.find((d) => d.component === s.name);
      const mem = s.info?.memory || {};
      const limit = mem.limit_bytes || 0;
      const pct = limit ? Math.min(100, (mem.rss_bytes / limit) * 100) : 0;
      const chaos = s.info?.chaos || {};
      const chaosOn = Object.entries(chaos).filter(([, v]) => v && v !== 0);
      return `
        <article class="svc glass ${s.status}">
          <div class="svc-head">
            <h3>${ICONS[s.name] || '•'} ${s.name} <span class="rt">${esc(s.info?.runtime || '')}</span></h3>
            <span class="status ${s.status}">${s.status.toUpperCase()}</span>
          </div>
          ${sparkline(hist)}
          <div>
            <div class="meter-label"><span>Memory</span><span>${fmtBytes(mem.rss_bytes)} / ${fmtBytes(limit)}</span></div>
            <div class="meter ${pct > 80 ? 'hot' : ''}"><i style="width:${pct}%"></i></div>
          </div>
          <dl>
            <dt>Pod</dt><dd title="${esc(s.info?.pod)}">${esc(s.info?.pod || s.error || '–')}</dd>
            <dt>Latency</dt><dd>${s.status === 'down' ? '–' : `${s.latency_ms} ms`}</dd>
            <dt>Uptime</dt><dd>${fmtUptime(s.info?.uptime_s)}</dd>
            ${dep ? `<dt>Limits</dt><dd>${esc(dep.resources?.limits?.cpu || '–')} CPU · ${esc(dep.resources?.limits?.memory || '–')}</dd>` : ''}
          </dl>
          ${dep?.drift ? `<div class="drift">⚠ Resource drift: limits ${esc(dep.resources?.limits?.memory)}/${esc(dep.resources?.limits?.cpu)} differ from baseline ${esc(dep.baseline?.limits?.memory)}/${esc(dep.baseline?.limits?.cpu)}</div>` : ''}
          ${chaosOn.length ? `<div class="chaos-tag">🧪 Chaos active: ${chaosOn.map(([k, v]) => `${k}=${v}`).join(', ')}</div>` : ''}
        </article>`;
    }).join('');
  }

  function renderPods(k) {
    if (!k?.available) {
      $('#pods-ns').textContent = '';
      $('#pods-body').innerHTML = `<tr><td colspan="5" class="muted">Kubernetes API not available${k?.error ? ` (${esc(k.error)})` : ' — running outside the cluster'}.</td></tr>`;
      return;
    }
    $('#pods-ns').textContent = `namespace ${k.namespace}`;
    const deps = Object.fromEntries(k.deployments.map((d) => [d.component, d]));
    $('#pods-body').innerHTML = k.pods.sort((a, b) => a.name.localeCompare(b.name)).map((p) => {
      const cls = p.ready ? 'ok' : ['CrashLoopBackOff', 'OOMKilled', 'Error'].includes(p.reason) ? 'bad' : 'warn';
      const lim = deps[p.component]?.resources?.limits || {};
      return `<tr>
        <td class="mono">${esc(p.name)}</td>
        <td><span class="tag ${cls}">${esc(p.reason || (p.ready ? 'Ready' : p.phase))}</span></td>
        <td>${p.restarts}</td>
        <td>${p.last_termination ? `<span class="tag ${p.last_termination.reason === 'OOMKilled' ? 'bad' : 'warn'}">${esc(p.last_termination.reason)}</span>` : '<span class="muted">–</span>'}</td>
        <td class="mono">${esc(lim.cpu || '–')} / ${esc(lim.memory || '–')}</td>
      </tr>`;
    }).join('') || '<tr><td colspan="5" class="muted">No pods found.</td></tr>';
  }

  function addEvent(text, kind = 'warn') {
    const tl = $('#timeline');
    if (tl.firstElementChild?.classList.contains('muted')) tl.innerHTML = '';
    const li = document.createElement('li');
    li.innerHTML = `<time>${new Date().toLocaleTimeString([], { hour12: false })}</time><div class="ev ${kind}">${text}</div>`;
    tl.prepend(li);
    while (tl.children.length > 60) tl.lastChild.remove();
  }

  /** Compare two status snapshots and narrate what changed. */
  function detectTransitions(prev, cur) {
    if (!prev) return;
    for (const s of cur.services) {
      const was = prev.services.find((x) => x.name === s.name);
      if (was && was.status !== s.status) {
        const kind = s.status === 'up' ? 'ok' : s.status === 'down' ? 'bad' : 'warn';
        addEvent(`<b>${s.name}</b> is now <b>${s.status.toUpperCase()}</b>${s.status === 'up' ? ' — service recovered' : ''}`, kind);
      }
    }
    const pk = prev.kubernetes, ck = cur.kubernetes;
    if (!pk?.available || !ck?.available) return;
    for (const d of ck.deployments) {
      const old = pk.deployments.find((x) => x.name === d.name);
      if (!old) continue;
      const o = old.resources?.limits || {}, n = d.resources?.limits || {};
      if (o.memory !== n.memory || o.cpu !== n.cpu) {
        addEvent(`<b>${d.name}</b> limits changed: ${esc(o.cpu)}/${esc(o.memory)} → <b>${esc(n.cpu)}/${esc(n.memory)}</b>`, d.drift ? 'bad' : 'ok');
      }
    }
    for (const p of ck.pods) {
      const old = pk.pods.find((x) => x.name === p.name);
      if (!old) { addEvent(`Pod <code>${esc(p.name)}</code> scheduled`, 'warn'); continue; }
      if (p.restarts > old.restarts) {
        const why = p.last_termination?.reason || 'unknown';
        addEvent(`Pod <code>${esc(p.name)}</code> restarted (${esc(why)}) — restart #${p.restarts}`, 'bad');
      }
      if (p.reason === 'CrashLoopBackOff' && old.reason !== 'CrashLoopBackOff') addEvent(`Pod <code>${esc(p.name)}</code> entered <b>CrashLoopBackOff</b>`, 'bad');
      if (p.ready && !old.ready) addEvent(`Pod <code>${esc(p.name)}</code> is ready`, 'ok');
    }
  }

  function updateHealthPill(status) {
    const down = status.services.filter((s) => s.status === 'down').map((s) => s.name);
    const degraded = status.services.filter((s) => s.status === 'degraded').map((s) => s.name);
    const drift = (status.kubernetes?.deployments || []).some((d) => d.drift);
    const pill = $('#health-pill');
    const [cls, text] = down.length
      ? ['down', `Outage: ${down.join(', ')}`]
      : degraded.length || drift
        ? ['degraded', degraded.length ? `Degraded: ${degraded.join(', ')}` : 'Config drift detected']
        : ['up', 'All systems operational'];
    pill.className = `pill pill-${cls}`;
    pill.lastElementChild.textContent = text;
    const fe = status.services.find((s) => s.name === 'frontend')?.info;
    if (fe) $('#foot-version').textContent = `frontend ${fe.version} · ${fe.pod}${fe.instana ? ' · instana ✓' : ''}${fe.eum ? ' · eum ✓' : ''}`;
  }

  async function pollStatus() {
    try {
      const status = await api('/api/status');
      detectTransitions(state.last, status);
      state.last = status;
      updateHealthPill(status);
      if (state.view === 'ops') {
        renderServices(status);
        renderPods(status.kubernetes);
      }
    } catch (_) {
      const pill = $('#health-pill');
      pill.className = 'pill pill-down';
      pill.lastElementChild.textContent = 'Frontend unreachable';
    }
  }

  async function refreshOps() {
    if (state.view !== 'ops') return;
    const [stats, orders, chaos] = await Promise.allSettled([api('/api/stats'), api('/api/orders/recent'), api('/api/chaos')]);
    if (stats.status === 'fulfilled') {
      const s = stats.value;
      $('#kpi-orders').textContent = s.orders.toLocaleString();
      $('#kpi-revenue').textContent = eur(s.revenue_cents);
      $('#kpi-fulfilled').textContent = s.orders ? `${Math.round((s.fulfilled / s.orders) * 100)}%` : '–';
      $('#kpi-pending').textContent = s.pending;
    }
    if (orders.status === 'fulfilled') {
      $('#orders-body').innerHTML = orders.value.map((o) => {
        const cls = o.status === 'FULFILLED' ? 'ok' : o.status === 'BACKORDERED' ? 'bad' : 'warn';
        return `<tr><td class="mono">${esc(o.id)}</td><td>${esc(o.customer)}</td><td>${o.lines.map((l) => esc(l.emoji)).join(' ')}</td><td>${eur(o.total_cents)}</td><td><span class="tag ${cls}">${esc(o.status)}</span></td></tr>`;
      }).join('') || '<tr><td colspan="5" class="muted">No orders yet.</td></tr>';
    }
    if (chaos.status === 'fulfilled' && !chaosDirty) syncChaosControls(chaos.value);
  }

  // ------------------------------------------------------------------ chaos lab
  let chaosDirty = false;
  function syncChaosControls(c) {
    if (c.catalog) {
      $('#catalog-latency').value = c.catalog.latency_ms;
      $('#lat-out').textContent = `${c.catalog.latency_ms} ms`;
      $('#catalog-leak').checked = !!c.catalog.memory_leak;
    }
    if (c.orders) {
      $('#orders-errors').value = Math.round(c.orders.error_rate * 100);
      $('#err-out').textContent = `${Math.round(c.orders.error_rate * 100)} %`;
    }
  }

  async function setChaos(service, body, label) {
    try {
      await api(`/api/chaos/${service}`, { method: 'POST', body });
      addEvent(`🧪 Chaos: ${label}`, 'warn');
    } catch (err) {
      toast(`Could not change chaos settings: ${err.message}`, 'bad');
    } finally {
      chaosDirty = false;
    }
  }

  $('#catalog-latency').addEventListener('input', (e) => { chaosDirty = true; $('#lat-out').textContent = `${e.target.value} ms`; });
  $('#catalog-latency').addEventListener('change', (e) => setChaos('catalog', { latency_ms: Number(e.target.value) }, `catalog DB latency ${e.target.value} ms`));
  $('#orders-errors').addEventListener('input', (e) => { chaosDirty = true; $('#err-out').textContent = `${e.target.value} %`; });
  $('#orders-errors').addEventListener('change', (e) => setChaos('orders', { error_rate: Number(e.target.value) / 100 }, `orders error rate ${e.target.value} %`));
  $('#catalog-leak').addEventListener('change', (e) => setChaos('catalog', { memory_leak: e.target.checked }, `catalog memory leak ${e.target.checked ? 'ON' : 'OFF'}`));
  $('#chaos-reset').onclick = async () => {
    await api('/api/chaos/reset', { method: 'POST' }).catch(() => null);
    addEvent('🧯 Chaos settings reset', 'ok');
    refreshOps();
  };

  // ------------------------------------------------------------------ browser traffic (EUM)
  $('#browser-traffic').addEventListener('change', (e) => {
    clearInterval(state.trafficTimer);
    if (!e.target.checked) return addEvent('Browser traffic generator stopped', 'ok');
    addEvent('Browser traffic generator started', 'warn');
    state.trafficTimer = setInterval(async () => {
      const r = Math.random();
      try {
        if (r < 0.5) await api('/api/products');
        else if (r < 0.75) await api(`/api/products/${1 + Math.floor(Math.random() * 12)}`);
        else if (r < 0.9) await api('/api/recommendations');
        else {
          await api('/api/checkout', { method: 'POST', body: { customer: 'Browser Bot', items: [{ productId: 1 + Math.floor(Math.random() * 12), quantity: 1 }] } });
        }
      } catch (_) { /* errors are the point sometimes */ }
    }, 700);
  });

  // ------------------------------------------------------------------ boot
  renderCart();
  loadProducts();
  loadRecommendations();
  show(location.hash === '#ops' ? 'ops' : 'shop');
  pollStatus();
  setInterval(pollStatus, 2500);
  setInterval(refreshOps, 4000);
})();
