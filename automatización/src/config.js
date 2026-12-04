// Carga variables de entorno y construye la configuración del módulo de automatización.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = fileURLToPath(new URL('..', import.meta.url));
const BACKEND_ENV = resolve(RAIZ, '..', 'backend', '.env');
const LOCAL_ENV = resolve(RAIZ, '.env');

function cargarArchivoEnv(ruta) {
  if (!existsSync(ruta)) return;
  try {
    process.loadEnvFile(ruta);
  } catch {
    // Si falla el parseo nativo, se ignorará y validará al leer las variables.
  }
}

/**
 * Lee una clave puntual de un archivo .env sin sobrescribir process.env.
 */
function leerClaveDeEnv(ruta, clave) {
  if (!existsSync(ruta)) return undefined;
  const contenido = readFileSync(ruta, 'utf8');
  for (const lineaBruta of contenido.split(/\r?\n/)) {
    const linea = lineaBruta.trim();
    if (!linea || linea.startsWith('#')) continue;
    const eq = linea.indexOf('=');
    if (eq === -1) continue;
    if (linea.slice(0, eq).trim() !== clave) continue;
    let valor = linea.slice(eq + 1).trim();
    if ((valor.startsWith('"') && valor.endsWith('"')) || (valor.startsWith("'") && valor.endsWith("'"))) {
      valor = valor.slice(1, -1);
    }
    return valor || undefined;
  }
  return undefined;
}

/**
 * Resuelve la URL de PostgreSQL local: prioriza DATABASE_URL y, si falta,
 * reutiliza LOCAL_DB_URL de backend/.env apuntando a dbName (por omisión invernadero_test).
 */
export function resolverDatabaseUrl({
  env = process.env,
  backendEnvPath = BACKEND_ENV,
} = {}) {
  if (env.DATABASE_URL) return env.DATABASE_URL;
  const localBackendUrl = env.LOCAL_DB_URL || leerClaveDeEnv(backendEnvPath, 'LOCAL_DB_URL');
  if (!localBackendUrl) {
    throw new Error('Falta DATABASE_URL en automatización/.env (o LOCAL_DB_URL en backend/.env).');
  }
  const dbName = env.DB_NAME || 'invernadero_test';
  const url = new URL(localBackendUrl);
  url.pathname = `/${encodeURIComponent(dbName)}`;
  return url.toString();
}

/**
 * Oculta la contraseña en una URL antes de imprimirla en logs.
 */
export function redactarUrl(urlStr) {
  const u = new URL(urlStr);
  if (u.password) u.password = '***';
  return u.toString();
}

function enteroPositivo(valor, defecto) {
  const n = Number(valor);
  return Number.isInteger(n) && n > 0 ? n : defecto;
}

export function cargarConfig({ env = process.env, skipDotEnv = false } = {}) {
  if (!skipDotEnv) cargarArchivoEnv(LOCAL_ENV);

  return {
    databaseUrl: resolverDatabaseUrl({ env }),
    nodoCodigo: env.NODO_CODIGO || 'invernadero_albahaca_01',
    evalIntervalMs: enteroPositivo(env.EVAL_INTERVAL_MS, 3000),
    cmdTimeoutMs: enteroPositivo(env.CMD_TIMEOUT_MS, 15000),
    iaIntervalMs: env.IA_INTERVAL_MS === '0' ? 0 : enteroPositivo(env.IA_INTERVAL_MS, 300000),
    mqtt: {
      url: env.MQTT_URL || 'mqtt://localhost:1883',
      username: env.MQTT_USERNAME || undefined,
      password: env.MQTT_PASSWORD || undefined,
      topics: {
        telemetria: env.MQTT_TOPIC_TELEMETRIA || 'invernadero/albahaca/invernadero_albahaca_01/telemetria',
        estado: env.MQTT_TOPIC_ESTADO || 'invernadero/albahaca/invernadero_albahaca_01/estado',
        comandos: env.MQTT_TOPIC_COMANDOS || 'invernadero/albahaca/invernadero_albahaca_01/comandos',
        confirmacion: env.MQTT_TOPIC_CONFIRMACION || 'invernadero/albahaca/invernadero_albahaca_01/confirmacion',
      },
    },
  };
}
