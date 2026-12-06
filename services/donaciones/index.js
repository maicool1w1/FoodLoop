// donaciones: solicitudes de fundaciones validadas, aprobación del restaurante (aparta inventario) y vencimiento.
const crypto = require('crypto');
const { z } = require('zod');
const { start, pool, tx, addEvent, call, config, requireAuth, HttpError, ah, businessCounter, SERVICE } = require('../../libs/common');

const schema = `
CREATE TABLE IF NOT EXISTS fundaciones_validadas (usuario_id UUID PRIMARY KEY, fundacion_id UUID, nombre TEXT, validado BOOLEAN);
CREATE TABLE IF NOT EXISTS solicitudes (id UUID PRIMARY KEY, excedente_id UUID NOT NULL, fundacion_usuario_id UUID NOT NULL, fundacion_nombre TEXT,
  restaurante_usuario_id UUID NOT NULL, producto TEXT, cantidad NUMERIC NOT NULL, kg NUMERIC NOT NULL, estado TEXT NOT NULL DEFAULT 'SOLICITADA',
  motivo TEXT, hora_limite TIMESTAMPTZ NOT NULL, direccion TEXT, creado_en TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS historial_estados (id UUID PRIMARY KEY, solicitud_id UUID NOT NULL, estado TEXT NOT NULL, fecha TIMESTAMPTZ DEFAULT now());`;

const view = (s) => ({ id: s.id, excedenteId: s.excedente_id, fundacion: s.fundacion_nombre, producto: s.producto, cantidad: Number(s.cantidad), kg: Number(s.kg), estado: s.estado, motivo: s.motivo, horaLimite: s.hora_limite, creadoEn: s.creado_en });
const hist = (db, id, estado) => db.query('INSERT INTO historial_estados (id, solicitud_id, estado) VALUES ($1,$2,$3)', [crypto.randomUUID(), id, estado]);

start({
  port: 5004,
  schema,
  routes(app) {
    app.post('/donaciones', requireAuth('fundacion'), ah(async (req, res) => {
      const b = z.object({ excedenteId: z.string().uuid(), cantidad: z.number().positive() }).parse(req.body);
      const { rows: [f] } = await pool.query('SELECT * FROM fundaciones_validadas WHERE usuario_id=$1', [req.user.sub]);
      if (!f?.validado) throw new HttpError(403, 'Tu fundación aún no está validada (RN-01)');
      const max = await config('donaciones/max_activas', 5);
      const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int n FROM solicitudes WHERE fundacion_usuario_id=$1 AND estado IN ('SOLICITADA','APROBADA')`, [req.user.sub]);
      if (n >= max) throw new HttpError(409, `Máximo ${max} solicitudes activas (RN-05)`);
      const r = await call('inventario', 'GET', `/excedentes/${b.excedenteId}`, { req });
      if (r.status >= 400) throw new HttpError(r.status, r.data.error || 'Excedente no disponible');
      const e = r.data;
      if (e.destino !== 'donacion') throw new HttpError(409, 'Este excedente es para venta, no para donación (RN-02)');
      if (e.disponible < b.cantidad) throw new HttpError(409, `Solo quedan ${e.disponible}`);
      const s = await tx(async (db) => {
        const { rows: [s] } = await db.query(`INSERT INTO solicitudes (id, excedente_id, fundacion_usuario_id, fundacion_nombre, restaurante_usuario_id, producto, cantidad, kg, hora_limite, direccion)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [crypto.randomUUID(), e.id, req.user.sub, f.nombre, e.restauranteUsuarioId, e.nombre, b.cantidad, b.cantidad * e.kgPorUnidad, e.horaLimite, e.direccion]);
        await hist(db, s.id, 'SOLICITADA');
        await addEvent(db, 'donacion.solicitada', { donacionId: s.id, excedenteId: e.id, fundacionUsuarioId: req.user.sub, restauranteUsuarioId: e.restauranteUsuarioId, producto: e.nombre, cantidad: b.cantidad }, req.correlationId);
        return s;
      });
      res.status(201).json(view(s));
    }));

    app.patch('/donaciones/:id/aprobacion', requireAuth('restaurante'), ah(async (req, res) => {
      const b = z.object({ aprobado: z.boolean(), motivo: z.string().optional() }).parse(req.body);
      const { rows: [s] } = await pool.query('SELECT * FROM solicitudes WHERE id=$1', [req.params.id]);
      if (!s) throw new HttpError(404, 'No existe');
      if (s.restaurante_usuario_id !== req.user.sub) throw new HttpError(403, 'Solo el restaurante dueño decide');
      if (s.estado !== 'SOLICITADA') throw new HttpError(409, `La solicitud está ${s.estado}`);
      if (b.aprobado) {
        const r = await call('inventario', 'POST', `/excedentes/${s.excedente_id}/apartados`, { req, body: { origen: 'donacion', origenId: s.id, beneficiarioId: s.fundacion_usuario_id, cantidad: Number(s.cantidad) } });
        if (r.status >= 400) throw new HttpError(r.status, r.data.error || 'No se pudo apartar');
      }
      const estado = b.aprobado ? 'APROBADA' : 'RECHAZADA';
      const out = await tx(async (db) => {
        const { rows: [x] } = await db.query(`UPDATE solicitudes SET estado=$2, motivo=$3 WHERE id=$1 AND estado='SOLICITADA' RETURNING *`, [s.id, estado, b.motivo || null]);
        if (!x) throw new HttpError(409, 'La solicitud cambió de estado');
        await hist(db, x.id, estado);
        await addEvent(db, b.aprobado ? 'donacion.aprobada' : 'donacion.rechazada', { donacionId: x.id, excedenteId: x.excedente_id, fundacionUsuarioId: x.fundacion_usuario_id,
          beneficiarioId: x.fundacion_usuario_id, restauranteUsuarioId: x.restaurante_usuario_id, producto: x.producto, cantidad: Number(x.cantidad), kg: Number(x.kg), horaLimite: x.hora_limite, direccion: x.direccion, motivo: b.motivo }, req.correlationId);
        return x;
      });
      if (b.aprobado) businessCounter.inc({ service: SERVICE, operation: 'donacion_aprobada' });
      res.json(view(out));
    }));

    app.get('/donaciones', requireAuth('fundacion', 'restaurante', 'admin'), ah(async (req, res) => {
      const col = req.user.rol === 'fundacion' ? 'fundacion_usuario_id' : 'restaurante_usuario_id';
      const params = req.user.rol === 'admin' ? [] : [req.user.sub];
      const where = req.user.rol === 'admin' ? '' : `WHERE ${col}=$1`;
      res.json((await pool.query(`SELECT * FROM solicitudes ${where} ORDER BY creado_en DESC`, params)).rows.map(view));
    }));
  },
  events: {
    'fundacion.validada': async (_e, d) => {
      await pool.query(`INSERT INTO fundaciones_validadas (usuario_id, fundacion_id, nombre, validado) VALUES ($1,$2,$3,$4)
        ON CONFLICT (usuario_id) DO UPDATE SET validado=$4, nombre=$3`, [d.usuarioId, d.id, d.nombre, d.validado]);
    },
    'entrega.confirmada': async (_e, d) => {
      if (d.origen !== 'donacion') return;
      await tx(async (db) => { await db.query(`UPDATE solicitudes SET estado='ENTREGADA' WHERE id=$1`, [d.origenId]); await hist(db, d.origenId, 'ENTREGADA'); });
    },
  },
  jobs: [async () => {
    const { rows } = await pool.query(`SELECT id FROM solicitudes WHERE estado IN ('SOLICITADA','APROBADA') AND hora_limite <= now() LIMIT 100`);
    for (const { id } of rows) {
      await tx(async (db) => {
        const { rows: [x] } = await db.query(`UPDATE solicitudes SET estado='VENCIDA' WHERE id=$1 AND estado IN ('SOLICITADA','APROBADA') RETURNING *`, [id]);
        if (!x) return;
        await hist(db, x.id, 'VENCIDA');
        await addEvent(db, 'donacion.vencida', { donacionId: x.id, excedenteId: x.excedente_id, fundacionUsuarioId: x.fundacion_usuario_id, restauranteUsuarioId: x.restaurante_usuario_id, producto: x.producto });
      });
    }
  }],
});
