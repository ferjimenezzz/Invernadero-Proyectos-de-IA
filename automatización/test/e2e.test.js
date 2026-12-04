import assert from 'node:assert/strict';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, it } from 'node:test';
import { Aedes } from 'aedes';
import { cargarConfig } from '../src/config.js';
import { crearPool } from '../src/db.js';
import { crearMotor } from '../src/motor.js';
import { crearPuente } from '../src/puente.js';
import { crearGemeloEsp32 } from '../src/simulador_esp32.js';

const RAIZ = fileURLToPath(new URL('..', import.meta.url));
const SQL_SEED = readFileSync(resolve(RAIZ, 'sql', '01_carga_agronomica.sql'), 'utf8');

async function esperarHasta(fn, { timeoutMs = 6000, intervaloMs = 50 } = {}) {
  const limite = Date.now() + timeoutMs;
  while (Date.now() < limite) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervaloMs));
  }
  throw new Error(`Timeout (${timeoutMs} ms) esperando condición E2E`);
}

describe('E2E local: broker Aedes + puente + motor + gemelo ESP32 + PostgreSQL 18', () => {
  let broker;
  let servidorMqtt;
  let pool;
  let config;

  before(async () => {
    const baseCfg = cargarConfig();
    pool = crearPool(baseCfg.databaseUrl);
    await pool.query(SQL_SEED);

    broker = await Aedes.createBroker();
    servidorMqtt = net.createServer(broker.handle);
    await new Promise((res) => servidorMqtt.listen(0, '127.0.0.1', res));
    const { port } = servidorMqtt.address();

    config = {
      ...baseCfg,
      evalIntervalMs: 250,
      cmdTimeoutMs: 5000,
      mqtt: {
        ...baseCfg.mqtt,
        url: `mqtt://127.0.0.1:${port}`,
      },
    };
  });

  beforeEach(async () => {
    await pool.query(`
      TRUNCATE inv.comando_actuador, inv.alerta, inv.medicion, inv.paquete RESTART IDENTITY CASCADE;
      UPDATE inv.actuador SET encendido = false, modo = 'AUTOMATICO', valor = NULL, actualizado_en = now();
      UPDATE inv.nodo SET ultima_conexion = NULL;
    `);
    await pool.query(SQL_SEED);
  });

  after(async () => {
    if (pool) {
      await pool.query(SQL_SEED).catch(() => {});
      await pool.end().catch(() => {});
    }
    if (servidorMqtt) await new Promise((r) => servidorMqtt.close(r));
    if (broker) await new Promise((r) => broker.close(r));
  });

  it('P4 completo: suelo seco -> regla ENCENDER (PENDIENTE -> ENVIADO -> CONFIRMADO) -> autoapagado FINALIZADO', async () => {
    // Usar duracion_s=1 solo en esta prueba rápida para validar el temporizador real
    await pool.query("UPDATE inv.regla_automatizacion SET duracion_s = 1 WHERE estado_disparador = 'RIEGO_NECESARIO'");

    const puente = await crearPuente(config, { log: () => {} });
    const motor = await crearMotor(config, { log: () => {} });
    const esp32 = await crearGemeloEsp32(config, { escenario: 'seco', autoPublicar: false, log: () => {} });

    try {
      await esp32.publicarTelemetria();

      const cmdConfirmado = await esperarHasta(async () => {
        const { rows } = await pool.query(
          "SELECT id, accion, duracion_s, origen, estado, enviado_en, confirmado_en FROM inv.comando_actuador WHERE accion = 'ENCENDER'",
        );
        return rows.find((r) => r.estado === 'CONFIRMADO') ?? null;
      });

      assert.equal(cmdConfirmado.origen, 'REGLA');
      assert.equal(cmdConfirmado.duracion_s, 1);
      assert.ok(cmdConfirmado.enviado_en);
      assert.ok(cmdConfirmado.confirmado_en);
      assert.equal(esp32.bombaEncendida, true);

      // Esperar apagado autónomo en ESP32 y sincronización en BD
      const actuadorFinal = await esperarHasta(async () => {
        const { rows: [a] } = await pool.query("SELECT encendido FROM inv.actuador WHERE codigo = 'bomba_riego'");
        return !esp32.bombaEncendida && a && a.encendido === false ? a : null;
      });
      assert.equal(actuadorFinal.encendido, false);
    } finally {
      await esp32.cerrar();
      await motor.cerrar();
      await puente.cerrar();
    }
  });

  it('P1 + candado físico: tanque cae a <= 15% con bomba encendida -> corta inmediato y rechaza ENCENDER', async () => {
    const puente = await crearPuente(config, { log: () => {} });
    const motor = await crearMotor(config, { log: () => {} });
    const esp32 = await crearGemeloEsp32(config, { escenario: 'seco', autoPublicar: false, log: () => {} });

    try {
      // Arranca riego normal en sustrato seco
      await esp32.publicarTelemetria();
      await esperarHasta(() => esp32.bombaEncendida);

      // Baja tanque a 10% -> candado físico en ESP32 + regla P1
      esp32.setEstado({ nivelTanque: 10 });
      await esp32.publicarTelemetria();

      await esperarHasta(async () => {
        const { rows } = await pool.query(
          "SELECT id FROM inv.alerta WHERE estado = 'ALERTA_BOMBA_EN_SECO' AND resuelta_en IS NULL",
        );
        const { rows: [a] } = await pool.query("SELECT encendido FROM inv.actuador WHERE codigo = 'bomba_riego'");
        return rows.length > 0 && !esp32.bombaEncendida && a.encendido === false;
      });
    } finally {
      await esp32.cerrar();
      await motor.cerrar();
      await puente.cerrar();
    }
  });

  it('P1 rechazo en gemelo ESP32: comando IA ENCENDER con tanque <= 15% termina en FALLIDO', async () => {
    const puente = await crearPuente(config, { log: () => {} });
    const esp32 = await crearGemeloEsp32(config, { escenario: 'tanque_vacio', autoPublicar: false, log: () => {} });

    try {
      await esp32.publicarTelemetria();
      const { rows: [cmd] } = await pool.query(`
        INSERT INTO inv.comando_actuador (actuador_id, accion, duracion_s, origen, motivo)
        SELECT id, 'ENCENDER', 5, 'IA', 'Prueba candado local'
          FROM inv.actuador WHERE codigo = 'bomba_riego'
        RETURNING id
      `);

      const fallido = await esperarHasta(async () => {
        const { rows: [r] } = await pool.query('SELECT estado, motivo FROM inv.comando_actuador WHERE id = $1', [cmd.id]);
        return r?.estado === 'FALLIDO' ? r : null;
      });

      assert.equal(fallido.estado, 'FALLIDO');
      assert.match(fallido.motivo, /ALERTA_TANQUE_VACIO/);
      assert.equal(esp32.bombaEncendida, false);
    } finally {
      await esp32.cerrar();
      await puente.cerrar();
    }
  });

  it('P3 clima: humedad > 85% abre ALERTA_HUMEDAD_ALTA_HONGOS e inhibe riego en suelo seco', async () => {
    const puente = await crearPuente(config, { log: () => {} });
    const motor = await crearMotor(config, { log: () => {} });
    const esp32 = await crearGemeloEsp32(config, { escenario: 'hongos', autoPublicar: false, log: () => {} });

    try {
      await esp32.publicarTelemetria();

      const alerta = await esperarHasta(async () => {
        const { rows: [r] } = await pool.query(
          "SELECT estado, categoria FROM inv.alerta WHERE estado = 'ALERTA_HUMEDAD_ALTA_HONGOS' AND resuelta_en IS NULL",
        );
        return r ?? null;
      });
      assert.equal(alerta.categoria, 'CRITICO');

      await new Promise((r) => setTimeout(r, 350));
      const { rows: encendidos } = await pool.query("SELECT id FROM inv.comando_actuador WHERE accion = 'ENCENDER'");
      assert.equal(encendidos.length, 0);
      assert.equal(esp32.bombaEncendida, false);
    } finally {
      await esp32.cerrar();
      await motor.cerrar();
      await puente.cerrar();
    }
  });

  it('P2 inundación: suelo > 75% fuerza APAGAR (PENDIENTE -> ENVIADO -> CONFIRMADO) e histéresis < 70%', async () => {
    const puente = await crearPuente(config, { log: () => {} });
    const motor = await crearMotor(config, { log: () => {} });
    const esp32 = await crearGemeloEsp32(config, { escenario: 'seco', autoPublicar: false, log: () => {} });

    try {
      await esp32.publicarTelemetria();
      await esperarHasta(() => esp32.bombaEncendida);

      // Sube un sensor a 80% (>75%)
      esp32.setEstado({ suelo: [80, 28, 30] });
      await esp32.publicarTelemetria();

      const apagado = await esperarHasta(async () => {
        const { rows } = await pool.query(
          "SELECT estado, motivo FROM inv.comando_actuador WHERE accion = 'APAGAR' ORDER BY id DESC LIMIT 1",
        );
        return rows[0]?.estado === 'CONFIRMADO' ? rows[0] : null;
      });
      assert.equal(apagado.estado, 'CONFIRMADO');
      assert.equal(esp32.bombaEncendida, false);
      assert.equal(motor.estadoInundacion, true);

      // Baja a 72% (>= 70%): sigue bloqueado por histéresis
      esp32.setEstado({ suelo: [72, 28, 30] });
      await esp32.publicarTelemetria();
      await new Promise((r) => setTimeout(r, 350));
      assert.equal(motor.estadoInundacion, true);
      assert.equal(esp32.bombaEncendida, false);
    } finally {
      await esp32.cerrar();
      await motor.cerrar();
      await puente.cerrar();
    }
  });
});
