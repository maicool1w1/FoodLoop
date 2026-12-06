// reportes: indicadores de impacto calculados desde eventos (RF-10). Servicio de lectura independiente.
const { start, pool, ah, requireAuth, config } = require('../../libs/common');

const schema = `
CREATE TABLE IF NOT EXISTS publicaciones (excedente_id UUID PRIMARY KEY, restaurante_usuario_id UUID, destino TEXT, categoria TEXT, kg NUMERIC, fecha DATE DEFAULT current_date);
CREATE TABLE IF NOT EXISTS entregas (recogida_id UUID PRIMARY KEY, origen TEXT, kg NUMERIC, cantidad NUMERIC, beneficiario_id UUID, restaurante_usuario_id UUID, fecha DATE DEFAULT current_date);`;

start({
  port: 5009,
  schema,
  routes(app) {
    app.get('/reportes/impacto', requireAuth('admin', 'restaurante'), ah(async (req, res) => {
      const desde = req.query.desde || '2000-01-01'; const hasta = req.query.hasta || '2100-01-01';
      const filtroRest = req.user.rol === 'restaurante' ? 'AND restaurante_usuario_id = $3' : '';
      const p = req.user.rol === 'restaurante' ? [desde, hasta, req.user.sub] : [desde, hasta];
      const { rows: [e] } = await pool.query(`SELECT COALESCE(sum(kg),0)::float kg, count(*) FILTER (WHERE origen='donacion')::int donaciones,
        COALESCE(sum(kg) FILTER (WHERE origen='donacion'),0)::float kg_donados, COALESCE(sum(cantidad) FILTER (WHERE origen='reserva'),0)::float productos_vendidos,
        count(DISTINCT beneficiario_id)::int beneficiarios_activos FROM entregas WHERE fecha BETWEEN $1 AND $2 ${filtroRest}`, p);
      const { rows: [pub] } = await pool.query(`SELECT COALESCE(sum(kg),0)::float kg, count(DISTINCT restaurante_usuario_id)::int restaurantes_activos FROM publicaciones WHERE fecha BETWEEN $1 AND $2 ${filtroRest}`, p);
      const factor = await config('reportes/factor_co2_kg', 2.5); // kg CO2e por kg de alimento; documentar la fuente en Consul
      res.json({
        periodo: { desde, hasta },
        kgRecuperados: e.kg, donacionesRealizadas: e.donaciones, kgDonados: e.kg_donados, productosComercializados: e.productos_vendidos,
        participacion: { restaurantesActivos: pub.restaurantes_activos, beneficiariosActivos: e.beneficiarios_activos },
        kgPublicados: pub.kg, tasaAprovechamientoPct: pub.kg ? Math.round((e.kg / pub.kg) * 1000) / 10 : 0,
        emisionesEvitadasKgCO2e: Math.round(e.kg * factor * 10) / 10, factorEmision: factor,
      });
    }));
  },
  events: {
    'excedente.publicado': async (_e, d) => {
      await pool.query('INSERT INTO publicaciones (excedente_id, restaurante_usuario_id, destino, categoria, kg) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [d.id, d.restauranteUsuarioId, d.destino, d.categoria, d.cantidad * d.kgPorUnidad]);
    },
    'entrega.confirmada': async (_e, d) => {
      await pool.query('INSERT INTO entregas (recogida_id, origen, kg, cantidad, beneficiario_id, restaurante_usuario_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
        [d.recogidaId, d.origen, d.kg, d.cantidad, d.beneficiarioId, d.restauranteUsuarioId]);
    },
  },
});
