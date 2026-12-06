// reservas: apartado de productos de venta por consumidores. Idempotencia, límite de reservas activas (Consul),
// llamada resiliente a inventario (timeout + reintentos + circuit breaker) y vencimiento automático.
const crypto = require('crypto');
const { z } = require('zod');
const { start, pool, tx, addEvent, call, config, requireAuth, HttpError, ah, businessCounter, SERVICE } = require('../../libs/common');

const schema = `
CREATE TABLE IF NOT EXISTS reservas (id UUID PRIMARY KEY, excedente_id UUID NOT NULL, consumidor_id UUID NOT NULL, restaurante_usuario_id UUID,
  producto TEXT, cantidad NUMERIC NOT NULL, kg NUMERIC, total NUMERIC, estado TEXT NOT NULL DEFAULT 'ACTIVA', hora_limite TIMESTAMPTZ,
  creado_en TIMESTAMPTZ DEFAULT now(), actualizado_en TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS idempotencia (clave TEXT PRIMARY KEY, usuario_id UUID NOT NULL, status INT NOT NULL, respuesta JSONB NOT NULL, creado_en TIMESTAMPTZ DEFAULT now());
CREATE INDEX IF NOT EXISTS reservas_consumidor ON reservas (consumidor_id, estado);`;

const view = (r) => ({ id: r.id, excedenteId: r.excedente_id, producto: r.producto, cantidad: Number(r.cantidad), kg: Number(r.kg), total: r.total && Number(r.total), estado: r.estado, horaLimite: r.hora_limite, creadoEn: r.creado_en });

start({
  port: 5006,
  schema,
  routes(app) {
    app.post('/reservas', requireAuth('consumidor'), ah(async (req, res) => {
      const key = req.headers['idempotency-key'];
      if (!key) throw new HttpError(400, 'Falta el encabezado Idempotency-Key');
      const prev = await pool.query('SELECT status, respuesta FROM idempotencia WHERE clave=$1 AND usuario_id=$2', [key, req.user.sub]);
      if (prev.rowCount) return res.status(prev.rows[0].status).json(prev.rows[0].respuesta);

      const b = z.object({ excedenteId: z.string().uuid(), cantidad: z.number().positive() }).parse(req.body);
      const max = await config('reservas/max_activas', 3); // RN-05, configurable en Consul sin redeploy
      const id = crypto.randomUUID();
      // Paso 1: cupo del consumidor. Bloqueo transaccional por consumidor (vale con varias réplicas) + fila PENDIENTE,
      // así RN-05 se cumple aun con peticiones simultáneas.
      await tx(async (db) => {
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [req.user.sub]);
        const { rows: [{ n }] } = await db.query(`SELECT count(*)::int n FROM reservas WHERE consumidor_id=$1 AND estado IN ('ACTIVA','PENDIENTE')`, [req.user.sub]);
        if (n >= max) throw new HttpError(409, `Ya tienes ${n} reservas activas (máximo ${max})`);
        await db.query(`INSERT INTO reservas (id, excedente_id, consumidor_id, cantidad, estado) VALUES ($1,$2,$3,$4,'PENDIENTE')`, [id, b.excedenteId, req.user.sub, b.cantidad]);
      });
      // Llamada síncrona a inventario: si está caído o el circuito está abierto -> 503 y no se crea nada.
      let r;
      try { r = await call('inventario', 'POST', `/excedentes/${b.excedenteId}/apartados`, { req, body: { origen: 'reserva', origenId: id, beneficiarioId: req.user.sub, cantidad: b.cantidad } }); }
      catch (err) { await pool.query('DELETE FROM reservas WHERE id=$1', [id]); throw err; }
      if (r.status >= 400) { await pool.query('DELETE FROM reservas WHERE id=$1', [id]); throw new HttpError(r.status, r.data.error || 'No se pudo apartar'); }
      const e = r.data.excedente;
      try {
        const reserva = await tx(async (db) => {
          const { rows: [x] } = await db.query(`UPDATE reservas SET estado='ACTIVA', restaurante_usuario_id=$2, producto=$3, kg=$4, total=$5, hora_limite=$6, actualizado_en=now()
            WHERE id=$1 RETURNING *`, [id, e.restauranteUsuarioId, e.nombre, b.cantidad * e.kgPorUnidad, b.cantidad * (e.precioDescuento || 0), e.horaLimite]);
          await addEvent(db, 'reserva.creada', { reservaId: id, excedenteId: b.excedenteId, consumidorId: req.user.sub, beneficiarioId: req.user.sub,
            restauranteUsuarioId: e.restauranteUsuarioId, producto: e.nombre, cantidad: b.cantidad, kg: b.cantidad * e.kgPorUnidad, horaLimite: e.horaLimite, direccion: e.direccion }, req.correlationId);
          await db.query('INSERT INTO idempotencia (clave, usuario_id, status, respuesta) VALUES ($1,$2,201,$3)', [key, req.user.sub, view(x)]);
          return x;
        });
        businessCounter.inc({ service: SERVICE, operation: 'reserva_creada' });
        res.status(201).json(view(reserva));
      } catch (err) {
        // Compensación (saga): se apartó inventario pero falló guardar la reserva -> liberar.
        await tx(async (db) => { await db.query(`UPDATE reservas SET estado='CANCELADA' WHERE id=$1`, [id]); await addEvent(db, 'reserva.cancelada', { reservaId: id, motivo: 'compensacion' }, req.correlationId); }).catch(() => {});
        throw err;
      }
    }));

    app.get('/reservas/mias', requireAuth('consumidor'), ah(async (req, res) => {
      res.json((await pool.query('SELECT * FROM reservas WHERE consumidor_id=$1 ORDER BY creado_en DESC', [req.user.sub])).rows.map(view));
    }));

    app.get('/reservas/restaurante', requireAuth('restaurante'), ah(async (req, res) => {
      res.json((await pool.query('SELECT * FROM reservas WHERE restaurante_usuario_id=$1 ORDER BY creado_en DESC', [req.user.sub])).rows.map(view));
    }));

    app.delete('/reservas/:id', requireAuth('consumidor'), ah(async (req, res) => {
      const r = await tx(async (db) => {
        const { rows: [x] } = await db.query(`UPDATE reservas SET estado='CANCELADA', actualizado_en=now() WHERE id=$1 AND consumidor_id=$2 AND estado='ACTIVA' RETURNING *`, [req.params.id, req.user.sub]);
        if (!x) throw new HttpError(404, 'Reserva activa no encontrada');
        await addEvent(db, 'reserva.cancelada', { reservaId: x.id, excedenteId: x.excedente_id, consumidorId: x.consumidor_id, restauranteUsuarioId: x.restaurante_usuario_id, producto: x.producto }, req.correlationId);
        return x;
      });
      res.json(view(r));
    }));
  },
  events: {
    'entrega.confirmada': async (_e, d) => {
      if (d.origen === 'reserva') await pool.query(`UPDATE reservas SET estado='RECOGIDA', actualizado_en=now() WHERE id=$1`, [d.origenId]);
    },
  },
  jobs: [async () => {
    // RN-04: vencimiento de reservas no recogidas.
    const { rows } = await pool.query(`SELECT id FROM reservas WHERE estado='ACTIVA' AND hora_limite <= now() LIMIT 100`);
    for (const { id } of rows) {
      await tx(async (db) => {
        const { rows: [x] } = await db.query(`UPDATE reservas SET estado='VENCIDA', actualizado_en=now() WHERE id=$1 AND estado='ACTIVA' RETURNING *`, [id]);
        if (x) await addEvent(db, 'reserva.vencida', { reservaId: x.id, excedenteId: x.excedente_id, consumidorId: x.consumidor_id, restauranteUsuarioId: x.restaurante_usuario_id, producto: x.producto });
      });
    }
  }],
});
