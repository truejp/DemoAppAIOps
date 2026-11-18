'use strict';
/*
 * Aurora frontend — Node.js / Express.
 *
 * Serves the web UI and acts as API gateway in front of catalog and orders.
 * It also reads pod/deployment state from the Kubernetes API (read-only RBAC)
 * so the Ops Console can visualise crashes, OOMKills and resource-limit drift.
 */
const instanaEnabled = (process.env.INSTANA_ENABLED || 'true').toLowerCase() === 'true';
if (instanaEnabled) require('@instana/collector')();

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const express = require('express');
const axios = require('axios');

const VERSION = process.env.APP_VERSION || '1.0.0';
const PORT = Number(process.env.PORT || 8080);
const STARTED = Date.now();
const SERVICES = {
  catalog: process.env.CATALOG_URL || 'http://localhost:8081',
  orders: process.env.ORDERS_URL || 'http://localhost:8082',
};
const PART_OF = process.env.APP_PART_OF || 'aurora';

const http = axios.create({ timeout: 10000 });
// console.warn / console.error become Instana log spans; console.log does not.
const CONSOLE = { error: console.error, warn: console.warn };
const log = (level, msg) => (CONSOLE[level] || console.log)(`${new Date().toISOString()} ${level.toUpperCase()} [frontend] ${msg}`);

// --------------------------------------------------------------------------- Kubernetes (optional)
const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';
let k8s = null;
try {
  k8s = {
    namespace: fs.readFileSync(`${SA_DIR}/namespace`, 'utf8').trim(),
    client: axios.create({
      baseURL: `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`,
      timeout: 3000,
      httpsAgent: new https.Agent({ ca: fs.readFileSync(`${SA_DIR}/ca.crt`) }),
    }),
  };
} catch (_) {
  log('info', 'Not running in Kubernetes — pod view disabled');
}

let k8sCache = { at: 0, data: null };

async function kubernetesState() {
  if (!k8s) return { available: false };
  if (Date.now() - k8sCache.at < 2000) return k8sCache.data;
  const token = fs.readFileSync(`${SA_DIR}/token`, 'utf8').trim();
  const headers = { Authorization: `Bearer ${token}` };
  const selector = `app.kubernetes.io/part-of=${PART_OF}`;
  try {
    const [pods, deps] = await Promise.all([
      k8s.client.get(`/api/v1/namespaces/${k8s.namespace}/pods`, { headers, params: { labelSelector: selector } }),
      k8s.client.get(`/apis/apps/v1/namespaces/${k8s.namespace}/deployments`, { headers, params: { labelSelector: selector } }),
    ]);
    const data = {
      available: true,
      namespace: k8s.namespace,
      deployments: deps.data.items.map((d) => {
        const c = d.spec.template.spec.containers[0];
        let baseline = null;
        try { baseline = JSON.parse(d.metadata.annotations?.['aiops.demo/baseline-resources'] || 'null'); } catch (_) { /* ignore */ }
        return {
          name: d.metadata.name,
          component: d.metadata.labels?.['app.kubernetes.io/name'],
          replicas: d.spec.replicas,
          ready: d.status.readyReplicas || 0,
          resources: c.resources || {},
          baseline,
          drift: baseline ? JSON.stringify(sortKeys(c.resources || {})) !== JSON.stringify(sortKeys(baseline)) : false,
        };
      }),
      pods: pods.data.items.map((p) => {
        const cs = (p.status.containerStatuses || [])[0] || {};
        return {
          name: p.metadata.name,
          component: p.metadata.labels?.['app.kubernetes.io/name'],
          phase: p.metadata.deletionTimestamp ? 'Terminating' : p.status.phase,
          ready: !!cs.ready,
          restarts: cs.restartCount || 0,
          state: Object.keys(cs.state || {})[0] || 'unknown',
          reason: cs.state?.waiting?.reason || cs.state?.terminated?.reason || null,
          last_termination: cs.lastState?.terminated
            ? { reason: cs.lastState.terminated.reason, at: cs.lastState.terminated.finishedAt }
            : null,
          started: p.status.startTime,
        };
      }),
    };
    k8sCache = { at: Date.now(), data };
    return data;
  } catch (err) {
    return { available: false, error: err.response?.data?.message || err.message };
  }
}

function sortKeys(v) {
  if (Array.isArray(v) || v === null || typeof v !== 'object') return v;
  return Object.keys(v).sort().reduce((o, k) => ({ ...o, [k]: sortKeys(v[k]) }), {});
}

// --------------------------------------------------------------------------- app
const app = express();
app.use(express.json());

// Inject Instana EUM (website monitoring) snippet when configured.
const indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
const eumSnippet = process.env.INSTANA_EUM_KEY
  ? `<script>
  (function(s,t,a,n){s[t]||(s[t]=a,n=s[a]=function(){n.q.push(arguments)},n.q=[],n.v=2,n.l=1*new Date)})(window,"InstanaEumObject","ineum");
  ineum('reportingUrl', ${JSON.stringify(process.env.INSTANA_EUM_URL || '')});
  ineum('key', ${JSON.stringify(process.env.INSTANA_EUM_KEY)});
  ineum('trackSessions');
  ineum('page', 'shop');
</script>
<script defer crossorigin="anonymous" src="${process.env.INSTANA_EUM_SCRIPT || 'https://eum.instana.io/eum.min.js'}"></script>`
  : '';
const renderedIndex = indexHtml.replace('<!--INSTANA_EUM-->', eumSnippet);
const sendIndex = (_req, res) => res.type('html').send(renderedIndex);

app.get('/', sendIndex);
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: '5m' }));

app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
app.get('/readyz', (_req, res) => res.json({ status: 'ready' }));

const selfInfo = () => ({
  service: 'frontend',
  runtime: 'nodejs',
  version: VERSION,
  pod: os.hostname(),
  uptime_s: Math.round((Date.now() - STARTED) / 1000),
  ready: true,
  memory: { rss_bytes: process.memoryUsage().rss, limit_bytes: Number(process.env.MEMORY_LIMIT_BYTES || 0) },
  instana: instanaEnabled,
  eum: !!process.env.INSTANA_EUM_KEY,
});
app.get('/api/info', (_req, res) => res.json(selfInfo()));

/** Forward a request to a backend service and relay status + body. */
const proxy = (service, method, target) => async (req, res) => {
  const url = SERVICES[service] + (typeof target === 'function' ? target(req) : target);
  try {
    const r = await http.request({ method, url, data: req.body, params: req.query, validateStatus: () => true });
    res.status(r.status).json(r.data);
  } catch (err) {
    log('error', `${service} unreachable: ${err.message}`);
    res.status(503).json({ error: `${service} service unavailable`, detail: err.code || err.message });
  }
};

app.get('/api/products', proxy('catalog', 'get', '/api/products'));
app.get('/api/products/:id', proxy('catalog', 'get', (r) => `/api/products/${encodeURIComponent(r.params.id)}`));
app.get('/api/recommendations', proxy('catalog', 'get', '/api/recommendations'));
app.post('/api/checkout', proxy('orders', 'post', '/api/orders'));
app.get('/api/orders/recent', proxy('orders', 'get', '/api/orders/recent'));
app.get('/api/orders/:id', proxy('orders', 'get', (r) => `/api/orders/${encodeURIComponent(r.params.id)}`));
app.get('/api/stats', proxy('orders', 'get', '/api/stats'));

// --------------------------------------------------------------------------- traffic spike
// Golden signal "traffic": the frontend calls its own public API at a high rate,
// so every request is a real entry span (frontend -> catalog -> PostgreSQL).
const spike = { until: 0, rps: 0, timer: null, sent: 0, failed: 0 };
const spikeTargets = ['/api/products', '/api/products', '/api/recommendations', '/api/products?search=honey', '/api/stats'];
const selfHttp = axios.create({ baseURL: `http://127.0.0.1:${PORT}`, timeout: 10000, headers: { 'User-Agent': 'aurora-traffic-spike/1.0' } });

function stopSpike(reason) {
  if (!spike.timer) return;
  clearInterval(spike.timer);
  spike.timer = null;
  spike.until = 0;
  log('warn', `Traffic spike stopped (${reason}): ${spike.sent} requests, ${spike.failed} failed`);
}

function startSpike(seconds, rps) {
  stopSpike('restarted');
  Object.assign(spike, { until: Date.now() + seconds * 1000, rps, sent: 0, failed: 0 });
  log('warn', `Traffic spike started: ${rps} req/s for ${seconds}s`);
  spike.timer = setInterval(() => {
    if (Date.now() > spike.until) return stopSpike('finished');
    for (let i = 0; i < Math.ceil(rps / 10); i++) {
      spike.sent++;
      selfHttp.get(spikeTargets[spike.sent % spikeTargets.length]).catch(() => { spike.failed++; });
    }
  }, 100);
}

const frontendChaos = () => ({ traffic_spike_s: spike.timer ? Math.max(0, Math.round((spike.until - Date.now()) / 1000)) : 0 });

app.post('/api/scenarios/traffic-spike', (req, res) => {
  const seconds = Math.max(10, Math.min(Number(req.body?.seconds) || 90, 600));
  const rps = Math.max(5, Math.min(Number(req.body?.rps) || 40, 200));
  if (req.body?.stop) stopSpike('stopped by user');
  else startSpike(seconds, rps);
  res.json(frontendChaos());
});

// One-shot crash of the orders process (uncaught exception -> container restart).
app.post('/api/scenarios/crash-orders', proxy('orders', 'post', '/api/crash'));

app.get('/api/chaos', async (_req, res) => {
  const out = { frontend: frontendChaos() };
  await Promise.all(
    Object.entries(SERVICES).map(async ([name, base]) => {
      try { out[name] = (await http.get(`${base}/api/chaos`, { timeout: 2000 })).data; } catch (_) { out[name] = null; }
    })
  );
  res.json(out);
});

app.post('/api/chaos/reset', async (_req, res) => {
  stopSpike('chaos reset');
  const results = await Promise.allSettled([
    http.post(`${SERVICES.catalog}/api/chaos`, {
      latency_ms: 0, memory_leak: false, recs_exception: false, n_plus_one: false, pool_leak: false,
    }),
    http.post(`${SERVICES.orders}/api/chaos`, {
      latency_ms: 0, error_rate: 0, cpu_hog: false, fulfillment_failure: false,
    }),
  ]);
  log('warn', 'Chaos settings reset');
  res.json({ catalog: results[0].status, orders: results[1].status });
});

app.post('/api/chaos/:service', (req, res, next) => {
  if (!SERVICES[req.params.service]) return res.status(404).json({ error: 'unknown service' });
  return proxy(req.params.service, 'post', '/api/chaos')(req, res, next);
});

// Aggregated health view for the Ops Console.
app.get('/api/status', async (_req, res) => {
  const probe = async (name, base) => {
    const t0 = Date.now();
    try {
      const { data } = await http.get(`${base}/api/info`, { timeout: 2500 });
      const latency = Date.now() - t0;
      return { name, status: data.ready ? (latency > 1000 ? 'degraded' : 'up') : 'degraded', latency_ms: latency, info: data };
    } catch (err) {
      return { name, status: 'down', latency_ms: Date.now() - t0, error: err.code || err.message };
    }
  };
  const [services, kubernetes] = await Promise.all([
    Promise.all(Object.entries(SERVICES).map(([n, b]) => probe(n, b))),
    kubernetesState(),
  ]);
  res.json({
    timestamp: new Date().toISOString(),
    services: [{ name: 'frontend', status: 'up', latency_ms: 0, info: { ...selfInfo(), chaos: frontendChaos() } }, ...services],
    kubernetes,
  });
});

app.get('*', sendIndex);

// Exit promptly on SIGTERM (as PID 1, Node would otherwise ignore it until the grace period ends).
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));

app.listen(PORT, () => log('info', `Frontend ${VERSION} listening on :${PORT} → ${JSON.stringify(SERVICES)}`));
