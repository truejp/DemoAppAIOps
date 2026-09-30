'use strict';
/*
 * Aurora orders service — Node.js / Express / Redis.
 *
 * Foreground: order placement (calls catalog for prices, stores orders in Redis).
 * Background: a fulfillment worker and a restock job run on timers. They are
 * wrapped in Instana SDK entry spans, so they appear as their own traces
 * (orders -> catalog -> PostgreSQL, orders -> Redis) without any user traffic.
 */
const instanaEnabled = (process.env.INSTANA_ENABLED || 'true').toLowerCase() === 'true';
if (instanaEnabled) require('@instana/collector')();
const instana = instanaEnabled ? require('@instana/collector') : null;

const os = require('os');
const crypto = require('crypto');
const express = require('express');
const axios = require('axios');
const Redis = require('ioredis');

const VERSION = process.env.APP_VERSION || '1.0.0';
const PORT = Number(process.env.PORT || 8080);
const CATALOG_URL = process.env.CATALOG_URL || 'http://localhost:8081';
const FULFILLMENT_INTERVAL_MS = Number(process.env.FULFILLMENT_INTERVAL_MS || 4000);
const RESTOCK_INTERVAL_MS = Number(process.env.RESTOCK_INTERVAL_MS || 30000);
const STARTED = Date.now();

const redis = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: Number(process.env.REDIS_PORT || 6379),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: 2,
  enableReadyCheck: false, // readiness is covered by /readyz (PING)
  retryStrategy: (times) => Math.min(times * 500, 5000),
});
redis.on('error', (err) => log('warn', `Redis: ${err.message}`));

const catalog = axios.create({ baseURL: CATALOG_URL, timeout: 8000 });

// Persisted in Redis so it survives restarts like a real misbehaving config flag.
let chaos = { error_rate: 0, latency_ms: 0 };

function log(level, msg) {
  console.log(`${new Date().toISOString()} ${level.toUpperCase()} [orders] ${msg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run fn inside an Instana entry span (no-op when Instana is disabled). */
function traced(name, tags, fn) {
  if (!instana) return fn();
  return new Promise((resolve, reject) => {
    instana.sdk.callback.startEntrySpan(name, tags, () => {
      Promise.resolve()
        .then(fn)
        .then(
          (res) => { instana.sdk.callback.completeEntrySpan(); resolve(res); },
          (err) => { instana.sdk.callback.completeEntrySpan(err); reject(err); }
        );
    });
  });
}

async function loadChaos() {
  try {
    const raw = await redis.get('aurora:chaos:orders');
    if (raw) chaos = { ...chaos, ...JSON.parse(raw) };
  } catch (_) { /* redis not ready yet */ }
}

// --------------------------------------------------------------------------- API
const app = express();
app.use(express.json());

app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));

app.get('/readyz', async (_req, res) => {
  try {
    await redis.ping();
    res.json({ status: 'ready' });
  } catch (err) {
    res.status(503).json({ status: 'redis-unavailable', error: err.message });
  }
});

app.get('/api/info', (_req, res) => {
  res.json({
    service: 'orders',
    runtime: 'nodejs',
    version: VERSION,
    pod: os.hostname(),
    uptime_s: Math.round((Date.now() - STARTED) / 1000),
    ready: redis.status === 'ready',
    memory: { rss_bytes: process.memoryUsage().rss, limit_bytes: Number(process.env.MEMORY_LIMIT_BYTES || 0) },
    chaos,
  });
});

app.post('/api/orders', async (req, res, next) => {
  try {
    const { customer = 'Guest', items = [] } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'order has no items' });
    }
    if (chaos.latency_ms > 0) await sleep(chaos.latency_ms);

    // Price lookup against the catalog (one HTTP exit span per item).
    const lines = await Promise.all(
      items.map(async ({ productId, quantity = 1 }) => {
        const { data: p } = await catalog.get(`/api/products/${productId}`);
        return { productId: p.id, name: p.name, emoji: p.emoji, quantity, price_cents: p.price_cents };
      })
    );

    if (Math.random() < chaos.error_rate) {
      const err = new Error('Payment provider timed out (chaos)');
      err.status = 502;
      throw err;
    }

    const order = {
      id: `AUR-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
      customer: String(customer).slice(0, 40),
      lines,
      total_cents: lines.reduce((s, l) => s + l.price_cents * l.quantity, 0),
      status: 'PENDING',
      created: new Date().toISOString(),
    };

    await redis
      .multi()
      .set(`aurora:order:${order.id}`, JSON.stringify(order), 'EX', 86400)
      .lpush('aurora:orders:pending', order.id)
      .lpush('aurora:orders:recent', order.id)
      .ltrim('aurora:orders:recent', 0, 49)
      .hincrby('aurora:stats', 'orders', 1)
      .hincrby('aurora:stats', 'revenue_cents', order.total_cents)
      .exec();

    log('info', `Order ${order.id} placed by ${order.customer} (${order.total_cents / 100} EUR)`);
    res.status(201).json(order);
  } catch (err) {
    next(err);
  }
});

app.get('/api/orders/recent', async (_req, res, next) => {
  try {
    const ids = await redis.lrange('aurora:orders:recent', 0, 14);
    const raw = ids.length ? await redis.mget(ids.map((id) => `aurora:order:${id}`)) : [];
    res.json(raw.filter(Boolean).map((r) => JSON.parse(r)));
  } catch (err) {
    next(err);
  }
});

app.get('/api/orders/:id', async (req, res, next) => {
  try {
    const raw = await redis.get(`aurora:order:${req.params.id}`);
    if (!raw) return res.status(404).json({ error: 'not found' });
    res.json(JSON.parse(raw));
  } catch (err) {
    next(err);
  }
});

app.get('/api/stats', async (_req, res, next) => {
  try {
    const s = await redis.hgetall('aurora:stats');
    const pending = await redis.llen('aurora:orders:pending');
    res.json({
      orders: Number(s.orders || 0),
      revenue_cents: Number(s.revenue_cents || 0),
      fulfilled: Number(s.fulfilled || 0),
      backordered: Number(s.backordered || 0),
      pending,
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/chaos', (_req, res) => res.json(chaos));

app.post('/api/chaos', async (req, res, next) => {
  try {
    const body = req.body || {};
    if ('error_rate' in body) chaos.error_rate = Math.max(0, Math.min(Number(body.error_rate) || 0, 1));
    if ('latency_ms' in body) chaos.latency_ms = Math.max(0, Math.min(Number(body.latency_ms) || 0, 10000));
    await redis.set('aurora:chaos:orders', JSON.stringify(chaos));
    log('warn', `Chaos settings changed: ${JSON.stringify(chaos)}`);
    res.json(chaos);
  } catch (err) {
    next(err);
  }
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const status = err.status || err.response?.status || 500;
  log('error', err.message);
  res.status(status).json({ error: err.message });
});

// --------------------------------------------------------------------------- background jobs
async function fulfillBatch() {
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const id = await redis.rpop('aurora:orders:pending');
    if (!id) break;
    ids.push(id);
  }
  for (const id of ids) {
    const raw = await redis.get(`aurora:order:${id}`);
    if (!raw) continue;
    const order = JSON.parse(raw);
    try {
      for (const line of order.lines) {
        await catalog.post(`/api/products/${line.productId}/reserve`, { quantity: line.quantity });
      }
      order.status = 'FULFILLED';
      await redis.hincrby('aurora:stats', 'fulfilled', 1);
    } catch (err) {
      if (err.response?.status === 409) {
        order.status = 'BACKORDERED';
        await redis.hincrby('aurora:stats', 'backordered', 1);
      } else {
        // Catalog unreachable: put the order back and try again later.
        await redis.rpush('aurora:orders:pending', id);
        throw err;
      }
    }
    order.fulfilled = new Date().toISOString();
    await redis.set(`aurora:order:${id}`, JSON.stringify(order), 'EX', 86400);
  }
  return ids.length;
}

function schedule(name, intervalMs, job) {
  const run = async () => {
    try {
      await traced(name, { job: name }, job);
    } catch (err) {
      log('warn', `${name} failed: ${err.message}`);
    } finally {
      setTimeout(run, intervalMs);
    }
  };
  setTimeout(run, intervalMs);
}

schedule('fulfillment-worker', FULFILLMENT_INTERVAL_MS, fulfillBatch);
schedule('restock-job', RESTOCK_INTERVAL_MS, () => catalog.post('/api/restock'));
schedule('chaos-sync', 5000, loadChaos);

// Exit promptly on SIGTERM (as PID 1, Node would otherwise ignore it until the grace period ends).
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));

app.listen(PORT, () => log('info', `Orders ${VERSION} listening on :${PORT}`));
