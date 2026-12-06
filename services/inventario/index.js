// inventario: excedentes, destino (donación/venta), disponibilidad y apartados.
// Fuente de verdad de la disponibilidad: aquí se garantiza que no haya sobreventa ni apartados duplicados (RN-03).
const crypto = require('crypto');
const { z } = require('zod');
const { start, pool, tx, addEvent, requireAuth, requireInternal, HttpError, ah, businessCounter, SERVICE } = require('../../libs/common');

const schema = `
CREATE TABLE IF NOT EXISTS restaurantes_validados (usuario_id UUID PRIMARY KEY, restaurante_id UUID, nombre TEXT, direccion TEXT, validado BOOLEAN);
CREATE TABLE IF NOT EXISTS excedentes (id UUID PRIMARY KEY, restaurante_usuario_id UUID NOT NULL, restaurante_nombre TEXT, direccion TEXT,
  nombre TEXT NOT NULL, descripcion TEXT, categoria TEXT NOT NULL, unidad TEXT NOT NULL DEFAULT 'unidad', kg_por_unidad NUMERIC NOT NULL DEFAULT 1,
  cantidad NUMERIC NOT NULL CHECK (cantidad > 0), cantidad_disponible NUMERIC NOT NULL CHECK (cantidad_disponible >= 0),
  destino TEXT NOT NULL CHECK (destino IN ('donacion','venta')), precio_original NUMERIC, precio_descuento NUMERIC,
  hora_limite TIMESTAMPTZ NOT NULL, estado TEXT NOT NULL DEFAULT 'DISPONIBLE', version INT NOT NULL DEFAULT 1, creado_en TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS apartados (id UUID PRIMARY KEY, excedente_id UUID NOT NULL REFERENCES excedentes(id), origen TEXT NOT NULL, origen_id UUID NOT NULL,
  beneficiario_id UUID NOT NULL, cantidad NUMERIC NOT NULL CHECK (cantidad > 0), estado TEXT NOT NULL DEFAULT 'ACTIVO', creado_en TIMESTAMPTZ DEFAULT now(),
  UNIQUE (origen, origen_id));
CREATE TABLE IF NOT EXISTS historial (id UUID PRIMARY KEY, excedente_id UUID NOT NULL, cambio JSONB NOT NULL, fecha TIMESTAMPTZ DEFAULT now());`;

const CATEGORIAS = ['preparados', 'panaderia', 'frutas_verduras', 'lacteos', 'proteinas', 'otros'];
const base = z.object({
  nombre: z.string().min(2), descripcion: z.string().optional(), categoria: z.enum(CATEGORIAS), unidad: z.string().default('unidad'),
  kgPorUnidad: z.number().positive().default(1), cantidad: z.number().positive(), destino: z.enum(['donacion', 'venta']),
  precioOriginal: z.number().positive().optional(), precioDescuento: z.number().positive().optional(), horaLimite: z.string().datetime(),
});
// RF-04 / RN-06: la venta exige precios y al menos 30 % de descuento.
function validarDestino(b) {
  if (new Date(b.horaLimite) <= new Date()) throw new HttpError(400, 'La hora límite debe ser futura');
  if (b.destino === 'venta') {
    if (!b.precioOriginal || !b.precioDescuento) throw new HttpError(400, 'La venta requiere precio original y precio con descuento');
    if (b.precioDescuento > b.precioOriginal * 0.7) throw new HttpError(400, 'El descuento debe ser de al menos 30 %');
  }
}
const view = (e) => ({ id: e.id, restauranteUsuarioId: e.restaurante_usuario_id, restaurante: e.restaurante_nombre, direccion: e.direccion, nombre: e.nombre,
  descripcion: e.descripcion, categoria: e.categoria, unidad: e.unidad, kgPorUnidad: Number(e.kg_por_unidad), cantidad: Number(e.cantidad),
  disponible: Number(e.cantidad_disponible), destino: e.destino, precioOriginal: e.precio_original && Number(e.precio_original),
  precioDescuento: e.precio_descuento && Number(e.precio_descuento), horaLimite: e.hora_limite, estado: e.estado, version: e.version });

async function liberar(origen, origenId, correlationId) {
  await tx(async (db) => {
    const { rows: [a] } = await db.query(`UPDATE apartados SET estado='LIBERADO' WHERE origen=$1 AND origen_id=$2 AND estado='ACTIVO' RETURNING *`, [origen, origenId]);
    if (!a) return;
    const { rows: [e] } = await db.query(`UPDATE excedentes SET cantidad_disponible = cantidad_disponible + $2, version = version + 1,
      estado = CASE WHEN hora_limite > now() THEN 'DISPONIBLE' ELSE estado END WHERE id=$1 RETURNING *`, [a.excedente_id, a.cantidad]);
    await addEvent(db, 'excedente.actualizado', view(e), correlationId);
  });
}

start({
  port: 5003,
  schema,
  routes(app) {
    app.post('/excedentes', requireAuth('restaurante'), ah(async (req, res) => {
      const b = base.parse(req.body); validarDestino(b);
      const { rows: [r] } = await pool.query('SELECT * FROM restaurantes_validados WHERE usuario_id=$1', [req.user.sub]);
      if (!r?.validado) throw new HttpError(403, 'Tu restaurante aún no está validado por el administrador (RN-01)');
      const e = await tx(async (db) => {
        const { rows: [e] } = await db.query(`INSERT INTO excedentes (id, restaurante_usuario_id, restaurante_nombre, direccion, nombre, descripcion, categoria, unidad, kg_por_unidad,
          cantidad, cantidad_disponible, destino, precio_original, precio_descuento, hora_limite) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11,$12,$13,$14) RETURNING *`,
          [crypto.randomUUID(), req.user.sub, r.nombre, r.direccion, b.nombre, b.descripcion || null, b.categoria, b.unidad, b.kgPorUnidad, b.cantidad, b.destino,
            b.precioOriginal || null, b.precioDescuento || null, b.horaLimite]);
        await addEvent(db, 'excedente.publicado', view(e), req.correlationId);
        return e;
      });
      businessCounter.inc({ service: SERVICE, operation: 'excedente_publicado' });
      res.status(201).json(view(e));
    }));

    app.patch('/excedentes/:id', requireAuth('restaurante'), ah(async (req, res) => {
      const b = base.partial().parse(req.body);
      const e = await tx(async (db) => {
        const { rows: [cur] } = await db.query('SELECT * FROM excedentes WHERE id=$1 FOR UPDATE', [req.params.id]);
        if (!cur) throw new HttpError(404, 'No existe');
        if (cur.restaurante_usuario_id !== req.user.sub) throw new HttpError(403, 'Solo el restaurante dueño puede editar');
        const activos = await db.query(`SELECT 1 FROM apartados WHERE excedente_id=$1 AND estado='ACTIVO' LIMIT 1`, [cur.id]);
        if (b.destino && b.destino !== cur.destino && activos.rowCount) throw new HttpError(409, 'No se puede cambiar el destino con solicitudes o reservas activas');
        const merged = { destino: cur.destino, precioOriginal: cur.precio_original && Number(cur.precio_original), precioDescuento: cur.precio_descuento && Number(cur.precio_descuento), horaLimite: new Date(cur.hora_limite).toISOString(), ...b };
        validarDestino(merged);
        let disponible = Number(cur.cantidad_disponible);
        if (b.cantidad !== undefined) {
          const apartado = Number(cur.cantidad) - Number(cur.cantidad_disponible);
          if (b.cantidad < apartado) throw new HttpError(409, `No puede ser menor a lo ya apartado (${apartado})`);
          disponible = b.cantidad - apartado;
        }
        const { rows: [e] } = await db.query(`UPDATE excedentes SET nombre=COALESCE($2,nombre), descripcion=COALESCE($3,descripcion), categoria=COALESCE($4,categoria),
          cantidad=COALESCE($5,cantidad), cantidad_disponible=$6, destino=$7, precio_original=$8, precio_descuento=$9, hora_limite=$10, version=version+1,
          estado = CASE WHEN $6 = 0 THEN 'AGOTADO' ELSE 'DISPONIBLE' END WHERE id=$1 RETURNING *`,
          [cur.id, b.nombre, b.descripcion, b.categoria, b.cantidad, disponible, merged.destino, merged.precioOriginal || null, merged.precioDescuento || null, merged.horaLimite]);
        await db.query('INSERT INTO historial (id, excedente_id, cambio) VALUES ($1,$2,$3)', [crypto.randomUUID(), cur.id, { por: req.user.sub, cambios: b }]);
        await addEvent(db, 'excedente.actualizado', view(e), req.correlationId);
        return e;
      });
      res.json(view(e));
    }));

    app.get('/excedentes', ah(async (req, res) => {
      const { destino, categoria, mios } = req.query;
      const cond = ['hora_limite > now()', "estado <> 'RETIRADO'"]; const params = [];
      if (destino) { params.push(destino); cond.push(`destino=$${params.length}`); }
      if (categoria) { params.push(categoria); cond.push(`categoria=$${params.length}`); }
      if (mios && req.headers['x-user-id']) { params.push(req.headers['x-user-id']); cond.push(`restaurante_usuario_id=$${params.length}`); }
      else cond.push('cantidad_disponible > 0');
      const { rows } = await pool.query(`SELECT * FROM excedentes WHERE ${cond.join(' AND ')} ORDER BY hora_limite LIMIT 100`, params);
      res.json(rows.map(view));
    }));

    app.get('/excedentes/:id', ah(async (req, res) => {
      const { rows: [e] } = await pool.query('SELECT * FROM excedentes WHERE id=$1', [req.params.id]);
      if (!e) throw new HttpError(404, 'No existe');
      res.json(view(e));
    }));

    app.get('/excedentes/:id/disponibilidad', ah(async (req, res) => {
      const { rows: [e] } = await pool.query('SELECT cantidad_disponible, hora_limite, estado FROM excedentes WHERE id=$1', [req.params.id]);
      if (!e) throw new HttpError(404, 'No existe');
      res.json({ disponible: Number(e.cantidad_disponible), horaLimite: e.hora_limite, estado: e.estado });
    }));

    // Interno: apartar cantidad de forma atómica (bloqueo de fila) e idempotente (UNIQUE origen, origen_id).
    app.post('/excedentes/:id/apartados', requireInternal, ah(async (req, res) => {
      const b = z.object({ origen: z.enum(['reserva', 'donacion']), origenId: z.string().uuid(), beneficiarioId: z.string().uuid(), cantidad: z.number().positive() }).parse(req.body);
      const result = await tx(async (db) => {
        const prev = await db.query('SELECT * FROM apartados WHERE origen=$1 AND origen_id=$2', [b.origen, b.origenId]);
        if (prev.rowCount) return { status: 200, apartado: prev.rows[0] }; // reintento: misma respuesta
        const { rows: [e] } = await db.query('SELECT * FROM excedentes WHERE id=$1 FOR UPDATE', [req.params.id]);
        if (!e) throw new HttpError(404, 'Excedente no existe');
        if (new Date(e.hora_limite) <= new Date()) throw new HttpError(409, 'El excedente ya venció');
        if ((b.origen === 'reserva') !== (e.destino === 'venta')) throw new HttpError(409, 'El destino del excedente no corresponde (RN-02)');
        if (Number(e.cantidad_disponible) < b.cantidad) throw new HttpError(409, `Sin disponibilidad suficiente (quedan ${Number(e.cantidad_disponible)})`);
        const { rows: [a] } = await db.query('INSERT INTO apartados (id, excedente_id, origen, origen_id, beneficiario_id, cantidad) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
          [crypto.randomUUID(), e.id, b.origen, b.origenId, b.beneficiarioId, b.cantidad]);
        const { rows: [u] } = await db.query(`UPDATE excedentes SET cantidad_disponible = cantidad_disponible - $2, version = version + 1,
          estado = CASE WHEN cantidad_disponible - $2 = 0 THEN 'AGOTADO' ELSE estado END WHERE id=$1 RETURNING *`, [e.id, b.cantidad]);
        await addEvent(db, u.estado === 'AGOTADO' ? 'excedente.agotado' : 'excedente.actualizado', view(u), req.correlationId);
        return { status: 201, apartado: a, excedente: view(u) };
      });
      res.status(result.status).json(result);
    }));
  },
  events: {
    'restaurante.validado': async (_e, d) => {
      await pool.query(`INSERT INTO restaurantes_validados (usuario_id, restaurante_id, nombre, direccion, validado) VALUES ($1,$2,$3,$4,$5)
        ON CONFLICT (usuario_id) DO UPDATE SET validado=$5, nombre=$3, direccion=$4`, [d.usuarioId, d.id, d.nombre, d.direccion, d.validado]);
    },
    // Compensaciones: liberar lo apartado (RN-04).
    'reserva.cancelada': (e, d) => liberar('reserva', d.reservaId, e.correlationId),
    'reserva.vencida': (e, d) => liberar('reserva', d.reservaId, e.correlationId),
    'donacion.vencida': (e, d) => liberar('donacion', d.donacionId, e.correlationId),
    'entrega.confirmada': async (_e, d) => {
      await pool.query(`UPDATE apartados SET estado='ENTREGADO' WHERE origen=$1 AND origen_id=$2`, [d.origen, d.origenId]);
    },
  },
});
