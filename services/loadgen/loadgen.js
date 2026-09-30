'use strict';
/*
 * Aurora load generator — simulates shoppers so Instana always has traffic.
 * No dependencies; uses the built-in fetch of Node.js.
 */
const TARGET = (process.env.TARGET_URL || 'http://frontend:8080').replace(/\/$/, '');
const USERS = Number(process.env.USERS || 3);
const THINK_MS = Number(process.env.THINK_MS || 1500);
const CHECKOUT_RATIO = Number(process.env.CHECKOUT_RATIO || 0.35);

const NAMES = ['Ada', 'Grace', 'Linus', 'Margaret', 'Ken', 'Barbara', 'Dennis', 'Radia', 'Alan', 'Frances'];
const stats = { requests: 0, errors: 0, checkouts: 0 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const think = () => sleep(THINK_MS * (0.5 + Math.random()));

async function call(path, body) {
  stats.requests++;
  try {
    const res = await fetch(TARGET + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'aurora-loadgen/1.0' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) stats.errors++;
    return res.ok ? res.json() : null;
  } catch (_) {
    stats.errors++;
    return null;
  }
}

async function session(id) {
  const name = `${pick(NAMES)} (bot ${id})`;
  for (;;) {
    const products = await call('/api/products');
    await think();
    if (!Array.isArray(products) || products.length === 0) { await sleep(3000); continue; }

    const browsed = [];
    for (let i = 0; i < 1 + Math.floor(Math.random() * 3); i++) {
      const p = pick(products);
      browsed.push(p);
      await call(`/api/products/${p.id}`);
      await think();
    }
    if (Math.random() < 0.3) await call(`/api/products?search=${encodeURIComponent(pick(['honey', 'chocolate', 'Kenya', 'jasmine']))}`);
    await call('/api/recommendations');

    if (Math.random() < CHECKOUT_RATIO) {
      const items = browsed.slice(0, 2).map((p) => ({ productId: p.id, quantity: 1 + Math.floor(Math.random() * 2) }));
      if (await call('/api/checkout', { customer: name, items })) stats.checkouts++;
    }
    await call('/api/stats');
    await think();
  }
}

// Exit promptly on SIGTERM (as PID 1, Node would otherwise ignore it until the grace period ends).
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));

console.log(`Load generator: ${USERS} virtual users against ${TARGET}`);
for (let i = 1; i <= USERS; i++) setTimeout(() => session(i), i * 700);
setInterval(() => {
  console.log(`${new Date().toISOString()} requests=${stats.requests} errors=${stats.errors} checkouts=${stats.checkouts}`);
}, 30000);
