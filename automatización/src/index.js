// Punto de entrada unificado (npm start): arranca puente MQTT-PostgreSQL, motor de reglas y asesor IA periódico.
import { ejecutarAsesorIa } from './asesor_ia.js';
import { cargarConfig } from './config.js';
import { crearPool } from './db.js';
import { crearMotor } from './motor.js';
import { crearPuente } from './puente.js';

const cfg = cargarConfig();
const puente = await crearPuente(cfg);
const motor = await crearMotor(cfg);
const poolIa = cfg.iaIntervalMs > 0 ? crearPool(cfg.databaseUrl) : null;
const timerIa = poolIa
  ? setInterval(() => {
      void ejecutarAsesorIa(poolIa, cfg).catch((e) => console.error(`[ia-asesor] ERROR: ${e.message}`));
    }, cfg.iaIntervalMs)
  : null;

let cerrando = false;
async function apagar() {
  if (cerrando) return;
  cerrando = true;
  if (timerIa) clearInterval(timerIa);
  if (poolIa) await poolIa.end().catch(() => {});
  await motor.cerrar();
  await puente.cerrar();
  process.exit(0);
}

process.on('SIGINT', () => void apagar());
process.on('SIGTERM', () => void apagar());
