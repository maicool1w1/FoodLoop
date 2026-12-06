FROM postgres:16-alpine

COPY infra/postgres/init.sh /docker-entrypoint-initdb.d/10-init.sh
RUN chmod 0755 /docker-entrypoint-initdb.d/10-init.sh
