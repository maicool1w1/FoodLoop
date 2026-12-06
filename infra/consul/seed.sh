#!/bin/sh
# Configuración centralizada inicial en Consul KV (se puede cambiar en caliente desde http://localhost:8500).
until curl -s http://consul:8500/v1/status/leader | grep -q ':'; do sleep 1; done
put() { curl -s -X PUT --data "$2" "http://consul:8500/v1/kv/foodloop/$1" >/dev/null && echo "KV foodloop/$1 = $2"; }
put common/timeout_ms 2000
put reservas/max_activas 3
put donaciones/max_activas 5
put reportes/factor_co2_kg 2.5
put reportes/factor_co2_fuente "Factor de referencia de desperdicio de alimentos; documentar la fuente usada"
echo "Consul KV listo"
