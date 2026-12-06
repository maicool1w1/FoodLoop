// usuarios: registro, login (JWT RS256), refresco, verificación para el gateway, perfiles y suspensión.
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const { start, pool, tx, addEvent, requireAuth, HttpError, ah, env, requiredEnv, log, businessCounter, SERVICE } = require('../../libs/common');

const PRIVATE_KEY = fs.readFileSync(env('JWT_PRIVATE_KEY_PATH', '/keys/jwt_private.pem'));
const PUBLIC_KEY = fs.readFileSync(env('JWT_PUBLIC_KEY_PATH', '/keys/jwt_public.pem'));
const INTERNAL_TOKEN = requiredEnv('INTERNAL_TOKEN');
const ROLES = ['restaurante', 'fundacion', 'consumidor'];

const schema = `
CREATE TABLE IF NOT EXISTS usuarios (id UUID PRIMARY KEY, correo TEXT UNIQUE NOT NULL, hash_clave TEXT NOT NULL, nombre TEXT NOT NULL,
  telefono TEXT, rol TEXT NOT NULL, suspendido BOOLEAN DEFAULT false, incumplimientos INT DEFAULT 0, intentos_fallidos INT DEFAULT 0,
  bloqueado_hasta TIMESTAMPTZ, acepta_datos BOOLEAN NOT NULL DEFAULT false, creado_en TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS refresh_tokens (hash TEXT PRIMARY KEY, usuario_id UUID NOT NULL, expira TIMESTAMPTZ NOT NULL, revocado BOOLEAN DEFAULT false);`;

const sign = (u) => jwt.sign({ rol: u.rol, nombre: u.nombre }, PRIVATE_KEY, { algorithm: 'RS256', subject: u.id, expiresIn: '15m', issuer: 'foodloop-usuarios' });
async function issueTokens(u) {
  const refresh = crypto.randomBytes(32).toString('hex');
  await pool.query('INSERT INTO refresh_tokens (hash, usuario_id, expira) VALUES ($1,$2, now() + interval \'7 days\')', [crypto.createHash('sha256').update(refresh).digest('hex'), u.id]);
  return { accessToken: sign(u), refreshToken: refresh, tokenType: 'Bearer', expiresIn: 900, usuario: { id: u.id, nombre: u.nombre, rol: u.rol } };
}

start({
  port: 5001,
  schema,
  routes(app) {
    app.post('/auth/registro', ah(async (req, res) => {
      const b = z.object({ correo: z.string().email(), clave: z.string().min(8), nombre: z.string().min(2), telefono: z.string().optional(),
        rol: z.enum(ROLES), aceptaDatos: z.literal(true, { errorMap: () => ({ message: 'Debe autorizar el tratamiento de datos (Ley 1581)' }) }) }).parse(req.body);
      const id = crypto.randomUUID();
      try {
        await tx(async (db) => {
          await db.query('INSERT INTO usuarios (id, correo, hash_clave, nombre, telefono, rol, acepta_datos) VALUES ($1,$2,$3,$4,$5,$6,true)',
            [id, b.correo.toLowerCase(), await bcrypt.hash(b.clave, 12), b.nombre, b.telefono || null, b.rol]);
          await addEvent(db, 'usuario.registrado', { usuarioId: id, rol: b.rol, nombre: b.nombre }, req.correlationId);
        });
      } catch (e) { if (e.code === '23505') throw new HttpError(409, 'El correo ya está registrado'); throw e; }
      businessCounter.inc({ service: SERVICE, operation: 'registro' });
      res.status(201).json({ id, correo: b.correo, rol: b.rol });
    }));

    app.post('/auth/login', ah(async (req, res) => {
      const b = z.object({ correo: z.string(), clave: z.string() }).parse(req.body);
      const { rows: [u] } = await pool.query('SELECT * FROM usuarios WHERE correo=$1', [b.correo.toLowerCase()]);
      if (u?.bloqueado_hasta && new Date(u.bloqueado_hasta) > new Date()) throw new HttpError(423, 'Cuenta bloqueada temporalmente por intentos fallidos');
      if (!u || !(await bcrypt.compare(b.clave, u.hash_clave))) {
        if (u) await pool.query(`UPDATE usuarios SET intentos_fallidos = intentos_fallidos + 1,
          bloqueado_hasta = CASE WHEN intentos_fallidos + 1 >= 5 THEN now() + interval '15 minutes' ELSE NULL END WHERE id=$1`, [u.id]);
        throw new HttpError(401, 'Credenciales inválidas');
      }
      if (u.suspendido) throw new HttpError(403, 'Cuenta suspendida');
      await pool.query('UPDATE usuarios SET intentos_fallidos = 0, bloqueado_hasta = NULL WHERE id=$1', [u.id]);
      res.json(await issueTokens(u));
    }));

    app.post('/auth/refresh', ah(async (req, res) => {
      const { refreshToken } = z.object({ refreshToken: z.string() }).parse(req.body);
      const hash = crypto.createHash('sha256').update(refreshToken).digest('hex');
      const u = await tx(async (db) => {
        const { rows: [t] } = await db.query('UPDATE refresh_tokens SET revocado = true WHERE hash=$1 AND NOT revocado AND expira > now() RETURNING usuario_id', [hash]);
        if (!t) throw new HttpError(401, 'Refresh token inválido');
        return (await db.query('SELECT * FROM usuarios WHERE id=$1 AND NOT suspendido', [t.usuario_id])).rows[0];
      });
      if (!u) throw new HttpError(401, 'Usuario no disponible');
      res.json(await issueTokens(u)); // rotación del refresh token
    }));

    // Usado por el API Gateway (auth_request): 200 con cabeceras de identidad o 401.
    app.get('/auth/verify', (req, res) => {
      const h = req.headers.authorization || '';
      try {
        const p = jwt.verify(h.replace('Bearer ', ''), PUBLIC_KEY, { algorithms: ['RS256'], issuer: 'foodloop-usuarios' });
        res.set('X-User-Id', p.sub).set('X-User-Role', p.rol).status(200).end();
      } catch { res.status(401).end(); }
    });

    app.get('/usuarios/me', requireAuth(), ah(async (req, res) => {
      const { rows: [u] } = await pool.query('SELECT id, correo, nombre, telefono, rol, suspendido, creado_en FROM usuarios WHERE id=$1', [req.user.sub]);
      if (!u) throw new HttpError(404, 'No existe');
      res.json(u);
    }));

    app.get('/usuarios', requireAuth('admin'), ah(async (_req, res) => {
      res.json((await pool.query('SELECT id, correo, nombre, rol, suspendido, incumplimientos FROM usuarios ORDER BY creado_en DESC')).rows);
    }));

    app.patch('/usuarios/:id/suspension', requireAuth('admin'), ah(async (req, res) => {
      const { suspendido, motivo } = z.object({ suspendido: z.boolean(), motivo: z.string().min(3) }).parse(req.body);
      const r = await pool.query('UPDATE usuarios SET suspendido=$2 WHERE id=$1 RETURNING id, suspendido', [req.params.id, suspendido]);
      if (!r.rowCount) throw new HttpError(404, 'No existe');
      log.info({ admin: req.user.sub, usuario: req.params.id, suspendido, motivo }, 'AUDITORIA suspensión');
      res.json(r.rows[0]);
    }));

    // Datos de contacto: solo internos (logística los entrega a la contraparte de una operación activa, RN-07).
    app.get('/internal/usuarios/:id/contacto', ah(async (req, res) => {
      if (req.headers['x-internal-token'] !== INTERNAL_TOKEN) throw new HttpError(403, 'Solo interno');
      const { rows: [u] } = await pool.query('SELECT nombre, telefono FROM usuarios WHERE id=$1', [req.params.id]);
      res.json(u || {});
    }));
  },
  events: {
    // RN-08: 3 recogidas incumplidas suspenden la cuenta.
    'recogida.incumplida': async (_e, d) => {
      await pool.query('UPDATE usuarios SET incumplimientos = incumplimientos + 1, suspendido = (incumplimientos + 1 >= 3) WHERE id=$1', [d.beneficiarioId]);
    },
  },
}).then(async () => {
  // Administrador inicial (no se puede registrar por la API).
  const correo = requiredEnv('ADMIN_EMAIL');
  await pool.query(`INSERT INTO usuarios (id, correo, hash_clave, nombre, rol, acepta_datos) VALUES ($1,$2,$3,'Administrador','admin',true) ON CONFLICT (correo) DO NOTHING`,
    [crypto.randomUUID(), correo, await bcrypt.hash(requiredEnv('ADMIN_PASSWORD'), 12)]);
});
