# FoodLoop — Microservicios para redistribución de excedentes alimentarios

Parcial 2 · Fundamentos de Arquitectura (1419) · Politécnico Internacional · Docente: Edgar Humberto Angel Millán
Integrante: **Aldo Rosas** · Diseño completo en `docs/FoodLoop_Ingenieria_Arquitectura.pdf`.

Restaurantes publican excedentes y eligen su destino: **donación** (fundaciones validadas) o **venta con descuento** (consumidores).
Se reserva o solicita, se recoge en el restaurante con un **código de 6 dígitos** y la entrega actualiza inventario e indicadores de impacto.

## Arquitectura

```
Cliente ──► API Gateway (Nginx :8080) ──► BFF web (:4000) ──► 9 microservicios (Node.js + Express, una base PostgreSQL c/u)
              JWT · rate limit · CORS        composición +            │  REST síncrono (timeout, reintentos, circuit breaker)
              X-Correlation-Id               degradación              └─ eventos RabbitMQ (outbox, consumidores idempotentes, DLQ)
Consul (registro + health checks + configuración KV) · Prometheus + Grafana · Jaeger (OpenTelemetry) · Loki + Promtail
```

| Servicio | Puerto | Responsabilidad |
|---|---|---|
| usuarios | 5001 | Registro, login JWT RS256, refresh rotativo, verificación para el gateway, suspensión (RN-08) |
| restaurantes | 5002 | Restaurantes y fundaciones; validación del administrador (RN-01) |
| inventario | 5003 | Excedentes, destino, disponibilidad, **apartados atómicos** (RN-03) |
| donaciones | 5004 | Solicitudes de fundaciones, aprobación, vencimiento |
| comercializacion | 5005 | Catálogo de venta (proyección CQRS desde eventos) |
| reservas | 5006 | Reservas con Idempotency-Key, límite por consumidor desde Consul, vencimiento |
| logistica | 5007 | Recogidas, código de 6 dígitos, confirmación, incumplimientos |
| notificaciones | 5008 | Bandeja de avisos generada solo por eventos |
| reportes | 5009 | Kg recuperados, donaciones, ventas, tasa de aprovechamiento, CO₂e |

## Ejecutar

Requisitos: Docker Desktop (o Docker + Compose v2). Para las pruebas: `curl` y `jq`.

```bash
# Create an untracked .env containing the required variables listed below.
docker compose up -d --build        # primera vez: unos minutos
docker compose ps                   # esperar a que postgres y rabbitmq estén healthy
```

Configura en `.env` valores privados para `INTERNAL_TOKEN`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `RABBITMQ_DEFAULT_USER`, `RABBITMQ_DEFAULT_PASS`, `RABBITMQ_URL`, `GRAFANA_ADMIN_PASSWORD`, `USUARIOS_DB_PASSWORD`, `RESTAURANTES_DB_PASSWORD`, `INVENTARIO_DB_PASSWORD`, `DONACIONES_DB_PASSWORD`, `COMERCIALIZACION_DB_PASSWORD`, `RESERVAS_DB_PASSWORD`, `LOGISTICA_DB_PASSWORD`, `NOTIFICACIONES_DB_PASSWORD` y `REPORTES_DB_PASSWORD`. También configura `USUARIOS_DATABASE_URL`, `RESTAURANTES_DATABASE_URL`, `INVENTARIO_DATABASE_URL`, `DONACIONES_DATABASE_URL`, `COMERCIALIZACION_DATABASE_URL`, `RESERVAS_DATABASE_URL`, `LOGISTICA_DATABASE_URL`, `NOTIFICACIONES_DATABASE_URL` y `REPORTES_DATABASE_URL` con la URL privada correspondiente a cada base. Codifica para URL las contraseñas incluidas en esas URL. No publiques `.env` ni archivos `.env*`.

Genera un par de claves JWT de desarrollo local en `infra/keys/`; esa carpeta está excluida de Git:

```bash
mkdir -p infra/keys
openssl genrsa -out infra/keys/jwt_private.pem 2048
openssl rsa -in infra/keys/jwt_private.pem -pubout -out infra/keys/jwt_public.pem
```

Para las pruebas, exporta `ADMIN_EMAIL` y `ADMIN_PASSWORD` en la terminal y luego ejecuta `bash tests/acceptance/run.sh`.

| Herramienta | URL |
|---|---|
| API (gateway) | http://localhost:8080/api/v1 |
| Consul (servicios, salud, KV) | http://localhost:8500 |
| RabbitMQ (colas, DLQ) | http://localhost:15672 — credenciales configuradas localmente |
| Prometheus (métricas, alertas) | http://localhost:9090 |
| Grafana (Prometheus, Loki, Jaeger) | http://localhost:3001 — contraseña configurada localmente |
| Jaeger (trazas) | http://localhost:16686 |

## Endpoints principales (`/api/v1`, a través del gateway)

| Método y ruta | Rol |
|---|---|
| `POST /auth/registro` · `POST /auth/login` · `POST /auth/refresh` | público |
| `GET /usuarios/me` | autenticado |
| `POST /restaurantes` · `GET /restaurantes/mio` · `PATCH /restaurantes/:id/validacion` | restaurante / admin |
| `POST /fundaciones` · `PATCH /fundaciones/:id/validacion` | fundación / admin |
| `POST /excedentes` · `PATCH /excedentes/:id` · `GET /excedentes?destino=&categoria=` | restaurante / autenticado |
| `GET /catalogo?categoria=&pagina=` · `GET /catalogo/:id` | público |
| `POST /reservas` (header `Idempotency-Key`) · `GET /reservas/mias` · `DELETE /reservas/:id` | consumidor |
| `POST /donaciones` · `PATCH /donaciones/:id/aprobacion` · `GET /donaciones` | fundación / restaurante |
| `GET /recogidas` · `GET /recogidas/:id/contacto` · `POST /recogidas/:id/confirmacion` | autenticado / restaurante |
| `GET /notificaciones` · `PATCH /notificaciones/:id/leida` | autenticado |
| `GET /reportes/impacto?desde=&hasta=` | admin / restaurante |
| `GET /vista/excedente/:id` · `GET /vista/panel` · `GET /vista/mi-organizacion` (BFF, composición) | autenticado |

Cada servicio expone además `/health/live`, `/health/ready` y `/metrics` (solo en la red interna).

## Observabilidad y CI

- Los servicios registran peticiones como JSON con `correlationId`, `trace_id` y `span_id`; el gateway crea o propaga `traceparent`. Los IDs de traza no se etiquetan en Prometheus para evitar alta cardinalidad.
- Prometheus retiene 90 días y calcula disponibilidad (objetivo ≥ 99.5 % sin respuestas 5xx) y latencia (objetivo ≥ 95 % de solicitudes por debajo de 1 s) en ventanas móviles de 30 días. Las reglas y alertas están en `infra/prometheus/alerts.yml`; una ventana necesita acumular tráfico para ser representativa.
- GitHub Actions levanta los servicios con PostgreSQL real, genera claves y credenciales efímeras solo durante el job y ejecuta `tests/acceptance/run.sh`. No requiere secretos de producción.

## Despliegue mínimo en Render + Neon

`render.yaml` define `foodloop-usuarios` y `foodloop-restaurantes` como servicios privados en Ohio y `foodloop-bff` como servicio web gratuito. El BFF público enruta las llamadas a los dos servicios mediante la red privada; los servicios core no exponen puertos públicos. En este perfil mínimo no se despliega Nginx, así que tampoco aplica el rate limit del gateway local. El BFF gratuito puede tardar cerca de un minuto en reanudarse después de estar inactivo.

**Los dos servicios privados son recursos de pago** (plan inicial `0.5c-512mb` cada uno); revisa el precio vigente de Render antes de crear/sincronizar el Blueprint. La base de datos continúa en Neon y su URL se ingresa como variable secreta en Render.

En Render, al sincronizar el Blueprint, completa los valores solicitados sin escribirlos en `render.yaml` ni en Git:

1. `JWT_PUBLIC_KEY_BASE64` en el grupo `foodloop-shared`, y `JWT_PRIVATE_KEY_BASE64` solo en `foodloop-usuarios`. Genera un par nuevo para la nube y codifica cada PEM en Base64; no reutilices una clave publicada o de desarrollo.
2. `DATABASE_URL` en cada servicio core con su cadena de conexión Neon correspondiente (`usuarios` y `restaurantes`, con SSL).
3. `ADMIN_EMAIL` y `ADMIN_PASSWORD` en `foodloop-usuarios`.

Render genera `INTERNAL_TOKEN` y lo comparte mediante el grupo de entorno. Los servicios escuchan en `PORT=10000`; el BFF tiene health check HTTP y Render comprueba por TCP los servicios privados. Docker Compose usa health checks de aplicación (`/health/ready`) para los servicios locales. En Render, `/metrics` requiere el token interno y no se publica al navegador.

Este Blueprint es intencionalmente un **perfil mínimo de demostración**, no el despliegue completo: desactiva Consul y RabbitMQ, por lo que eventos/outbox quedan pendientes, y las rutas del BFF para los otros siete microservicios no estarán disponibles. Prometheus, Grafana y Loki se ejecutan en el perfil local de Docker Compose; para medir SLI/SLO en la nube hace falta desplegar/configurar un colector y almacenamiento de métricas adicionales.

## Escenarios de falla para la sustentación

| Prueba | Cómo | Qué se observa |
|---|---|---|
| PA-05 Caída de inventario | `docker compose stop inventario` y reservar | 503 rápido; en Grafana `circuit_breaker_open{target="inventario"}=1`; `docker compose start inventario` y se recupera solo |
| PA-06 Caída de notificaciones | `docker compose stop notificaciones`, reservar, `start` | La reserva funciona; los mensajes esperan en la cola `notificaciones.events` y se procesan al volver |
| PA-07 Caída de RabbitMQ | `docker compose stop rabbitmq`, reservar, `start` | La reserva se crea; el evento queda en la tabla `outbox` y se publica al volver |
| PA-10 Escalado y descubrimiento | `docker compose up -d --scale reservas=3` | 3 instancias sanas en Consul; al detener una sale del registro |
| PA-11 Configuración en caliente | En Consul KV cambiar `foodloop/reservas/max_activas` a `1` | En ≤ 30 s la segunda reserva del mismo consumidor se rechaza, sin reiniciar |
| PA-12 Trazabilidad | Tomar `X-Correlation-Id` de una respuesta | Buscarlo en Grafana › Explore › Loki `{service=~".+"} |= "<id>"`; ver la traza en Jaeger |
| PA-13 Vencimiento | Publicar con hora límite a 1–2 min y reservar | La reserva pasa a VENCIDA, inventario libera la cantidad y llega la notificación |

## Decisiones clave

- **Base de datos por servicio:** una instancia PostgreSQL local con 9 bases y 9 usuarios distintos (`infra/postgres/init.sh`); en la nube se separan físicamente. Las contraseñas se proporcionan mediante variables locales y no se guardan en el repositorio.
- **Integridad (RN-03):** inventario aparta con `SELECT … FOR UPDATE` dentro de una transacción y `UNIQUE (origen, origen_id)`; reservas usa `Idempotency-Key` y un bloqueo transaccional por consumidor para el límite de reservas.
- **Mensajería confiable:** outbox transaccional + exchange `foodloop.events` (topic) + consumidores idempotentes (`processed_events`) + 5 reintentos con backoff + DLQ.
- **Seguridad:** JWT RS256 (solo usuarios tiene la clave privada), verificación en el gateway y de nuevo en cada servicio (rol y propiedad), endpoints internos protegidos con token interno y bloqueados en el BFF, bcrypt, bloqueo tras 5 intentos, rate limit, Ley 1581 (autorización en el registro y contacto visible solo con operación activa).
- **Claves JWT de desarrollo** generadas localmente en `infra/keys/`, carpeta excluida de Git. Para la nube: generar un par nuevo y guardarlo en el gestor de secretos.
- **Camino a la nube y a la app pública:** mismas imágenes en Kubernetes (Deployment por servicio, HPA, Ingress como gateway), PostgreSQL y RabbitMQ administrados, y un BFF móvil para la app sin tocar los microservicios.
