// logística: recogidas con código de 6 dígitos, confirmación de entrega e incumplimientos (RF-08, RN-07, RN-08).
const crypto = require('crypto');
const { z } = require('zod');
const { start, pool, tx, addEvent, call, requireAuth, HttpError, ah, businessCounter, SERVICE } = require('../../libs/common');

const schema = `
CREATE TABLE IF NOT EXISTS recogidas (id UUID PRIMARY KEY, origen TEXT NOT NULL, origen_id UUID NOT NULL UNIQUE, excedente_id UUID, producto TEXT,
  cantidad NUMERIC, kg NUMERIC, beneficiario_id UUID NOT NULL, restaurante_usuario_id UUID NOT NULL, direccion TEXT, codigo TEXT NOT NULL,
  estado TEXT NOT NULL DEFAULT 'PENDIENTE', hora_limite TIMESTAMPTZ NOT NULL, intentos_codigo INT DEFAULT 0, confirmado_en TIMESTAMPTZ, creado_en TIMESTAMPTZ DEFAULT now());`;

async function crear(origen, d) {
  const codigo = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await pool.query(`INSERT INTO recogidas (id, origen, origen_id, excedente_id, producto, cantidad, kg, beneficiario_id, restaurante_usuario_id, direccion, codigo, hora_limite)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (origen_id) DO NOTHING`,
    [crypto.randomUUID(), origen, origen === 'reserva' ? d.reservaId : d.donacionId, d.excedenteId, d.producto, d.cantidad, d.kg, d.beneficiarioId, d.restauranteUsuarioId, d.direccion, codigo, d.horaLimite]);
}
async function cancelar(origenId) { await pool.query(`UPDATE recogidas SET estado='CANCELADA' WHERE origen_id=$1 AND estado='PENDIENTE'`, [origenId]); }

start({
  port: 5007,
  schema,
  routes(app) {
    // El beneficiario ve su código; el restaurante no (lo pide al recoger). Contacto solo con operación activa (RN-07).
    app.get('/recogidas', requireAuth(), ah(async (req, res) => {
      const esRest = req.user.rol === 'restaurante';
      const { rows } = await pool.query(`SELECT * FROM recogidas WHERE ${esRest ? 'restaurante_usuario_id' : 'beneficiario_id'}=$1 ORDER BY creado_en DESC`, [req.user.sub]);
      res.json(rows.map((r) => ({ id: r.id, origen: r.origen, origenId: r.origen_id, producto: r.producto, cantidad: Number(r.cantidad), direccion: r.direccion,
        estado: r.estado, horaLimite: r.hora_limite, codigo: esRest ? undefined : r.codigo })));
    }));

    app.get('/recogidas/:id/contacto', requireAuth(), ah(async (req, res) => {
      const { rows: [r] } = await pool.query('SELECT * FROM recogidas WHERE id=$1', [req.params.id]);
      if (!r || ![r.beneficiario_id, r.restaurante_usuario_id].includes(req.user.sub)) throw new HttpError(404, 'No existe');
      if (r.estado !== 'PENDIENTE') throw new HttpError(403, 'El contacto solo es visible mientras la operación está activa');
      const otro = req.user.sub === r.beneficiario_id ? r.restaurante_usuario_id : r.beneficiario_id;
      const c = await call('usuarios', 'GET', `/internal/usuarios/${otro}/contacto`, { req });
      res.json({ ...c.data, direccion: r.direccion });
    }));

    app.post('/recogidas/:id/confirmacion', requireAuth('restaurante'), ah(async (req, res) => {
      const { codigo } = z.object({ codigo: z.string().regex(/^\d{6}$/) }).parse(req.body);
      const out = await tx(async (db) => {
        const { rows: [r] } = await db.query('SELECT * FROM recogidas WHERE id=$1 FOR UPDATE', [req.params.id]);
        if (!r || r.restaurante_usuario_id !== req.user.sub) throw new HttpError(404, 'Recogida no encontrada');
        if (r.estado !== 'PENDIENTE') throw new HttpError(409, `La recogida está ${r.estado}`);
        if (r.intentos_codigo >= 5) throw new HttpError(423, 'Demasiados intentos con código incorrecto');
        if (r.codigo !== codigo) { await pool.query('UPDATE recogidas SET intentos_codigo = intentos_codigo + 1 WHERE id=$1', [r.id]); throw new HttpError(400, 'Código incorrecto'); }
        const { rows: [x] } = await db.query(`UPDATE recogidas SET estado='ENTREGADA', confirmado_en=now() WHERE id=$1 RETURNING *`, [r.id]);
        await addEvent(db, 'entrega.confirmada', { recogidaId: x.id, origen: x.origen, origenId: x.origen_id, excedenteId: x.excedente_id, producto: x.producto,
          cantidad: Number(x.cantidad), kg: Number(x.kg), beneficiarioId: x.beneficiario_id, restauranteUsuarioId: x.restaurante_usuario_id }, req.correlationId);
        return x;
      });
      businessCounter.inc({ service: SERVICE, operation: 'entrega_confirmada' });
      res.json({ id: out.id, estado: out.estado, confirmadoEn: out.confirmado_en });
    }));
  },
  events: {
    'reserva.creada': (_e, d) => crear('reserva', d),
    'donacion.aprobada': (_e, d) => crear('donacion', d),
    'reserva.cancelada': (_e, d) => cancelar(d.reservaId),
    'reserva.vencida': async (e, d) => incumplida(d.reservaId, e.correlationId),
    'donacion.vencida': async (e, d) => incumplida(d.donacionId, e.correlationId),
  },
});

async function incumplida(origenId, correlationId) {
  await tx(async (db) => {
    const { rows: [r] } = await db.query(`UPDATE recogidas SET estado='INCUMPLIDA' WHERE origen_id=$1 AND estado='PENDIENTE' RETURNING *`, [origenId]);
    if (r) await addEvent(db, 'recogida.incumplida', { recogidaId: r.id, beneficiarioId: r.beneficiario_id, producto: r.producto }, correlationId);
  });
}
