// comercialización: catálogo de venta con precios reducidos. Vista de lectura (CQRS) alimentada por eventos de inventario.
const { start, pool, HttpError, ah } = require('../../libs/common');

const schema = `
CREATE TABLE IF NOT EXISTS catalogo (excedente_id UUID PRIMARY KEY, restaurante TEXT, direccion TEXT, nombre TEXT, descripcion TEXT, categoria TEXT,
  unidad TEXT, disponible NUMERIC, precio_original NUMERIC, precio_descuento NUMERIC, descuento_pct INT, hora_limite TIMESTAMPTZ, estado TEXT, version INT, actualizado_en TIMESTAMPTZ DEFAULT now());`;

async function proyectar(_e, d) {
  if (d.destino !== 'venta') return;
  const pct = d.precioOriginal ? Math.round((1 - d.precioDescuento / d.precioOriginal) * 100) : 0;
  // Solo se aplica si la versión es más nueva (eventos fuera de orden).
  await pool.query(`INSERT INTO catalogo (excedente_id, restaurante, direccion, nombre, descripcion, categoria, unidad, disponible, precio_original, precio_descuento, descuento_pct, hora_limite, estado, version)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (excedente_id) DO UPDATE SET disponible=EXCLUDED.disponible, nombre=EXCLUDED.nombre, descripcion=EXCLUDED.descripcion, precio_original=EXCLUDED.precio_original,
      precio_descuento=EXCLUDED.precio_descuento, descuento_pct=EXCLUDED.descuento_pct, hora_limite=EXCLUDED.hora_limite, estado=EXCLUDED.estado, version=EXCLUDED.version, actualizado_en=now()
    WHERE catalogo.version < EXCLUDED.version`,
    [d.id, d.restaurante, d.direccion, d.nombre, d.descripcion, d.categoria, d.unidad, d.disponible, d.precioOriginal, d.precioDescuento, pct, d.horaLimite, d.estado, d.version]);
}

start({
  port: 5005,
  schema,
  routes(app) {
    app.get('/catalogo', ah(async (req, res) => {
      const pagina = Math.max(1, Number(req.query.pagina || 1)); const params = [];
      let where = `disponible > 0 AND hora_limite > now()`;
      if (req.query.categoria) { params.push(req.query.categoria); where += ` AND categoria=$${params.length}`; }
      params.push((pagina - 1) * 20);
      const { rows } = await pool.query(`SELECT * FROM catalogo WHERE ${where} ORDER BY descuento_pct DESC, hora_limite LIMIT 20 OFFSET $${params.length}`, params);
      res.json({ pagina, items: rows });
    }));
    app.get('/catalogo/:id', ah(async (req, res) => {
      const { rows: [r] } = await pool.query('SELECT * FROM catalogo WHERE excedente_id=$1', [req.params.id]);
      if (!r) throw new HttpError(404, 'No está en el catálogo');
      res.json(r);
    }));
  },
  events: { 'excedente.publicado': proyectar, 'excedente.actualizado': proyectar, 'excedente.agotado': proyectar },
});
