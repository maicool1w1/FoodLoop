const http = require('node:http');

const servicePorts = {
  'bff-web': 4000,
  usuarios: 5001,
  restaurantes: 5002,
  inventario: 5003,
  donaciones: 5004,
  comercializacion: 5005,
  reservas: 5006,
  logistica: 5007,
  notificaciones: 5008,
  reportes: 5009,
};
const port = Number(process.env.PORT || servicePorts[process.env.SERVICE_NAME]);

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(JSON.stringify({ level: 'error', msg: 'Health check has no valid service port' }));
  process.exit(1);
}

const request = http.get(`http://127.0.0.1:${port}/health/ready`, (response) => {
  response.resume();
  response.on('end', () => {
    if (response.statusCode !== 200) process.exitCode = 1;
  });
});
request.setTimeout(3000, () => request.destroy(new Error('Health check timed out')));
request.on('error', (error) => {
  console.error(JSON.stringify({ level: 'error', msg: 'Health check request failed', error: error.message }));
  process.exitCode = 1;
});
