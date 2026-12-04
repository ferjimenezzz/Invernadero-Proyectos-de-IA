import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import {
  calcularVpdKpa,
  construirRecomendacion,
  detectarAnomalias,
  ejecutarAsesorIa,
  generarPronosticoSuelo,
  MODELO_ASESOR,
  regresionLineal,
} from '../src/asesor_ia.js';
import { cargarConfig } from '../src/config.js';
import { crearPool } from '../src/db.js';
import { construirTelemetriaEsp32 } from '../src/simulador_esp32.js';

const RAIZ = fileURLToPath(new URL('..', import.meta.url));
const SQL_SEED = readFileSync(resolve(RAIZ, 'sql', '01_carga_agronomica.sql'), 'utf8');

describe('módulo asesor IA (lógica pura)', () => {
  it('calcula VPD con ecuación de Tetens y regresión lineal exacta', () => {
    const vpd = calcularVpdKpa(24.0, 60.0);
    assert.ok(vpd >= 1.15 && vpd <= 1.25);

    const reg = regresionLineal([
      { tHoras: 0, y: 55 },
      { tHoras: 1, y: 50 },
      { tHoras: 2, y: 45 },
    ]);
    assert.ok(reg);
    assert.equal(Math.round(reg.pendiente), -5);
    assert.equal(reg.r2, 1);
  });

  it('detecta desbalance espacial de zonas, posible fuga de tanque y salto térmico', () => {
    const baseMs = Date.parse('2026-12-04T10:00:00Z');
    const filas = [0, 1, 2, 3, 4, 5].map((i) => ({
      tomado_en: new Date(baseMs + i * 10 * 60_000).toISOString(),
      temp_aire_c: i === 5 ? 31.5 : 22.0 + (i % 2) * 0.2,
      humedad_aire_pct: 60,
      temp_suelo_c: 21,
      nivel_tanque_pct: 80 - i * 3, // cae 15% sin riego
      humedad_suelo_1_pct: i === 5 ? 68 : 55,
      humedad_suelo_2_pct: 52,
      humedad_suelo_3_pct: i === 5 ? 36 : 50, // brecha 32% en la última
      hubo_falla_hw: false,
    }));

    const sinRiego = detectarAnomalias({ filas, huboRiegoReciente: false });
    const codigos = sinRiego.map((a) => a.detalle.codigo);
    assert.ok(codigos.includes('DESBALANCE_ZONAS_SUELO'));
    assert.ok(codigos.includes('POSIBLE_FUGA_TANQUE'));
    assert.ok(codigos.includes('SALTO_ATIPICO_TEMPERATURA'));

    // Si sí hubo riego confirmado, la caída de tanque es normal y NO marca fuga
    const conRiego = detectarAnomalias({ filas, huboRiegoReciente: true });
    assert.ok(!conRiego.some((a) => a.detalle.codigo === 'POSIBLE_FUGA_TANQUE'));
  });

  it('pronostica secado de sustrato y redacta recomendación compatible con GET /actuadores', () => {
    const baseMs = Date.parse('2026-12-04T10:00:00Z');
    // Secado lineal de 50% a 45% en 1 hora (-5%/h) -> faltan 2.0h para llegar a 35%
    const filas = [0, 15, 30, 45, 60].map((min) => {
      const val = 50 - (min / 60) * 5;
      return {
        tomado_en: new Date(baseMs + min * 60_000).toISOString(),
        temp_aire_c: 23.0,
        humedad_aire_pct: 58.0,
        temp_suelo_c: 21.0,
        nivel_tanque_pct: 75,
        humedad_suelo_1_pct: val,
        humedad_suelo_2_pct: val,
        humedad_suelo_3_pct: val,
        hubo_falla_hw: false,
      };
    });

    const ahora = new Date(baseMs + 60 * 60_000);
    const pron = generarPronosticoSuelo({ filas, ahora });
    assert.ok(pron);
    assert.equal(pron.valor, 40);
    assert.equal(pron.horasHastaRiego, 2);

    const rec = construirRecomendacion({ filas, pronostico: pron, anomalias: [] });
    assert.ok(rec);
    assert.equal(typeof rec.detalle.texto, 'string');
    assert.match(rec.detalle.texto, /~2 h/);
  });
});

describe('integración BD local: ejecutarAsesorIa sobre inv.v_dataset_ia -> inv.prediccion_ia', () => {
  let pool;
  let cfg;

  before(async () => {
    cfg = cargarConfig();
    pool = crearPool(cfg.databaseUrl);
    await pool.query(SQL_SEED);
    await pool.query(`
      TRUNCATE inv.prediccion_ia, inv.comando_actuador, inv.alerta, inv.medicion, inv.paquete RESTART IDENTITY CASCADE;
      UPDATE inv.actuador SET encendido = false, modo = 'AUTOMATICO', valor = NULL;
    `);
  });

  after(async () => {
    if (pool) {
      await pool.query(`
        TRUNCATE inv.prediccion_ia, inv.comando_actuador, inv.alerta, inv.medicion, inv.paquete RESTART IDENTITY CASCADE;
      `).catch(() => {});
      await pool.end().catch(() => {});
    }
  });

  it('inserta ANOMALIA, PRONOSTICO y RECOMENDACION sin crear comandos ni mover actuadores', async () => {
    const ahora = new Date('2026-12-04T14:00:00Z');
    const inicioMs = ahora.getTime() - 30 * 60_000;

    // Ingestar 6 paquetes válidos espaciados cada 6 min: secado gradual + caída de tanque + desbalance final
    for (let i = 0; i < 6; i++) {
      const ts = new Date(inicioMs + i * 6 * 60_000).toISOString();
      const baseSuelo = 52 - i * 2; // 52 -> 42% en 30 min (-20%/h)
      const suelos = i === 5 ? [68, 42, 38] : [baseSuelo, baseSuelo, baseSuelo];
      const pkt = construirTelemetriaEsp32({
        nodoId: cfg.nodoCodigo,
        tempAire: 23.5,
        humAire: 60.0,
        luxes: 9500,
        tempSuelo: 21.5,
        nivelTanque: 80 - i * 3, // 80% -> 65% (-15% sin riego)
        suelo: suelos,
        bombaEncendida: false,
        motivoBomba: 'EN_ESPERA',
      });
      await pool.query('SELECT inv.fn_ingestar_paquete($1::jsonb, $2, $3)', [
        JSON.stringify(pkt),
        cfg.mqtt.topics.telemetria,
        ts,
      ]);
    }

    const res = await ejecutarAsesorIa(pool, cfg, { ventanaMinutos: 120, ahora, log: () => {} });
    assert.ok(res.insertadas >= 3);

    const { rows: preds } = await pool.query(
      'SELECT tipo, modelo, valor, confianza, detalle FROM inv.prediccion_ia ORDER BY id',
    );
    const tipos = preds.map((p) => p.tipo);
    assert.ok(tipos.includes('ANOMALIA'));
    assert.ok(tipos.includes('PRONOSTICO'));
    assert.ok(tipos.includes('RECOMENDACION'));
    assert.ok(preds.every((p) => p.modelo === MODELO_ASESOR));

    const recomendacion = preds.find((p) => p.tipo === 'RECOMENDACION');
    assert.ok(recomendacion.detalle?.texto?.length > 15);

    // Candado obligatorio: 0 comandos emitidos y actuador intacto
    const { rows: [verif] } = await pool.query(`
      SELECT
        (SELECT count(*)::int FROM inv.comando_actuador) AS total_comandos,
        (SELECT encendido FROM inv.actuador WHERE codigo = 'bomba_riego') AS bomba_encendida
    `);
    assert.equal(verif.total_comandos, 0);
    assert.equal(verif.bomba_encendida, false);
  });
});
