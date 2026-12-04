import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluarClima, evaluarReglas } from '../src/evaluador.js';

const AHORA = new Date('2026-12-04T12:00:00Z');

const REGLAS = [
  { id: 1, estado_disparador: 'ALERTA_BOMBA_EN_SECO', accion: 'APAGAR', duracion_s: null, espera_s: 0, prioridad: 1, activa: true },
  { id: 8, estado_disparador: 'FALLA_SENSOR', accion: 'APAGAR', duracion_s: null, espera_s: 0, prioridad: 1, activa: true },
  { id: 9, estado_disparador: 'ERROR_ULTRASONICO', accion: 'APAGAR', duracion_s: null, espera_s: 0, prioridad: 1, activa: true },
  { id: 2, estado_disparador: 'PELIGRO_INUNDACION', accion: 'APAGAR', duracion_s: null, espera_s: 0, prioridad: 2, activa: true },
  { id: 10, estado_disparador: 'ALERTA_FRIO_CRITICO', accion: 'APAGAR', duracion_s: null, espera_s: 0, prioridad: 3, activa: true },
  { id: 11, estado_disparador: 'ALERTA_HUMEDAD_ALTA_HONGOS', accion: 'APAGAR', duracion_s: null, espera_s: 0, prioridad: 3, activa: true },
  { id: 3, estado_disparador: 'RIEGO_NECESARIO', accion: 'ENCENDER', duracion_s: 10, espera_s: 300, prioridad: 4, activa: true },
];

function lecturas({
  tempAire = 22.0,
  humAire = 60.0,
  tempSuelo = 21.0,
  tanque = 70,
  tanqueEstado = 'NIVEL_SEGURO',
  tanqueValido = true,
  suelos = [50, 52, 48],
  sueloValido = true,
  edadMs = 1000,
} = {}) {
  const tomado_en = new Date(AHORA.getTime() - edadMs).toISOString();
  return [
    { sensor_id: 1, variable: 'temperatura_aire', valor: tempAire, valido: true, estado: 'OPTIMO', tomado_en },
    { sensor_id: 1, variable: 'humedad_aire', valor: humAire, valido: true, estado: 'OPTIMO', tomado_en },
    { sensor_id: 3, variable: 'temperatura_suelo', valor: tempSuelo, valido: true, estado: 'TEMPERATURA_OPTIMA', tomado_en },
    { sensor_id: 4, variable: 'nivel_tanque', valor: tanque, valido: tanqueValido, estado: tanqueEstado, tomado_en },
    ...suelos.map((v, idx) => ({
      sensor_id: 5 + idx,
      variable: 'humedad_suelo',
      valor: v,
      valido: sueloValido,
      estado: !sueloValido ? 'ALERTA_DESCONECTADO' : v < 35 ? 'RIEGO_NECESARIO' : v > 75 ? 'PELIGRO_INUNDACION' : 'OPTIMO',
      tomado_en,
    })),
  ];
}

describe('evaluador de clima y reglas agronómicas', () => {
  it('P1: tanque <= 15% fuerza APAGAR incluso en MANUAL y cancela ENCENDER', () => {
    const d = evaluarReglas({
      lecturas: lecturas({ tanque: 15, tanqueEstado: 'ALERTA_BOMBA_EN_SECO', suelos: [20, 20, 20] }),
      actuador: { id: 1, modo: 'MANUAL', encendido: true },
      reglas: REGLAS,
      ahora: AHORA,
      hayEncenderActivo: true,
    });
    assert.equal(d.prioridad, 1);
    assert.equal(d.estadoDisparador, 'ALERTA_BOMBA_EN_SECO');
    assert.equal(d.accion, 'APAGAR');
    assert.equal(d.cancelarEncendidos, true);
    assert.equal(d.forzarEnManual, true);
  });

  it('P1: falla ultrasónico bloquea y fuerza APAGAR', () => {
    const d = evaluarReglas({
      lecturas: lecturas({ tanque: 0, tanqueEstado: 'ERROR_ULTRASONICO', tanqueValido: false, suelos: [20, 25, 25] }),
      actuador: { id: 1, modo: 'AUTOMATICO', encendido: true },
      reglas: REGLAS,
      ahora: AHORA,
    });
    assert.equal(d.prioridad, 1);
    assert.equal(d.estadoDisparador, 'ERROR_ULTRASONICO');
    assert.equal(d.accion, 'APAGAR');
  });

  it('P1: falla total de sensores de suelo dispara FALLA_SENSOR', () => {
    const d = evaluarReglas({
      lecturas: lecturas({ suelos: [0, 0, 0], sueloValido: false }),
      actuador: { id: 1, modo: 'AUTOMATICO', encendido: true },
      reglas: REGLAS,
      ahora: AHORA,
    });
    assert.equal(d.prioridad, 1);
    assert.equal(d.estadoDisparador, 'FALLA_SENSOR');
    assert.equal(d.accion, 'APAGAR');
  });

  it('P2: inundación >75% apaga y mantiene histéresis bloqueada hasta bajar de 70%', () => {
    const d1 = evaluarReglas({
      lecturas: lecturas({ suelos: [76, 30, 30] }), // un sensor inundado aunque otro esté seco
      actuador: { id: 1, modo: 'AUTOMATICO', encendido: true },
      reglas: REGLAS,
      ahora: AHORA,
    });
    assert.equal(d1.prioridad, 2);
    assert.equal(d1.estadoDisparador, 'PELIGRO_INUNDACION');
    assert.equal(d1.accion, 'APAGAR');
    assert.equal(d1.bloqueadoPorInundacion, true);

    // Baja a 72% (>= 70%): sigue bloqueado aunque otro sensor esté en 30%
    const d2 = evaluarReglas({
      lecturas: lecturas({ suelos: [72, 30, 30] }),
      actuador: { id: 1, modo: 'AUTOMATICO', encendido: false },
      reglas: REGLAS,
      ahora: AHORA,
      bloqueadoPorInundacion: d1.bloqueadoPorInundacion,
    });
    assert.equal(d2.prioridad, 2);
    assert.equal(d2.accion, 'NINGUNA');
    assert.equal(d2.bloqueadoPorInundacion, true);

    // Baja a 69% (< 70%): se libera histéresis y P4 puede regar por sensor en 30%
    const d3 = evaluarReglas({
      lecturas: lecturas({ suelos: [69, 30, 50] }),
      actuador: { id: 1, modo: 'AUTOMATICO', encendido: false },
      reglas: REGLAS,
      ahora: AHORA,
      bloqueadoPorInundacion: d2.bloqueadoPorInundacion,
    });
    assert.equal(d3.bloqueadoPorInundacion, false);
    assert.equal(d3.prioridad, 4);
    assert.equal(d3.accion, 'ENCENDER');
  });

  it('P3: humedad relativa > 85% inhibe riego y abre alerta ALERTA_HUMEDAD_ALTA_HONGOS', () => {
    const d = evaluarReglas({
      lecturas: lecturas({ humAire: 86.5, suelos: [25, 28, 30] }),
      actuador: { id: 1, modo: 'AUTOMATICO', encendido: false },
      reglas: REGLAS,
      ahora: AHORA,
    });
    assert.equal(d.prioridad, 3);
    assert.equal(d.estadoDisparador, 'ALERTA_HUMEDAD_ALTA_HONGOS');
    assert.equal(d.accion, 'NINGUNA');
    assert.equal(d.cancelarEncendidos, true);
    assert.ok(d.alertasClima.activas.some((a) => a.estado === 'ALERTA_HUMEDAD_ALTA_HONGOS'));
  });

  it('P3: frío extremo (<10°C aire o <15°C raíz) bloquea riego automático', () => {
    const d = evaluarReglas({
      lecturas: lecturas({ tempAire: 9.5, suelos: [20, 20, 20] }),
      actuador: { id: 1, modo: 'AUTOMATICO', encendido: true },
      reglas: REGLAS,
      ahora: AHORA,
    });
    assert.equal(d.prioridad, 3);
    assert.equal(d.estadoDisparador, 'ALERTA_FRIO_CRITICO');
    assert.equal(d.accion, 'APAGAR');
  });

  it('clima: calor >30°C y ambiente seco <50% generan alertas sin bloquear riego', () => {
    const clima = evaluarClima({
      lecturas: lecturas({ tempAire: 32.0, humAire: 44.0 }),
      ahoraMs: AHORA.getTime(),
    });
    const codigos = clima.activas.map((a) => a.estado).sort();
    assert.deepEqual(codigos, ['ALERTA_AMBIENTE_SECO', 'ALERTA_CALOR_EXTREMO']);

    const d = evaluarReglas({
      lecturas: lecturas({ tempAire: 32.0, humAire: 44.0, suelos: [25, 45, 50] }),
      actuador: { id: 1, modo: 'AUTOMATICO', encendido: false },
      reglas: REGLAS,
      ahora: AHORA,
    });
    assert.equal(d.prioridad, 4);
    assert.equal(d.accion, 'ENCENDER');
    assert.equal(d.duracion_s, 10);
  });

  it('P4: respeta cooldown (espera_s = 300s) y modo MANUAL', () => {
    const hace120s = new Date(AHORA.getTime() - 120_000);
    const dCooldown = evaluarReglas({
      lecturas: lecturas({ suelos: [25, 40, 40] }),
      actuador: { id: 1, modo: 'AUTOMATICO', encendido: false },
      reglas: REGLAS,
      ahora: AHORA,
      ultimoEncendidoEn: hace120s,
    });
    assert.equal(dCooldown.accion, 'NINGUNA');
    assert.match(dCooldown.motivo, /cooldown/);

    const dManual = evaluarReglas({
      lecturas: lecturas({ suelos: [25, 40, 40] }),
      actuador: { id: 1, modo: 'MANUAL', encendido: false },
      reglas: REGLAS,
      ahora: AHORA,
    });
    assert.equal(dManual.accion, 'NINGUNA');
    assert.match(dManual.motivo, /MANUAL/);
  });
});
