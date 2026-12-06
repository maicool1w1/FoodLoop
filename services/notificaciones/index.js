// notificaciones: bandeja de avisos generada exclusivamente a partir de eventos (RF-09).
// Si este servicio cae, los eventos esperan en su cola y se procesan al volver; nadie más se bloquea.
const crypto = require('crypto');
const { start, pool, requireAuth, HttpError, ah, log } = require('../../libs/common');

const schema = `CREATE TABLE IF NOT EXISTS notificaciones (id UUID PRIMARY KEY, usuario_id UUID NOT NULL, tipo TEXT NOT NULL, mensaje TEXT NOT NULL,
  leida BOOLEAN DEFAULT false, creado_en TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS notif_usuario ON notificaciones (usuario_id, leida);`;

async function avisar(usuarioId, tipo, mensaje) {
  if (!usuarioId) return;
  await pool.query('INSERT INTO notificaciones (id, usuario_id, tipo, mensaje) VALUES ($1,$2,$3,$4)', [crypto.randomUUID(), usuarioId, tipo, mensaje]);
  log.info({ usuarioId, tipo }, 'Notificación enviada (bandeja + correo simulado)');
}

start({
  port: 5008,
  schema,
  routes(app) {
    app.get('/notificaciones', requireAuth(), ah(async (req, res) => {
      res.json((await pool.query('SELECT id, tipo, mensaje, leida, creado_en FROM notificaciones WHERE usuario_id=$1 ORDER BY creado_en DESC LIMIT 50', [req.user.sub])).rows);
    }));
    app.patch('/notificaciones/:id/leida', requireAuth(), ah(async (req, res) => {
      const r = await pool.query('UPDATE notificaciones SET leida=true WHERE id=$1 AND usuario_id=$2 RETURNING id', [req.params.id, req.user.sub]);
      if (!r.rowCount) throw new HttpError(404, 'No existe');
      res.json({ id: req.params.id, leida: true });
    }));
  },
  events: {
    'restaurante.validado': (_e, d) => avisar(d.usuarioId, 'validacion', d.validado ? `Tu restaurante ${d.nombre} fue validado. Ya puedes publicar excedentes.` : `Tu restaurante ${d.nombre} fue rechazado.`),
    'fundacion.validada': (_e, d) => avisar(d.usuarioId, 'validacion', d.validado ? `Tu fundación ${d.nombre} fue validada. Ya puedes solicitar donaciones.` : `Tu fundación ${d.nombre} fue rechazada.`),
    'donacion.solicitada': (_e, d) => avisar(d.restauranteUsuarioId, 'donacion', `Nueva solicitud de donación: ${d.cantidad} de ${d.producto}.`),
    'donacion.aprobada': (_e, d) => avisar(d.fundacionUsuarioId, 'donacion', `Tu solicitud de ${d.producto} fue aprobada. Revisa tu código de recogida.`),
    'donacion.rechazada': (_e, d) => avisar(d.fundacionUsuarioId, 'donacion', `Tu solicitud de ${d.producto} fue rechazada${d.motivo ? ': ' + d.motivo : ''}.`),
    'donacion.vencida': (_e, d) => avisar(d.fundacionUsuarioId, 'donacion', `La donación de ${d.producto} venció sin recogerse.`),
    'reserva.creada': async (_e, d) => { await avisar(d.restauranteUsuarioId, 'reserva', `Nueva reserva: ${d.cantidad} de ${d.producto}.`); await avisar(d.consumidorId, 'reserva', `Reservaste ${d.cantidad} de ${d.producto}. Recoge antes de la hora límite.`); },
    'reserva.cancelada': (_e, d) => avisar(d.restauranteUsuarioId, 'reserva', `Se canceló una reserva de ${d.producto || 'un producto'}.`),
    'reserva.vencida': (_e, d) => avisar(d.consumidorId, 'reserva', `Tu reserva de ${d.producto} venció sin recogerse.`),
    'entrega.confirmada': async (_e, d) => { await avisar(d.beneficiarioId, 'entrega', `Entrega confirmada: ${d.producto}. ¡Gracias por rescatar comida!`); },
    'recogida.incumplida': (_e, d) => avisar(d.beneficiarioId, 'incumplimiento', `No recogiste ${d.producto}. Tres incumplimientos suspenden la cuenta.`),
  },
});
