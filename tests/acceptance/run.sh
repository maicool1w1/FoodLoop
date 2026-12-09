#!/usr/bin/env bash
# Pruebas de aceptación de FoodLoop contra el gateway (sistema levantado con docker compose up -d --build).
# Requiere: curl y jq.
set -u
GW=${GW:-http://localhost:8080/api/v1}
J='Content-Type: application/json'
failures=0
ok() { echo "  [OK] $1"; }
fail() { echo "  [FALLA] $1"; failures=$((failures + 1)); }
ts=$(date +%s)
ADMIN_EMAIL=${ADMIN_EMAIL:?Set ADMIN_EMAIL in your local environment}
ADMIN_PASSWORD=${ADMIN_PASSWORD:?Set ADMIN_PASSWORD in your local environment}
TEST_PASSWORD=$(tr -dc 'A-Za-z0-9' </dev/urandom | head -c 24)
login() { curl -s -XPOST $GW/auth/login -H "$J" -d "{\"correo\":\"$1\",\"clave\":\"$2\"}" | jq -r .accessToken; }
reg() { curl -s -XPOST $GW/auth/registro -H "$J" -d "{\"correo\":\"$1\",\"clave\":\"$TEST_PASSWORD\",\"nombre\":\"$2\",\"rol\":\"$3\",\"aceptaDatos\":true}" >/dev/null; }

echo "== Preparación =="
ADMIN=$(login "$ADMIN_EMAIL" "$ADMIN_PASSWORD")
reg "rest$ts@foodloop.co" "Restaurante Demo" restaurante; REST=$(login "rest$ts@foodloop.co" "$TEST_PASSWORD")
reg "fund$ts@foodloop.co" "Fundación Demo" fundacion; FUND=$(login "fund$ts@foodloop.co" "$TEST_PASSWORD")
reg "cons$ts@foodloop.co" "Consumidor Demo" consumidor; CONS=$(login "cons$ts@foodloop.co" "$TEST_PASSWORD")
RID=$(curl -s -XPOST $GW/restaurantes -H "$J" -H "Authorization: Bearer $REST" -d '{"nombre":"Restaurante Demo","nit":"900123456","direccion":"Calle 26 # 13-19, Bogotá"}' | jq -r .id)
FID=$(curl -s -XPOST $GW/fundaciones -H "$J" -H "Authorization: Bearer $FUND" -d '{"nombre":"Fundación Demo","nit":"800654321","direccion":"Carrera 7 # 45-10","beneficiarios":120}' | jq -r .id)
curl -s -XPATCH $GW/restaurantes/$RID/validacion -H "$J" -H "Authorization: Bearer $ADMIN" -d '{"aprobado":true}' >/dev/null
curl -s -XPATCH $GW/fundaciones/$FID/validacion -H "$J" -H "Authorization: Bearer $ADMIN" -d '{"aprobado":true}' >/dev/null
sleep 3   # eventos de validación viajan por RabbitMQ a inventario y donaciones
HL=$(date -u -d '+3 hours' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+3H +%Y-%m-%dT%H:%M:%SZ)

echo "== PA-01 Flujo de venta =="
EV=$(curl -s -XPOST $GW/excedentes -H "$J" -H "Authorization: Bearer $REST" -d "{\"nombre\":\"Almuerzo ejecutivo\",\"categoria\":\"preparados\",\"cantidad\":10,\"kgPorUnidad\":0.5,\"destino\":\"venta\",\"precioOriginal\":18000,\"precioDescuento\":9000,\"horaLimite\":\"$HL\"}" | jq -r .id)
RES=$(curl -s -XPOST $GW/reservas -H "$J" -H "Authorization: Bearer $CONS" -H "Idempotency-Key: pa01-$ts" -d "{\"excedenteId\":\"$EV\",\"cantidad\":2}")
[ "$(echo $RES | jq -r .estado)" = "ACTIVA" ] && ok "reserva creada" || fail "reserva: $RES"
sleep 3
CODIGO=$(curl -s $GW/recogidas -H "Authorization: Bearer $CONS" | jq -r '.[0].codigo'); RG=$(curl -s $GW/recogidas -H "Authorization: Bearer $REST" | jq -r '.[0].id')
C=$(curl -s -XPOST $GW/recogidas/$RG/confirmacion -H "$J" -H "Authorization: Bearer $REST" -d "{\"codigo\":\"$CODIGO\"}" | jq -r .estado)
[ "$C" = "ENTREGADA" ] && ok "entrega confirmada con código $CODIGO" || fail "confirmación"

echo "== PA-02 Flujo de donación =="
ED=$(curl -s -XPOST $GW/excedentes -H "$J" -H "Authorization: Bearer $REST" -d "{\"nombre\":\"Pan del día\",\"categoria\":\"panaderia\",\"cantidad\":20,\"kgPorUnidad\":0.2,\"destino\":\"donacion\",\"horaLimite\":\"$HL\"}" | jq -r .id)
DON=$(curl -s -XPOST $GW/donaciones -H "$J" -H "Authorization: Bearer $FUND" -d "{\"excedenteId\":\"$ED\",\"cantidad\":15}" | jq -r .id)
A=$(curl -s -XPATCH $GW/donaciones/$DON/aprobacion -H "$J" -H "Authorization: Bearer $REST" -d '{"aprobado":true}' | jq -r .estado)
[ "$A" = "APROBADA" ] && ok "donación aprobada" || fail "aprobación"

echo "== PA-03 Concurrencia: 32 reservas simultáneas sobre 10 unidades (4 consumidores) =="
EC=$(curl -s -XPOST $GW/excedentes -H "$J" -H "Authorization: Bearer $REST" -d "{\"nombre\":\"Postre\",\"categoria\":\"otros\",\"cantidad\":10,\"destino\":\"venta\",\"precioOriginal\":8000,\"precioDescuento\":4000,\"horaLimite\":\"$HL\"}" | jq -r .id)
for c in 1 2 3 4; do reg "cc$c$ts@foodloop.co" "C$c" consumidor; done
R=$( for c in 1 2 3 4; do T=$(login "cc$c$ts@foodloop.co" "$TEST_PASSWORD"); for i in $(seq 1 8); do curl -s -o /dev/null -w "%{http_code}\n" -XPOST $GW/reservas -H "$J" -H "Authorization: Bearer $T" -H "Idempotency-Key: pa03-$c-$i-$ts" -d "{\"excedenteId\":\"$EC\",\"cantidad\":1}" & done; done; wait )
echo "$R" | sort | uniq -c
DISP=$(curl -s $GW/excedentes/$EC/disponibilidad -H "Authorization: Bearer $REST" | jq -r .disponible)
CREATED=$(echo "$R" | grep -c '^201$')
BAD=$(echo "$R" | grep -Ev '^(201|409)$' | wc -l)
[ "$DISP" = "0" ] && [ "$CREATED" -eq 10 ] && [ "$BAD" -eq 0 ] && ok "10 reservas aceptadas, sin sobreventa" || fail "disponible=$DISP; creadas=$CREATED; códigos inesperados=$BAD"

echo "== PA-04 Idempotencia =="
K="pa04-$ts"; EI=$(curl -s -XPOST $GW/excedentes -H "$J" -H "Authorization: Bearer $REST" -d "{\"nombre\":\"Sopa\",\"categoria\":\"preparados\",\"cantidad\":5,\"destino\":\"venta\",\"precioOriginal\":6000,\"precioDescuento\":3000,\"horaLimite\":\"$HL\"}" | jq -r .id)
reg "idem$ts@foodloop.co" "Idem" consumidor; TI=$(login "idem$ts@foodloop.co" "$TEST_PASSWORD")
A1=$(curl -s -XPOST $GW/reservas -H "$J" -H "Authorization: Bearer $TI" -H "Idempotency-Key: $K" -d "{\"excedenteId\":\"$EI\",\"cantidad\":1}" | jq -r .id)
A2=$(curl -s -XPOST $GW/reservas -H "$J" -H "Authorization: Bearer $TI" -H "Idempotency-Key: $K" -d "{\"excedenteId\":\"$EI\",\"cantidad\":1}" | jq -r .id)
[ -n "$A1" ] && [ "$A1" != "null" ] && [ "$A1" = "$A2" ] && ok "misma reserva ($A1)" || fail "duplicada o respuesta inválida (1=$A1, 2=$A2)"

echo "== PA-08 Seguridad =="
S1=$(curl -s -o /dev/null -w "%{http_code}" -XPOST $GW/excedentes -H "$J" -d '{}')
S2=$(curl -s -o /dev/null -w "%{http_code}" -XPOST $GW/excedentes -H "$J" -H "Authorization: Bearer $CONS" -d '{}')
S3=$(curl -s -o /dev/null -w "%{http_code}" "$GW/no-existe" -H "Authorization: Bearer $CONS")
S4=$(curl -s -o /dev/null -w "%{http_code}" "$GW/restaurantes/00000000-0000-4000-8000-000000000000" -H "Authorization: Bearer $CONS")
[ "$S1" = "401" ] && ok "sin token -> 401" || fail "sin token -> $S1"
[ "$S2" = "403" ] && ok "rol consumidor -> 403" || fail "rol -> $S2"
[ "$S3" = "404" ] && ok "recurso BFF inexistente -> 404" || fail "ruta inexistente -> $S3"
[ "$S4" = "404" ] && ok "recurso del servicio inexistente -> 404" || fail "recurso inexistente -> $S4"

echo "== PA-08b BFF compuesto y anti-BOLA =="
VIEW1=$(curl -s "$GW/vista/mi-organizacion" -H "Authorization: Bearer $REST" | jq -r '.organizacion.id // empty')
reg "rest2$ts@foodloop.co" "Restaurante Demo 2" restaurante
REST2=$(login "rest2$ts@foodloop.co" "$TEST_PASSWORD")
RID2=$(curl -s -XPOST $GW/restaurantes -H "$J" -H "Authorization: Bearer $REST2" -d '{"nombre":"Restaurante Demo 2","nit":"900123457","direccion":"Calle 27 # 13-19, Bogotá"}' | jq -r .id)
VIEW2=$(curl -s "$GW/vista/mi-organizacion" -H "Authorization: Bearer $REST2" | jq -r '.organizacion.id // empty')
[ "$VIEW1" = "$RID" ] && [ "$VIEW2" = "$RID2" ] && [ "$VIEW1" != "$VIEW2" ] && ok "cada token solo recibe su propia organización" || fail "vista compuesta devolvió organización incorrecta (1=$VIEW1, 2=$VIEW2)"

echo "== PA-09 Rate limiting =="
RL=$(for i in $(seq 1 30); do curl -s -o /dev/null -w "%{http_code}\n" -XPOST $GW/auth/login -H "$J" -d '{"correo":"x","clave":"y"}' & done; wait)
echo "$RL" | grep -q 429 && ok "429 al superar el límite" || fail "sin 429"

echo
echo "Escenarios manuales (ver README): PA-05 caída de inventario, PA-06 caída de notificaciones, PA-07 caída de RabbitMQ,"
echo "PA-10 escalado y Consul, PA-11 cambio de configuración en caliente, PA-12 trazabilidad con correlation-id, PA-13 vencimiento."
if [ "$failures" -ne 0 ]; then
  echo "Fallaron $failures verificaciones."
  exit 1
fi
echo "Todas las verificaciones automáticas pasaron."
