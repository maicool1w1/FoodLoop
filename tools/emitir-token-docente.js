#!/usr/bin/env node
// Emite un JWT para que el docente consulte la API desplegada (por ejemplo GET /api/v1/usuarios, que exige rol admin).
// Firma con la clave privada de producción, que nunca se guarda en el repositorio:
//
//   JWT_PRIVATE_KEY_BASE64=<PEM en Base64> node tools/emitir-token-docente.js [--dias 30] [--nombre "Docente"] [--rol admin]
//   node tools/emitir-token-docente.js --clave ruta/a/jwt_private.pem
//
// Si además defines JWT_PUBLIC_KEY_BASE64 (el mismo valor configurado en Render), el script comprueba que el token
// valide con esa clave pública, así detecta un par de claves que no coincide antes de entregarlo.
// Solo el token sale por la salida estándar; los avisos van a la salida de error.
const crypto = require('node:crypto');
const fs = require('node:fs');
const jwt = require('jsonwebtoken');

const ISSUER = 'foodloop-usuarios'; // el mismo emisor que usa services/usuarios
const ROLES = ['admin', 'restaurante', 'fundacion', 'consumidor'];
const AYUDA = `Uso: node tools/emitir-token-docente.js [--dias N] [--nombre TEXTO] [--rol ${ROLES.join('|')}] [--clave ARCHIVO.pem]
  --dias    vigencia en días, de 1 a 365 (predeterminado 30)
  --nombre  nombre que viaja en el token (predeterminado "Docente")
  --rol     rol del token (predeterminado admin)
  --clave   archivo PEM de la clave privada; sin esta opción se usa JWT_PRIVATE_KEY_BASE64`;

function leerOpciones(argv) {
  const o = { dias: 30, nombre: 'Docente', rol: 'admin', clave: null };
  for (let i = 0; i < argv.length; i++) {
    const op = argv[i];
    if (op === '-h' || op === '--help' || op === '--ayuda') { console.log(AYUDA); process.exit(0); }
    if (!['--dias', '--nombre', '--rol', '--clave'].includes(op)) throw new Error(`Opción desconocida: ${op}\n${AYUDA}`);
    const valor = argv[++i];
    if (valor === undefined || valor.startsWith('--')) throw new Error(`Falta el valor de ${op}`);
    o[op.slice(2)] = valor;
  }
  o.dias = Number(o.dias);
  if (!Number.isInteger(o.dias) || o.dias < 1 || o.dias > 365) throw new Error('--dias debe ser un entero entre 1 y 365');
  if (!ROLES.includes(o.rol)) throw new Error(`--rol debe ser uno de: ${ROLES.join(', ')}`);
  if (!o.nombre.trim()) throw new Error('--nombre no puede estar vacío');
  return o;
}

function decodificarBase64(nombreVariable) {
  const valor = process.env[nombreVariable];
  return valor ? Buffer.from(valor.replace(/\s/g, ''), 'base64') : null;
}

function cargarClavePrivada(ruta) {
  const pem = ruta ? fs.readFileSync(ruta) : decodificarBase64('JWT_PRIVATE_KEY_BASE64');
  if (!pem) throw new Error('Define JWT_PRIVATE_KEY_BASE64 o usa --clave con el archivo PEM de la clave privada');
  try { return crypto.createPrivateKey(pem); } catch { throw new Error('La clave privada no es un PEM RSA válido'); }
}

function main() {
  const o = leerOpciones(process.argv.slice(2));
  const clave = cargarClavePrivada(o.clave);
  // sub es un UUID nuevo: los servicios lo tratan como id de usuario y la columna es de tipo UUID.
  const token = jwt.sign({ rol: o.rol, nombre: o.nombre.trim() }, clave,
    { algorithm: 'RS256', subject: crypto.randomUUID(), expiresIn: `${o.dias}d`, issuer: ISSUER });

  const publica = decodificarBase64('JWT_PUBLIC_KEY_BASE64');
  if (publica) {
    try { jwt.verify(token, publica, { algorithms: ['RS256'], issuer: ISSUER }); }
    catch { throw new Error('El token no valida con JWT_PUBLIC_KEY_BASE64: la clave privada y la pública no son del mismo par'); }
    console.error('Comprobado con JWT_PUBLIC_KEY_BASE64.');
  } else {
    console.error('Aviso: sin JWT_PUBLIC_KEY_BASE64 no se comprobó el token contra la clave pública de Render.');
  }
  const vence = new Date(jwt.decode(token).exp * 1000).toISOString();
  console.error(`Token con rol ${o.rol} para "${o.nombre.trim()}", vence ${vence}. Úsalo en la cabecera: Authorization: Bearer <token>`);
  console.log(token);
}

try { main(); } catch (e) { console.error(`Error: ${e.message}`); process.exit(1); }
