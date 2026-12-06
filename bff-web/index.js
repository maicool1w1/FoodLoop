// BFF web: único backend que ve el frontend. Enruta a los microservicios por nombre lógico (Consul)
// con timeout, reintentos y circuit breaker, y compone vistas que necesitan varios servicios.
const { start, call, ah, HttpError } = require('../libs/common');

// prefijo de la ruta pública -> microservicio dueño
const ROUTES = [
  ['/auth', 'usuarios'], ['/usuarios', 'usuarios'],
  ['/restaurantes', 'restaurantes'], ['/fundaciones', 'restaurantes'],
  ['/excedentes', 'inventario'], ['/donaciones', 'donaciones'], ['/catalogo', 'comercializacion'],
  ['/reservas', 'reservas'], ['/recogidas', 'logistica'], ['/notificaciones', 'notificaciones'], ['/reportes', 'reportes'],
];

start({
  port: 4000,
  db: false,
  checkBroker: false,
  routes(app) {
    // Vista compuesta para el perfil y la organización del usuario autenticado.
    app.get('/api/v1/vista/mi-organizacion', ah(async (req, res) => {
      const usuario = await call('usuarios', 'GET', '/usuarios/me', { req });
      if (usuario.status >= 400) throw new HttpError(usuario.status, usuario.data.error || 'No se pudo consultar el perfil');

      const path = usuario.data.rol === 'restaurante' ? '/restaurantes/mio'
        : usuario.data.rol === 'fundacion' ? '/fundaciones/mio' : null;
      let organizacion = null;
      let aviso = null;
      if (path) {
        try {
          const result = await call('restaurantes', 'GET', path, { req });
          if (result.status === 404) aviso = 'La organización aún no está registrada';
          else if (result.status >= 500) aviso = 'Datos de la organización no disponibles en este momento';
          else if (result.status >= 400) throw new HttpError(result.status, result.data.error || 'No se pudo consultar la organización');
          else organizacion = result.data;
        } catch (err) {
          if (!(err instanceof HttpError) || err.status !== 503) throw err;
          aviso = 'Datos de la organización no disponibles en este momento';
        }
      }
      res.json({ usuario: usuario.data, organizacion, aviso });
    }));

    // Vista compuesta: detalle de un producto = catálogo + restaurante + disponibilidad en vivo, en paralelo.
    // Si un servicio secundario falla, la pantalla se muestra igual (degradación elegante).
    app.get('/api/v1/vista/excedente/:id', ah(async (req, res) => {
      const id = req.params.id;
      const [inv, disp] = await Promise.allSettled([
        call('inventario', 'GET', `/excedentes/${id}`, { req }),
        call('inventario', 'GET', `/excedentes/${id}/disponibilidad`, { req }),
      ]);
      if (inv.status !== 'fulfilled' || inv.value.status >= 400) throw new HttpError(inv.value?.status || 503, 'Excedente no disponible');
      const e = inv.value.data;
      const [rest, cat] = await Promise.allSettled([
        call('restaurantes', 'GET', `/restaurantes/${e.restauranteUsuarioId}`, { req }),
        e.destino === 'venta' ? call('comercializacion', 'GET', `/catalogo/${id}`, { req }) : Promise.resolve(null),
      ]);
      res.json({
        excedente: e,
        disponibilidadEnVivo: disp.status === 'fulfilled' ? disp.value.data : null,
        restaurante: rest.status === 'fulfilled' && rest.value.status < 400 ? rest.value.data : { aviso: 'Datos del restaurante no disponibles en este momento' },
        oferta: cat.status === 'fulfilled' && cat.value ? cat.value.data : null,
      });
    }));

    // Panel del usuario: compone notificaciones + operaciones según el rol.
    app.get('/api/v1/vista/panel', ah(async (req, res) => {
      const rol = req.headers['x-user-role'];
      const tareas = { notificaciones: call('notificaciones', 'GET', '/notificaciones', { req }), recogidas: call('logistica', 'GET', '/recogidas', { req }) };
      if (rol === 'consumidor') tareas.reservas = call('reservas', 'GET', '/reservas/mias', { req });
      if (rol === 'restaurante') { tareas.reservas = call('reservas', 'GET', '/reservas/restaurante', { req }); tareas.donaciones = call('donaciones', 'GET', '/donaciones', { req }); }
      if (rol === 'fundacion') tareas.donaciones = call('donaciones', 'GET', '/donaciones', { req });
      const keys = Object.keys(tareas);
      const out = await Promise.allSettled(Object.values(tareas));
      res.json(Object.fromEntries(keys.map((k, i) => [k, out[i].status === 'fulfilled' ? out[i].value.data : { aviso: `${k} no disponible` }])));
    }));

    // Proxy genérico /api/v1/<recurso>/... -> servicio dueño
    app.all('/api/v1/*', ah(async (req, res) => {
      const path = req.originalUrl.replace(/^\/api\/v1/, '');
      if (/\/apartados|\/internal\//.test(path)) throw new HttpError(403, 'Ruta interna no expuesta');
      const match = ROUTES.find(([p]) => path === p || path.startsWith(p + '/') || path.startsWith(p + '?'));
      if (!match) throw new HttpError(404, 'Recurso no encontrado');
      const headers = {};
      for (const h of ['idempotency-key', 'x-user-id', 'x-user-role']) if (req.headers[h]) headers[h] = req.headers[h];
      // POST no idempotentes sin Idempotency-Key no se reintentan (evita duplicados).
      const safe = ['GET', 'HEAD'].includes(req.method) || !!req.headers['idempotency-key'];
      const r = await call(match[1], req.method, path, { req, headers, body: ['GET', 'HEAD', 'DELETE'].includes(req.method) ? undefined : req.body, retries: safe ? 2 : 0 });
      res.status(r.status).json(r.data);
    }));
  },
});
