# Imagen por servicio: cada microservicio se construye por separado con su propio código.
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY libs ./libs
ARG SERVICE
COPY ${SERVICE} ./${SERVICE}
ENV SERVICE_DIR=${SERVICE}
EXPOSE 4000-5009
CMD ["sh", "-c", "node -r ./libs/common/tracing.js ./${SERVICE_DIR}/index.js"]
