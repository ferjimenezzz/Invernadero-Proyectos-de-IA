// Evaluador puro de la matriz agronómica y jerarquía de prioridades sobre bomba_riego.
// Sin efectos secundarios de red o BD: recibe lecturas y contexto, devuelve alertas y decisión.

export const FRESCURA_DEFECTO_MS = 60_000;

const esNumeroValido = (r) => r && r.valido === true && r.valor != null && Number.isFinite(Number(r.valor));

const esFresca = (r, ahoraMs, frescuraMs) =>
  r?.tomado_en != null && ahoraMs - new Date(r.tomado_en).getTime() <= frescuraMs;

/**
 * Evalúa las alertas climáticas (DHT22 y DS18B20) contra los umbrales de la Sección 3.A/3.B.
 * Devuelve la lista de estados climáticos activos y qué sensores deben cerrar alertas previas.
 */
export function evaluarClima({ lecturas, ahoraMs, frescuraMs = FRESCURA_DEFECTO_MS }) {
  const env = lecturas.find((r) => r.variable === 'temperatura_aire');
  const hum = lecturas.find((r) => r.variable === 'humedad_aire');
  const raiz = lecturas.find((r) => r.variable === 'temperatura_suelo');

  const tempAire = env && esNumeroValido(env) && esFresca(env, ahoraMs, frescuraMs) ? Number(env.valor) : null;
  const humAire = hum && esNumeroValido(hum) && esFresca(hum, ahoraMs, frescuraMs) ? Number(hum.valor) : null;
  const tempRaiz = raiz && esNumeroValido(raiz) && esFresca(raiz, ahoraMs, frescuraMs) ? Number(raiz.valor) : null;

  const activas = [];
  const estadosPorSensor = new Map();
  const registrar = (sensorId, estado) => {
    if (!sensorId) return;
    if (!estadosPorSensor.has(sensorId)) estadosPorSensor.set(sensorId, new Set());
    estadosPorSensor.get(sensorId).add(estado);
  };

  if (tempAire !== null) {
    if (tempAire < 10.0) {
      activas.push({ sensorId: env.sensor_id, estado: 'ALERTA_FRIO_CRITICO', categoria: 'CRITICO', valor: tempAire });
      registrar(env.sensor_id, 'ALERTA_FRIO_CRITICO');
    } else if (tempAire > 30.0) {
      activas.push({ sensorId: env.sensor_id, estado: 'ALERTA_CALOR_EXTREMO', categoria: 'CRITICO', valor: tempAire });
      registrar(env.sensor_id, 'ALERTA_CALOR_EXTREMO');
    }
  }

  if (tempRaiz !== null && tempRaiz < 15.0) {
    activas.push({ sensorId: raiz.sensor_id, estado: 'ALERTA_FRIO_CRITICO', categoria: 'CRITICO', valor: tempRaiz });
    registrar(raiz.sensor_id, 'ALERTA_FRIO_CRITICO');
  }

  if (humAire !== null) {
    if (humAire > 85.0) {
      activas.push({ sensorId: hum.sensor_id, estado: 'ALERTA_HUMEDAD_ALTA_HONGOS', categoria: 'CRITICO', valor: humAire });
      registrar(hum.sensor_id, 'ALERTA_HUMEDAD_ALTA_HONGOS');
    } else if (humAire < 50.0) {
      activas.push({ sensorId: hum.sensor_id, estado: 'ALERTA_AMBIENTE_SECO', categoria: 'ALERTA', valor: humAire });
      registrar(hum.sensor_id, 'ALERTA_AMBIENTE_SECO');
    }
  }

  return {
    tempAire,
    humAire,
    tempRaiz,
    activas,
    estadosPorSensor,
  };
}

/**
 * Evalúa la jerarquía estricta P1 → P4 sobre bomba_riego (GPIO 27).
 *
 * Devuelve:
 * - accion: 'ENCENDER' | 'APAGAR' | 'NINGUNA'
 * - estadoDisparador: código de estado que origina la acción/bloqueo
 * - prioridad: 1..4 o null
 * - motivo: texto legible
 * - cancelarEncendidos: true si P1/P2/P3 deben cancelar órdenes ENCENDER pendientes/enviadas
 * - forzarEnManual: true si la seguridad (P1/P2) aplica incluso con modo='MANUAL'
 * - bloqueadoPorInundacion: nuevo estado de la histéresis de inundación (>75% bloquea hasta <70%)
 * - alertasClima: resultado de evaluarClima()
 */
export function evaluarReglas({
  lecturas = [],
  actuador,
  reglas = [],
  ahora = new Date(),
  frescuraMs = FRESCURA_DEFECTO_MS,
  bloqueadoPorInundacion = false,
  ultimoEncendidoEn = null,
  hayEncenderActivo = false,
}) {
  const ahoraMs = ahora instanceof Date ? ahora.getTime() : Number(ahora);
  const reglaPorEstado = new Map(reglas.filter((r) => r.activa).map((r) => [r.estado_disparador, r]));
  const alertasClima = evaluarClima({ lecturas, ahoraMs, frescuraMs });

  const tanqueRow = lecturas.find((r) => r.variable === 'nivel_tanque');
  const distRow = lecturas.find((r) => r.variable === 'distancia_agua');
  const sueloRows = lecturas.filter((r) => r.variable === 'humedad_suelo');

  const tanqueFresco = tanqueRow && esFresca(tanqueRow, ahoraMs, frescuraMs);
  const tanqueValido = tanqueFresco && esNumeroValido(tanqueRow);
  const nivelTanque = tanqueValido ? Number(tanqueRow.valor) : null;

  const errorUltrasonico = Boolean(
    tanqueFresco &&
      (tanqueRow.estado === 'ERROR_ULTRASONICO' ||
        distRow?.estado === 'ERROR_ULTRASONICO' ||
        !tanqueValido),
  );

  const suelosFrescos = sueloRows.filter((r) => esFresca(r, ahoraMs, frescuraMs));
  const suelosValidos = suelosFrescos.filter(esNumeroValido).map((r) => Number(r.valor));
  const fallaTotalSuelo = suelosFrescos.length > 0 && suelosValidos.length === 0;

  const maxSuelo = suelosValidos.length ? Math.max(...suelosValidos) : null;
  const minSuelo = suelosValidos.length ? Math.min(...suelosValidos) : null;

  // Histéresis de inundación: activa en >75%, libera solo cuando todos los válidos bajan de <70%.
  let nuevoBloqueoInundacion = bloqueadoPorInundacion;
  if (maxSuelo !== null) {
    if (maxSuelo > 75.0) nuevoBloqueoInundacion = true;
    else if (bloqueadoPorInundacion && maxSuelo < 70.0) nuevoBloqueoInundacion = false;
  }

  const requiereApagar = Boolean(actuador?.encendido || hayEncenderActivo);

  const construir = (base) => ({
    regla: base.estadoDisparador ? (reglaPorEstado.get(base.estadoDisparador) ?? null) : null,
    bloqueadoPorInundacion: nuevoBloqueoInundacion,
    alertasClima,
    ...base,
  });

  // Sin datos frescos todavía (inicio del sistema antes de la primera telemetría): no actuar.
  if (!tanqueFresco && suelosFrescos.length === 0) {
    return construir({
      accion: 'NINGUNA',
      estadoDisparador: null,
      prioridad: null,
      motivo: 'Sin lecturas frescas todavía',
      cancelarEncendidos: false,
      forzarEnManual: false,
    });
  }

  // P1: Protección Tanque Vacío / Falla Ultrasónico / Falla total de sensores de suelo
  if (errorUltrasonico) {
    return construir({
      accion: requiereApagar ? 'APAGAR' : 'NINGUNA',
      estadoDisparador: 'ERROR_ULTRASONICO',
      prioridad: 1,
      motivo: 'Falla en sensor ultrasónico HC-SR04: riego bloqueado por seguridad',
      cancelarEncendidos: true,
      forzarEnManual: true,
    });
  }

  if (nivelTanque !== null && nivelTanque <= 15.0) {
    return construir({
      accion: requiereApagar ? 'APAGAR' : 'NINGUNA',
      estadoDisparador: 'ALERTA_BOMBA_EN_SECO',
      prioridad: 1,
      motivo: `Nivel de tanque crítico (${nivelTanque}% <= 15%): protección bomba en seco`,
      cancelarEncendidos: true,
      forzarEnManual: true,
    });
  }

  if (fallaTotalSuelo) {
    return construir({
      accion: requiereApagar ? 'APAGAR' : 'NINGUNA',
      estadoDisparador: 'FALLA_SENSOR',
      prioridad: 1,
      motivo: 'Todos los sensores de humedad de suelo sin lectura válida',
      cancelarEncendidos: true,
      forzarEnManual: true,
    });
  }

  // P2: Protección por Inundación (>75 % hasta bajar de 70 %)
  if (nuevoBloqueoInundacion) {
    return construir({
      accion: requiereApagar ? 'APAGAR' : 'NINGUNA',
      estadoDisparador: 'PELIGRO_INUNDACION',
      prioridad: 2,
      motivo:
        maxSuelo !== null && maxSuelo > 75.0
          ? `Inundación detectada (${maxSuelo}% > 75%): corte inmediato de riego`
          : `Riego bloqueado por histéresis de inundación (máx ${maxSuelo}% >= 70%)`,
      cancelarEncendidos: true,
      forzarEnManual: true,
    });
  }

  // P3: Inhibiciones Cruzadas por Clima (solo afectan operación automática o cancelan riego automático)
  const hayFrioCritico = alertasClima.activas.some((a) => a.estado === 'ALERTA_FRIO_CRITICO');
  if (hayFrioCritico) {
    const enAuto = actuador?.modo === 'AUTOMATICO';
    return construir({
      accion: enAuto && requiereApagar ? 'APAGAR' : 'NINGUNA',
      estadoDisparador: 'ALERTA_FRIO_CRITICO',
      prioridad: 3,
      motivo: 'Frío extremo detectado: riego automático bloqueado',
      cancelarEncendidos: enAuto,
      forzarEnManual: false,
    });
  }

  const hayRiesgoHongos = alertasClima.activas.some((a) => a.estado === 'ALERTA_HUMEDAD_ALTA_HONGOS');
  if (hayRiesgoHongos) {
    const enAuto = actuador?.modo === 'AUTOMATICO';
    return construir({
      accion: enAuto && requiereApagar ? 'APAGAR' : 'NINGUNA',
      estadoDisparador: 'ALERTA_HUMEDAD_ALTA_HONGOS',
      prioridad: 3,
      motivo: `Humedad relativa crítica (${alertasClima.humAire}% > 85%): riego automático inhibido por riesgo de hongos`,
      cancelarEncendidos: enAuto,
      forzarEnManual: false,
    });
  }

  // P4: Riego Automático Normal (< 35 % en al menos un sensor válido)
  if (actuador?.modo !== 'AUTOMATICO') {
    return construir({
      accion: 'NINGUNA',
      estadoDisparador: null,
      prioridad: null,
      motivo: 'Actuador en modo MANUAL: sin riego automático',
      cancelarEncendidos: false,
      forzarEnManual: false,
    });
  }

  const reglaRiego = reglaPorEstado.get('RIEGO_NECESARIO');
  if (reglaRiego && minSuelo !== null && minSuelo < 35.0) {
    if (actuador.encendido || hayEncenderActivo) {
      return construir({
        accion: 'NINGUNA',
        estadoDisparador: 'RIEGO_NECESARIO',
        prioridad: 4,
        motivo: 'Riego ya activo o en curso',
        cancelarEncendidos: false,
        forzarEnManual: false,
      });
    }

    const esperaMs = (Number(reglaRiego.espera_s ?? 300)) * 1000;
    if (ultimoEncendidoEn != null) {
      const transcurridoMs = ahoraMs - new Date(ultimoEncendidoEn).getTime();
      if (transcurridoMs < esperaMs) {
        const restanteS = Math.ceil((esperaMs - transcurridoMs) / 1000);
        return construir({
          accion: 'NINGUNA',
          estadoDisparador: 'RIEGO_NECESARIO',
          prioridad: 4,
          motivo: `Riego en espera (cooldown restante: ${restanteS} s)`,
          cancelarEncendidos: false,
          forzarEnManual: false,
        });
      }
    }

    return construir({
      accion: 'ENCENDER',
      estadoDisparador: 'RIEGO_NECESARIO',
      prioridad: 4,
      duracion_s: reglaRiego.duracion_s ?? 10,
      motivo: `Sustrato seco (mín ${minSuelo}% < 35%): activar riego ${reglaRiego.duracion_s ?? 10} s`,
      cancelarEncendidos: false,
      forzarEnManual: false,
    });
  }

  return construir({
    accion: 'NINGUNA',
    estadoDisparador: null,
    prioridad: null,
    motivo: 'Condiciones dentro de rango operativo',
    cancelarEncendidos: false,
    forzarEnManual: false,
  });
}
