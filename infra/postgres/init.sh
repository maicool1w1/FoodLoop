#!/bin/sh
set -eu

psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set ON_ERROR_STOP=1 \
  --set usuarios_password="$USUARIOS_DB_PASSWORD" \
  --set restaurantes_password="$RESTAURANTES_DB_PASSWORD" \
  --set inventario_password="$INVENTARIO_DB_PASSWORD" \
  --set donaciones_password="$DONACIONES_DB_PASSWORD" \
  --set comercializacion_password="$COMERCIALIZACION_DB_PASSWORD" \
  --set reservas_password="$RESERVAS_DB_PASSWORD" \
  --set logistica_password="$LOGISTICA_DB_PASSWORD" \
  --set notificaciones_password="$NOTIFICACIONES_DB_PASSWORD" \
  --set reportes_password="$REPORTES_DB_PASSWORD" <<'SQL'
CREATE USER usuarios_user WITH PASSWORD :'usuarios_password';
CREATE DATABASE db_usuarios OWNER usuarios_user;
CREATE USER restaurantes_user WITH PASSWORD :'restaurantes_password';
CREATE DATABASE db_restaurantes OWNER restaurantes_user;
CREATE USER inventario_user WITH PASSWORD :'inventario_password';
CREATE DATABASE db_inventario OWNER inventario_user;
CREATE USER donaciones_user WITH PASSWORD :'donaciones_password';
CREATE DATABASE db_donaciones OWNER donaciones_user;
CREATE USER comercializacion_user WITH PASSWORD :'comercializacion_password';
CREATE DATABASE db_comercializacion OWNER comercializacion_user;
CREATE USER reservas_user WITH PASSWORD :'reservas_password';
CREATE DATABASE db_reservas OWNER reservas_user;
CREATE USER logistica_user WITH PASSWORD :'logistica_password';
CREATE DATABASE db_logistica OWNER logistica_user;
CREATE USER notificaciones_user WITH PASSWORD :'notificaciones_password';
CREATE DATABASE db_notificaciones OWNER notificaciones_user;
CREATE USER reportes_user WITH PASSWORD :'reportes_password';
CREATE DATABASE db_reportes OWNER reportes_user;
SQL
