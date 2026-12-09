// Perfil gratuito de Render (runtime Node, sin Docker): ejecuta BFF + usuarios + restaurantes en una sola instancia.
// Los servicios core escuchan solo en 127.0.0.1; el único puerto expuesto es el del BFF ($PORT).
// Si cualquier proceso termina, se detienen todos para que Render reinicie la instancia completa.
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC_PORT = process.env.PORT || '10000';
const CORE = [
  { name: 'usuarios', dir: 'services/usuarios', port: 5001, dbVar: 'USUARIOS_DATABASE_URL' },
  { name: 'restaurantes', dir: 'services/restaurantes', port: 5002, dbVar: 'RESTAURANTES_DATABASE_URL' },
];
// Este perfil no tiene RabbitMQ, Consul ni colector de trazas; las variables de entorno explícitas tienen prioridad.
const PROFILE_DEFAULTS = { BROKER_ENABLED: 'false', CONSUL_ENABLED: 'false', OTEL_ENABLED: 'false', METRICS_REQUIRE_INTERNAL_TOKEN: 'true', DB_POOL_MAX: '3' };
// Secretos que solo necesita un proceso; los demás no los reciben.
const ONLY_FOR = { JWT_PRIVATE_KEY_BASE64: 'usuarios', ADMIN_EMAIL: 'usuarios', ADMIN_PASSWORD: 'usuarios' };
const READY_TIMEOUT_MS = 180000;

const logLine = (level, msg, extra = {}) => console.log(JSON.stringify({ level, service: 'render-start', msg, ...extra }));

function envFor(name, overrides) {
  const env = { ...PROFILE_DEFAULTS, ...process.env };
  for (const key of Object.keys(env)) if (key === 'DATABASE_URL' || key.endsWith('_DATABASE_URL')) delete env[key];
  for (const [key, owner] of Object.entries(ONLY_FOR)) if (owner !== name) delete env[key];
  delete env.HOST;
  return { ...env, SERVICE_NAME: name, ...overrides };
}

const children = [];
let stopping = false;
function run(name, dir, env) {
  const args = ['-r', path.join(ROOT, 'libs/common/tracing.js'), path.join(ROOT, dir, 'index.js')];
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    if (stopping) return;
    logLine('error', `${name} terminó; se detiene la instancia`, { code, signal });
    shutdown(1);
  });
  children.push(child);
}

function shutdown(code) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  const done = () => children.every((c) => c.exitCode !== null || c.signalCode !== null);
  const timer = setInterval(() => { if (done()) process.exit(code); }, 200);
  setTimeout(() => { clearInterval(timer); process.exit(code); }, 10000).unref();
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

function isReady(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health/ready', timeout: 3000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}
async function waitReady(svc) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!stopping && Date.now() < deadline) {
    if (await isReady(svc.port)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!stopping) throw new Error(`${svc.name} no estuvo listo en ${READY_TIMEOUT_MS / 1000} s`);
}

(async () => {
  const missing = CORE.map((s) => s.dbVar).filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`Faltan variables de entorno: ${missing.join(', ')}`);

  for (const s of CORE) {
    run(s.name, s.dir, envFor(s.name, { SERVICE_DIR: s.dir, PORT: String(s.port), HOST: '127.0.0.1', DATABASE_URL: process.env[s.dbVar], REQUIRE_INTERNAL_TOKEN: 'true' }));
  }
  // El BFF abre el puerto público solo cuando los servicios core ya respondieron, así el health check de Render es fiel.
  await Promise.all(CORE.map(waitReady));
  if (stopping) return;
  run('bff-web', 'bff-web', envFor('bff-web', {
    SERVICE_DIR: 'bff-web', PORT: PUBLIC_PORT, REQUIRE_INTERNAL_TOKEN: 'false',
    ...Object.fromEntries(CORE.map((s) => [`SERVICE_URL_${s.name.toUpperCase()}`, `http://127.0.0.1:${s.port}`])),
  }));
  logLine('info', 'Servicios core listos; BFF iniciado', { port: Number(PUBLIC_PORT) });
})().catch((e) => { logLine('error', e.message); shutdown(1); });
