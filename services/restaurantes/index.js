// restaurantes: establecimientos y fundaciones, y su validación por el administrador (RN-01).
const crypto = require('crypto');
const { z } = require('zod');
const { start, pool, tx, addEvent, requireAuth, HttpError, ah, log } = require('../../libs/common');

const schema = `
CREATE TABLE IF NOT EXISTS restaurantes (id UUID PRIMARY KEY, usuario_id UUID UNIQUE NOT NULL, nombre TEXT NOT NULL, nit TEXT NOT NULL,
  direccion TEXT NOT NULL, ciudad TEXT DEFAULT 'Bogotá', horario TEXT, estado TEXT NOT NULL DEFAULT 'PENDIENTE', motivo TEXT, creado_en TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS fundaciones (id UUID PRIMARY KEY, usuario_id UUID UNIQUE NOT NULL, nombre TEXT NOT NULL, nit TEXT NOT NULL,
  direccion TEXT NOT NULL, beneficiarios INT, estado TEXT NOT NULL DEFAULT 'PENDIENTE', motivo TEXT, creado_en TIMESTAMPTZ DEFAULT now());`;

const org = z.object({ nombre: z.string().min(2), nit: z.string().min(5), direccion: z.string().min(5), horario: z.string().optional(), beneficiarios: z.number().int().positive().optional() });
const validacion = z.object({ aprobado: z.boolean(), motivo: z.string().optional() });

function crud(app, tabla, rol, evento) {
  app.post(`/${tabla}`, requireAuth(rol), ah(async (req, res) => {
    const b = org.parse(req.body);
    const id = crypto.randomUUID();
    try {
      if (tabla === 'restaurantes') await pool.query('INSERT INTO restaurantes (id, usuario_id, nombre, nit, direccion, horario) VALUES ($1,$2,$3,$4,$5,$6)', [id, req.user.sub, b.nombre, b.nit, b.direccion, b.horario || null]);
      else await pool.query('INSERT INTO fundaciones (id, usuario_id, nombre, nit, direccion, beneficiarios) VALUES ($1,$2,$3,$4,$5,$6)', [id, req.user.sub, b.nombre, b.nit, b.direccion, b.beneficiarios || null]);
    } catch (e) { if (e.code === '23505') throw new HttpError(409, 'Ya tienes un registro'); throw e; }
    res.status(201).json({ id, estado: 'PENDIENTE' });
  }));
  app.get(`/${tabla}/mio`, requireAuth(rol), ah(async (req, res) => {
    const { rows: [r] } = await pool.query(`SELECT * FROM ${tabla} WHERE usuario_id=$1`, [req.user.sub]);
    if (!r) throw new HttpError(404, 'Aún no has registrado tu organización');
    res.json(r);
  }));
  app.get(`/${tabla}`, requireAuth('admin'), ah(async (req, res) => {
    const estado = req.query.estado;
    res.json((await pool.query(`SELECT * FROM ${tabla} ${estado ? 'WHERE estado=$1' : ''} ORDER BY creado_en DESC`, estado ? [estado] : [])).rows);
  }));
  app.get(`/${tabla}/:id`, ah(async (req, res) => {
    const { rows: [r] } = await pool.query(`SELECT id, nombre, direccion, ciudad, ${tabla === 'restaurantes' ? 'horario' : 'beneficiarios'}, estado FROM ${tabla} WHERE id=$1 OR usuario_id=$1`, [req.params.id]);
    if (!r) throw new HttpError(404, 'No existe');
    res.json(r);
  }));
  app.patch(`/${tabla}/:id/validacion`, requireAuth('admin'), ah(async (req, res) => {
    const b = validacion.parse(req.body);
    if (!b.aprobado && !b.motivo) throw new HttpError(400, 'El rechazo requiere motivo');
    const r = await tx(async (db) => {
      const { rows: [o] } = await db.query(`UPDATE ${tabla} SET estado=$2, motivo=$3 WHERE id=$1 RETURNING *`, [req.params.id, b.aprobado ? 'VALIDADO' : 'RECHAZADO', b.motivo || null]);
      if (!o) throw new HttpError(404, 'No existe');
      await addEvent(db, evento, { id: o.id, usuarioId: o.usuario_id, nombre: o.nombre, direccion: o.direccion, validado: b.aprobado }, req.correlationId);
      return o;
    });
    log.info({ admin: req.user.sub, tabla, id: r.id, aprobado: b.aprobado }, 'AUDITORIA validación');
    res.json({ id: r.id, estado: r.estado });
  }));
}

start({
  port: 5002,
  schema,
  routes(app) {
    crud(app, 'restaurantes', 'restaurante', 'restaurante.validado');
    crud(app, 'fundaciones', 'fundacion', 'fundacion.validada');
  },
});
