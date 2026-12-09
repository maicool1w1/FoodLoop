FROM postgres:16-alpine

COPY infra/postgres/init.sh /docker-entrypoint-initdb.d/10-init.sh
# Quita CR por si el archivo llegó con finales de línea de Windows: con CRLF el script no se ejecuta,
# Postgres no vuelve a intentarlo en los siguientes arranques y las 9 bases nunca se crean.
RUN sed -i 's/\r$//' /docker-entrypoint-initdb.d/10-init.sh && chmod 0755 /docker-entrypoint-initdb.d/10-init.sh
