// Librería común de FoodLoop: servidor HTTP, logs, métricas, salud, JWT, base de datos,
// outbox + RabbitMQ, consumo idempotente, Consul (registro, descubrimiento, configuración)
// y cliente HTTP resiliente (timeout, reintentos con backoff, circuit breaker).
const express = require('express');
const pino = require('pino');
const pinoHttp = require('pino-http');
const client = require('prom-client');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const { Pool } = require('pg');
const amqp = require('amqplib');
const CircuitBreaker = require('opossum');
const crypto = require('crypto');
const { trace } = require('@opentelemetry/api');

const env = (k, d) => process.env[k] ?? d;
const requiredEnv = (k) => {
  const value = process.env[k];
  if (!value) throw new Error(`Missing required environment variable: ${k}`);
  return value;
};
function loadPem(envKey, pathKey, defaultPath) {
  const encoded = process.env[`${envKey}_BASE64`];
  if (encoded) {
    const key = Buffer.from(encoded.replace(/\s/g, ''), 'base64');
    if (!key.length) throw new Error(`Invalid base64 key in ${envKey}_BASE64`);
    return key;
  }
  const pem = process.env[envKey];
  if (pem) return Buffer.from(pem.replace(/\\n/g, '\n'));
  return fs.readFileSync(env(pathKey, defaultPath));
}
const SERVICE = env('SERVICE_NAME', 'service');
const log = pino({ base: { service: SERVICE }, level: env('LOG_LEVEL', 'info') });
const EXCHANGE = 'foodloop.events';
const CONSUL = env('CONSUL_URL', 'http://consul:8500');
const INTERNAL_TOKEN = requiredEnv('INTERNAL_TOKEN');
const BROKER_ENABLED = env('BROKER_ENABLED', 'true').toLowerCase() !== 'false';
const CONSUL_ENABLED = env('CONSUL_ENABLED', 'true').toLowerCase() !== 'false';
const RABBITMQ_URL = BROKER_ENABLED ? requiredEnv('RABBITMQ_URL') : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error { constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; } }

// ---------- Métricas ----------
client.collectDefaultMetrics({ labels: { service: SERVICE } });
const httpDuration = new client.Histogram({ name: 'http_request_duration_seconds', help: 'Duración de peticiones HTTP', labelNames: ['service', 'method', 'route', 'status'], buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5] });
const breakerState = new client.Gauge({ name: 'circuit_breaker_open', help: '1 si el circuit breaker hacia el destino está abierto', labelNames: ['service', 'target'] });
const eventsCounter = new client.Counter({ name: 'events_total', help: 'Eventos publicados y consumidos', labelNames: ['service', 'direction', 'type', 'result'] });
const businessCounter = new client.Counter({ name: 'business_operations_total', help: 'Operaciones de negocio', labelNames: ['service', 'operation'] });

// ---------- JWT ----------
const PUBLIC_KEY = loadPem('JWT_PUBLIC_KEY', 'JWT_PUBLIC_KEY_PATH', '/keys/jwt_public.pem');
function verifyToken(token) { return jwt.verify(token, PUBLIC_KEY, { algorithms: ['RS256'], issuer: 'foodloop-usuarios' }); }
function requireAuth(...roles) {
  return (req, _res, next) => {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return next(new HttpError(401, 'Token requerido'));
    try { req.user = verifyToken(token); } catch { return next(new HttpError(401, 'Token inválido o vencido')); }
    if (roles.length && !roles.includes(req.user.rol)) return next(new HttpError(403, 'Rol no autorizado'));
    next();
  };
}
function requireInternal(req, _res, next) {
  if (req.headers['x-internal-token'] !== INTERNAL_TOKEN) return next(new HttpError(403, 'Solo llamadas internas'));
  next();
}

// ---------- Base de datos + outbox ----------
const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS outbox (id UUID PRIMARY KEY, type TEXT NOT NULL, payload JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT now(), published_at TIMESTAMPTZ);
CREATE TABLE IF NOT EXISTS processed_events (event_id UUID PRIMARY KEY, processed_at TIMESTAMPTZ DEFAULT now());`;
const databaseUrl = env('DATABASE_URL');
const pool = databaseUrl ? new Pool({ connectionString: databaseUrl, max: Number(env('DB_POOL_MAX', 10)) }) : null;
// Un PostgreSQL administrado (p. ej. Neon al suspender el cómputo) puede cerrar conexiones inactivas;
// sin este manejador el evento 'error' del pool tumbaría el proceso. El pool abre otra conexión al siguiente uso.
if (pool) pool.on('error', (e) => log.warn({ err: e.message }, 'Conexión inactiva a PostgreSQL cerrada'));
async function tx(fn) {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
  catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
// Guarda el evento en la misma transacción del cambio (patrón outbox).
async function addEvent(db, type, data, correlationId) {
  const evt = { eventId: crypto.randomUUID(), type, version: 'v1', occurredAt: new Date().toISOString(), correlationId: correlationId || null, source: SERVICE, data };
  await db.query('INSERT INTO outbox (id, type, payload) VALUES ($1,$2,$3)', [evt.eventId, type, evt]);
  return evt;
}

// ---------- RabbitMQ ----------
let channel = null;
async function connectBroker() {
  if (!BROKER_ENABLED) return null;
  for (;;) {
    try {
      const conn = await amqp.connect(RABBITMQ_URL);
      conn.on('close', () => { channel = null; log.warn('RabbitMQ desconectado; reintentando'); setTimeout(connectBroker, 3000); });
      conn.on('error', () => {});
      const ch = await conn.createConfirmChannel();
      await ch.assertExchange(EXCHANGE, 'topic', { durable: true });
      await ch.assertExchange(EXCHANGE + '.dlx', 'topic', { durable: true });
      channel = ch;
      log.info('RabbitMQ conectado');
      return ch;
    } catch (e) { log.warn({ err: e.message }, 'RabbitMQ no disponible, reintento en 3 s'); await sleep(3000); }
  }
}
async function outboxPublisher() {
  for (;;) {
    await sleep(1000);
    if (!channel) continue;
    try {
      const { rows } = await pool.query('SELECT id, type, payload FROM outbox WHERE published_at IS NULL ORDER BY created_at LIMIT 50');
      for (const r of rows) {
        await new Promise((res, rej) => channel.publish(EXCHANGE, r.type, Buffer.from(JSON.stringify(r.payload)),
          { persistent: true, messageId: r.id, contentType: 'application/json', headers: { 'x-correlation-id': r.payload.correlationId || '' } },
          (err) => (err ? rej(err) : res())));
        await pool.query('UPDATE outbox SET published_at = now() WHERE id = $1', [r.id]);
        eventsCounter.inc({ service: SERVICE, direction: 'out', type: r.type, result: 'ok' });
      }
    } catch (e) { log.warn({ err: e.message }, 'Outbox: publicación pendiente'); }
  }
}
// Consumidor idempotente con reintentos (5) y dead-letter queue.
async function subscribe(handlers) {
  const keys = Object.keys(handlers);
  if (!keys.length) return;
  const queue = `${SERVICE}.events`;
  const setup = async () => {
    const ch = channel || (await connectBroker());
    await ch.assertQueue(queue + '.dlq', { durable: true });
    await ch.bindQueue(queue + '.dlq', EXCHANGE + '.dlx', queue);
    await ch.assertQueue(queue, { durable: true, deadLetterExchange: EXCHANGE + '.dlx', deadLetterRoutingKey: queue });
    for (const k of keys) await ch.bindQueue(queue, EXCHANGE, k);
    await ch.prefetch(10);
    await ch.consume(queue, async (msg) => {
      if (!msg) return;
      let evt;
      try { evt = JSON.parse(msg.content.toString()); } catch { return ch.nack(msg, false, false); }
      const handler = handlers[msg.fields.routingKey];
      const retries = Number(msg.properties.headers?.['x-retries'] || 0);
      try {
        const done = await pool.query('INSERT INTO processed_events (event_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING event_id', [evt.eventId]);
        if (done.rowCount === 0) { ch.ack(msg); return; } // ya procesado: idempotencia
        try { await handler(evt, evt.data); }
        catch (e) { await pool.query('DELETE FROM processed_events WHERE event_id=$1', [evt.eventId]); throw e; }
        eventsCounter.inc({ service: SERVICE, direction: 'in', type: evt.type, result: 'ok' });
        ch.ack(msg);
      } catch (e) {
        eventsCounter.inc({ service: SERVICE, direction: 'in', type: evt.type, result: 'error' });
        log.error({ err: e.message, type: evt.type, retries, correlationId: evt.correlationId }, 'Error procesando evento');
        if (retries < 5) {
          setTimeout(() => { try { ch.publish(EXCHANGE, msg.fields.routingKey, msg.content, { ...msg.properties, headers: { ...msg.properties.headers, 'x-retries': retries + 1 } }); ch.ack(msg); } catch { ch.nack(msg, false, true); } }, 500 * 2 ** retries);
        } else ch.nack(msg, false, false); // a la DLQ
      }
    });
    log.info({ queue, keys }, 'Suscrito a eventos');
  };
  await setup();
}

// ---------- Consul: registro, descubrimiento y configuración ----------
async function registerConsul(port) {
  if (!CONSUL_ENABLED) return;
  const id = `${SERVICE}-${env('HOSTNAME', 'local')}`;
  const host = env('SERVICE_HOST', env('HOSTNAME', SERVICE));
  const body = { ID: id, Name: SERVICE, Address: host, Port: port, Check: { HTTP: `http://${host}:${port}/health/ready`, Interval: '10s', Timeout: '3s', DeregisterCriticalServiceAfter: '1m' } };
  for (let i = 0; i < 20; i++) {
    try { const r = await fetch(`${CONSUL}/v1/agent/service/register`, { method: 'PUT', body: JSON.stringify(body) }); if (r.ok) { log.info({ id }, 'Registrado en Consul'); break; } } catch {}
    await sleep(3000);
  }
  const bye = async () => { try { await fetch(`${CONSUL}/v1/agent/service/deregister/${id}`, { method: 'PUT' }); } catch {} process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}
const discoveryCache = new Map();
let rr = 0;
async function resolve(name, fallbackPort) {
  const configured = env(`SERVICE_URL_${name.toUpperCase()}`);
  if (configured) return (configured.includes('://') ? configured : `http://${configured}`).replace(/\/+$/, '');
  const c = discoveryCache.get(name);
  if (c && Date.now() - c.at < 10000 && c.list.length) return c.list[rr++ % c.list.length];
  if (CONSUL_ENABLED) {
    try {
      const r = await fetch(`${CONSUL}/v1/health/service/${name}?passing=true`, { signal: AbortSignal.timeout(1000) });
      const list = (await r.json()).map((e) => `http://${e.Service.Address}:${e.Service.Port}`);
      discoveryCache.set(name, { at: Date.now(), list });
      if (list.length) return list[rr++ % list.length];
    } catch {}
  }
  return `http://${name}:${fallbackPort}`; // respaldo: DNS de Docker
}
const configCache = new Map();
async function config(key, def) {
  if (!CONSUL_ENABLED) return def;
  const full = `foodloop/${key}`;
  const c = configCache.get(full);
  if (c && Date.now() - c.at < 30000) return c.v;
  let v = def;
  try { const r = await fetch(`${CONSUL}/v1/kv/${full}?raw`, { signal: AbortSignal.timeout(1000) }); if (r.ok) v = (await r.text()).trim(); } catch {}
  if (typeof def === 'number') v = Number(v);
  configCache.set(full, { at: Date.now(), v });
  return v;
}

// ---------- Cliente HTTP resiliente ----------
const breakers = new Map();
const PORTS = { usuarios: 5001, restaurantes: 5002, inventario: 5003, donaciones: 5004, comercializacion: 5005, reservas: 5006, logistica: 5007, notificaciones: 5008, reportes: 5009 };
function breakerFor(target) {
  if (breakers.has(target)) return breakers.get(target);
  const b = new CircuitBreaker(async (fn) => fn(), { timeout: 3000, errorThresholdPercentage: 50, volumeThreshold: 5, resetTimeout: 15000 });
  b.on('open', () => { breakerState.set({ service: SERVICE, target }, 1); log.warn({ target }, 'Circuit breaker ABIERTO'); });
  b.on('halfOpen', () => log.info({ target }, 'Circuit breaker medio abierto'));
  b.on('close', () => { breakerState.set({ service: SERVICE, target }, 0); log.info({ target }, 'Circuit breaker cerrado'); });
  breakerState.set({ service: SERVICE, target }, 0);
  breakers.set(target, b);
  return b;
}
// Llama a otro servicio por nombre lógico. Reintenta solo errores transitorios (red / 502-504).
async function call(target, method, path, { body, headers = {}, req, retries = 2 } = {}) {
  const timeoutMs = await config('common/timeout_ms', 2000);
  const attempt = async () => {
    let lastErr;
    for (let i = 0; i <= retries; i++) {
      try {
        const base = await resolve(target, PORTS[target]);
        const h = { 'content-type': 'application/json', 'x-internal-token': INTERNAL_TOKEN, ...headers };
        if (req?.headers?.authorization) h.authorization = req.headers.authorization;
        if (req?.correlationId) h['x-correlation-id'] = req.correlationId;
        const r = await fetch(base + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
        const data = await r.json().catch(() => ({}));
        if ([502, 503, 504].includes(r.status)) throw Object.assign(new Error(`${target} respondió ${r.status}`), { transient: true });
        return { status: r.status, data }; // 4xx son respuestas válidas de negocio: no abren el circuito
      } catch (e) {
        lastErr = e;
        if (i < retries) await sleep(200 * 2 ** i * (0.8 + Math.random() * 0.4)); // backoff con jitter
      }
    }
    throw lastErr;
  };
  try { return await breakerFor(target).fire(attempt); }
  catch (e) { throw new HttpError(503, `Servicio ${target} no disponible, intenta en unos segundos`, { causa: e.message }); }
}

// ---------- Servicio ----------
async function start({ port, schema = '', routes, events = {}, jobs = [], checkBroker = true, db = true }) {
  if (db && !pool) throw new Error('Missing required environment variable: DATABASE_URL');
  const listenPort = Number(env('PORT', port));
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) throw new Error('PORT must be an integer between 1 and 65535');
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req, res, next) => { req.correlationId = req.headers['x-correlation-id'] || crypto.randomUUID(); res.setHeader('X-Correlation-Id', req.correlationId); next(); });
  app.use(pinoHttp({
    logger: log,
    customProps: (req) => {
      const active = trace.getActiveSpan()?.spanContext();
      const parent = String(req.headers.traceparent || '').match(/^[\da-f]{2}-([\da-f]{32})-([\da-f]{16})-[\da-f]{2}$/i);
      const correlationTrace = String(req.correlationId).replace(/-/g, '').toLowerCase();
      const traceId = active?.traceId || parent?.[1] || (/^[a-f0-9]{32}$/.test(correlationTrace) ? correlationTrace : crypto.randomBytes(16).toString('hex'));
      return { correlationId: req.correlationId, trace_id: traceId, span_id: active?.spanId || parent?.[2] || null };
    },
    autoLogging: { ignore: (req) => req.url.startsWith('/health') || req.url === '/metrics' },
  }));
  app.use((req, res, next) => { const end = httpDuration.startTimer(); res.on('finish', () => end({ service: SERVICE, method: req.method, route: req.route?.path || req.path, status: res.statusCode })); next(); });
  if (env('REQUIRE_INTERNAL_TOKEN', 'false').toLowerCase() === 'true') {
    app.use((req, _res, next) => {
      if (req.path === '/health/live' || req.path === '/health/ready') return next();
      return requireInternal(req, _res, next);
    });
  }
  app.get('/health/live', (_q, r) => r.json({ status: 'UP', service: SERVICE }));
  app.get('/health/ready', async (_q, r) => {
    const checks = { db: 'UP', broker: checkBroker && BROKER_ENABLED ? (channel ? 'UP' : 'DOWN') : 'N/A' };
    if (!db) checks.db = 'N/A'; else try { await pool.query('SELECT 1'); } catch { checks.db = 'DOWN'; }
    const ok = checks.db !== 'DOWN' && checks.broker !== 'DOWN';
    r.status(ok ? 200 : 503).json({ status: ok ? 'UP' : 'DOWN', checks });
  });
  const metricsAuth = env('METRICS_REQUIRE_INTERNAL_TOKEN', 'false').toLowerCase() === 'true'
    ? requireInternal : (_req, _res, next) => next();
  app.get('/metrics', metricsAuth, async (_q, r) => { r.set('Content-Type', client.register.contentType); r.end(await client.register.metrics()); });
  routes(app);
  app.use((_q, _r, next) => next(new HttpError(404, 'Ruta no encontrada')));
  app.use((err, req, res, _next) => {
    if (err?.name === 'ZodError') return res.status(400).json({ error: 'Datos inválidos', detalles: err.issues, correlationId: req.correlationId });
    const status = err.status || 500;
    if (status >= 500) req.log.error({ err: err.message, extra: err.extra }, 'Error');
    res.status(status).json({ error: status >= 500 && !err.status ? 'Error interno' : err.message, correlationId: req.correlationId });
  });

  for (let i = 0; db; i++) {
    try { await pool.query(BASE_SCHEMA + schema); break; }
    catch (e) { if (i > 30) throw e; log.warn({ err: e.message }, 'Base de datos no disponible, reintento'); await sleep(2000); }
  }
  // HOST opcional: en el contenedor único de Render los servicios core escuchan solo en 127.0.0.1.
  const host = env('HOST');
  const onListen = () => log.info({ host: host || '*', port: listenPort }, `${SERVICE} escuchando`);
  if (host) app.listen(listenPort, host, onListen); else app.listen(listenPort, onListen);
  registerConsul(listenPort);
  // El broker se conecta en segundo plano: el servicio atiende HTTP aunque RabbitMQ no esté (los eventos esperan en outbox).
  if (checkBroker && BROKER_ENABLED) connectBroker().then(() => { outboxPublisher(); return subscribe(events); }).catch((e) => log.error({ err: e.message }, 'Suscripción falló'));
  else if (checkBroker) log.warn('RabbitMQ deshabilitado; los eventos permanecerán en outbox');
  for (const j of jobs) setInterval(() => j().catch((e) => log.error({ err: e.message }, 'Job falló')), 15000);
}

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

module.exports = { start, log, pool, tx, addEvent, call, config, requireAuth, requireInternal, HttpError, ah, businessCounter, SERVICE, sleep, env, requiredEnv, loadPem };
