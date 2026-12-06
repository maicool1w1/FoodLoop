# Imagen por servicio: cada microservicio se construye por separado con su propio código.
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY libs ./libs
COPY docker/healthcheck.js ./healthcheck.js
ARG SERVICE
COPY services ./services
COPY bff-web ./bff-web
ENV SERVICE_DIR=${SERVICE}
EXPOSE 4000-5009
HEALTHCHECK --interval=10s --timeout=4s --start-period=30s --retries=3 CMD ["node", "./healthcheck.js"]
CMD ["sh", "-c", "node -r ./libs/common/tracing.js ./${SERVICE_DIR}/index.js"]
