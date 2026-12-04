// Gemelo virtual del ESP32 (Node.js + MQTT local sin TLS).
// Simula sensores, candado físico de tanque <= 15 %, temporizador autónomo de duracion_s
// y flujo de comandos/confirmaciones idéntico al firmware actualizado.
import mqtt from 'mqtt';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { cargarConfig } from './config.js';
import { hora } from './puente.js';

export const ESCENARIOS = {
  normal: { tempAire: 23.0, humAire: 60.0, luxes: 9000, tempSuelo: 21.0, nivelTanque: 75, suelo: [50, 52, 48] },
  seco: { tempAire: 23.5, humAire: 58.0, luxes: 11000, tempSuelo: 22.0, nivelTanque: 70, suelo: [28, 30, 32] },
  tanque_vacio: { tempAire: 24.0, humAire: 55.0, luxes: 10000, tempSuelo: 22.0, nivelTanque: 10, suelo: [28, 30, 31] },
  error_ultrasonico: { tempAire: 24.0, humAire: 55.0, luxes: 10000, tempSuelo: 22.0, nivelTanque: 0, errorUltrasonico: true, suelo: [28, 30, 31] },
  inundacion: { tempAire: 22.0, humAire: 65.0, luxes: 8000, tempSuelo: 20.0, nivelTanque: 80, suelo: [80, 65, 60] },
  hongos: { tempAire: 24.0, humAire: 89.0, luxes: 6000, tempSuelo: 21.0, nivelTanque: 75, suelo: [28, 30, 31] },
  frio: { tempAire: 8.5, humAire: 62.0, luxes: 4000, tempSuelo: 13.0, nivelTanque: 75, suelo: [28, 30, 31] },
  calor: { tempAire: 33.5, humAire: 52.0, luxes: 18500, tempSuelo: 26.0, nivelTanque: 75, suelo: [50, 50, 50] },
  ambiente_seco: { tempAire: 24.5, humAire: 42.0, luxes: 12000, tempSuelo: 22.0, nivelTanque: 75, suelo: [50, 50, 50] },
};

function estadoAmbiente(temp, hum) {
  if (temp < 10.0) return 'ALERTA_FRIO_CRITICO';
  if (hum > 85.0) return 'ALERTA_HUMEDAD_ALTA_HONGOS';
  if (temp > 30.0) return 'ALERTA_CALOR_EXTREMO';
  if (hum < 50.0) return 'ALERTA_AMBIENTE_SECO';
  return 'OPTIMO';
}

function estadoLuz(luxes) {
  if (luxes < 2000) return 'SOMBRA_EXCESIVA';
  if (luxes <= 15000) return 'ILUMINACION_ADECUADA';
  return 'SOL_DIRECTO_EXTREMO';
}

function estadoSueloProfundo(temp) {
  if (temp < 15.0) return 'ALERTA_FRIO_ACTIVAR_CALEFACCION';
  if (temp <= 28.0) return 'TEMPERATURA_OPTIMA';
  return 'PELIGRO_SOBRECALENTADO';
}

function estadoSueloCap(pct) {
  if (pct < 35) return 'RIEGO_NECESARIO';
  if (pct <= 75) return 'OPTIMO';
  return 'PELIGRO_INUNDACION';
}

export function construirTelemetriaEsp32(estado) {
  const errorUltra = Boolean(estado.errorUltrasonico);
  const nivel = errorUltra ? 0 : Math.max(0, Math.min(100, Math.round(estado.nivelTanque)));
  const distCm = errorUltra ? 0 : Number((40 - (nivel / 100) * 35).toFixed(2));
  const aguaEstado = errorUltra
    ? 'ERROR_ULTRASONICO'
    : nivel <= 15
      ? 'ALERTA_BOMBA_EN_SECO'
      : nivel >= 85
        ? 'NIVEL_MAXIMO'
        : 'NIVEL_SEGURO';

  return {
    nodo_id: estado.nodoId,
    cultivo: 'albahaca',
    sensores: {
      ambiente: {
        tipo: 'DHT22',
        temperatura_c: Number(estado.tempAire.toFixed(2)),
        humedad_pct: Number(estado.humAire.toFixed(2)),
        estado: estadoAmbiente(estado.tempAire, estado.humAire),
      },
      luz: {
        tipo: 'BH1750',
        luxes: Number(estado.luxes.toFixed(2)),
        estado: estadoLuz(estado.luxes),
      },
      suelo_profundidad: {
        tipo: 'DS18B20',
        temperatura_c: Number(estado.tempSuelo.toFixed(2)),
        estado: estadoSueloProfundo(estado.tempSuelo),
      },
      tanque_agua: {
        tipo: 'HC-SR04',
        distancia_cm: distCm,
        nivel_pct: nivel,
        estado: aguaEstado,
      },
      suelo_superficie: estado.suelo.map((pct, i) => ({
        id: i + 1,
        pin: 32 + i,
        humedad_pct: Math.round(pct),
        estado: estadoSueloCap(pct),
      })),
    },
    actuadores: {
      bomba_riego: {
        tipo: 'Mini_Bomba_Sumergible_5V',
        pin: 27,
        estado: estado.bombaEncendida ? 'ENCENDIDO' : 'APAGADO',
        motivo: estado.motivoBomba,
      },
    },
  };
}

export async function crearGemeloEsp32(
  config,
  { escenario = 'normal', intervaloMs = 15000, autoPublicar = true, log = console.log } = {},
) {
  const aviso = (t) => log(`[${hora()}][esp32-sim] ${t}`);
  const base = ESCENARIOS[escenario] ?? ESCENARIOS.normal;
  const estado = {
    nodoId: config.nodoCodigo,
    ...base,
    suelo: [...base.suelo],
    bombaEncendida: false,
    motivoBomba: 'EN_ESPERA',
  };

  let timerAutoApagado = null;
  let timerEnvio = null;
  let comandoActivoId = null;
  let ultimoIdProcesado = null;
  let cerrando = false;

  const mq = mqtt.connect(config.mqtt.url, {
    clientId: `esp32_sim_${process.pid}_${Math.random().toString(16).slice(2, 8)}`,
    clean: true,
    reconnectPeriod: 2000,
    username: config.mqtt.username,
    password: config.mqtt.password,
    will: {
      topic: config.mqtt.topics.estado,
      payload: 'OFFLINE',
      qos: 1,
      retain: true,
    },
  });

  function publicar(topic, obj, retain = false) {
    const payload = typeof obj === 'string' ? obj : JSON.stringify(obj);
    return new Promise((res, rej) => {
      mq.publish(topic, payload, { qos: 1, retain }, (err) => {
        if (err) rej(err);
        else res();
      });
    });
  }

  function cancelarTemporizador() {
    if (timerAutoApagado) {
      clearTimeout(timerAutoApagado);
      timerAutoApagado = null;
    }
  }

  async function aplicarCandadoFisico() {
    const bloqueoTanque = Boolean(estado.errorUltrasonico || estado.nivelTanque <= 15);
    if (!bloqueoTanque || !estado.bombaEncendida) return false;

    cancelarTemporizador();
    estado.bombaEncendida = false;
    estado.motivoBomba = estado.errorUltrasonico ? 'ERROR_ULTRASONICO' : 'ALERTA_TANQUE_VACIO';
    const cmdId = comandoActivoId;
    comandoActivoId = null;
    aviso(`CANDADO FÍSICO: bomba apagada por ${estado.motivoBomba}`);
    await publicar(config.mqtt.topics.confirmacion, {
      nodo_id: estado.nodoId,
      ...(cmdId != null && { id: cmdId }),
      actuador: 'bomba_riego',
      accion: 'APAGAR',
      estado: 'APAGADO_SEGURIDAD',
      motivo: estado.motivoBomba,
      bomba_encendida: false,
    });
    return true;
  }

  async function manejarComando(mensaje) {
    let cmd;
    try {
      cmd = JSON.parse(mensaje.toString('utf8'));
    } catch {
      aviso('comando recibido con JSON inválido; ignorado');
      return;
    }

    const accion = String(cmd.accion ?? '').toUpperCase();
    const id = cmd.id ?? null;
    const idNum = id !== null && Number.isInteger(Number(id)) && Number(id) >= 0 ? Number(id) : null;

    if (idNum !== null && idNum === ultimoIdProcesado && (accion === 'ENCENDER' || accion === 'APAGAR')) {
      aviso(`comando duplicado QoS1 #${idNum} (${accion}): re-confirmando sin re-ejecutar`);
      await publicar(config.mqtt.topics.confirmacion, {
        nodo_id: estado.nodoId,
        id: idNum,
        actuador: cmd.actuador || 'bomba_riego',
        accion,
        estado: 'CONFIRMADO',
        bomba_encendida: estado.bombaEncendida,
      });
      return;
    }

    if (accion === 'APAGAR') {
      cancelarTemporizador();
      estado.bombaEncendida = false;
      estado.motivoBomba = 'COMANDO_REMOTO_APAGAR';
      comandoActivoId = null;
      if (idNum !== null) ultimoIdProcesado = idNum;
      aviso(`comando #${id} APAGAR ejecutado (GPIO 27 OFF)`);
      await publicar(config.mqtt.topics.confirmacion, {
        nodo_id: estado.nodoId,
        id,
        actuador: cmd.actuador || 'bomba_riego',
        accion: 'APAGAR',
        estado: 'CONFIRMADO',
        bomba_encendida: false,
      });
      return;
    }

    if (accion === 'ENCENDER') {
      if (estado.errorUltrasonico || estado.nivelTanque <= 15) {
        estado.bombaEncendida = false;
        estado.motivoBomba = estado.errorUltrasonico ? 'ERROR_ULTRASONICO' : 'ALERTA_TANQUE_VACIO';
        aviso(`comando #${id} ENCENDER RECHAZADO por candado local (${estado.motivoBomba})`);
        await publicar(config.mqtt.topics.confirmacion, {
          nodo_id: estado.nodoId,
          id,
          actuador: cmd.actuador || 'bomba_riego',
          accion: 'ENCENDER',
          estado: 'FALLIDO',
          motivo: estado.motivoBomba,
          bomba_encendida: false,
        });
        return;
      }

      const duracionS = Number(cmd.duracion_s) > 0 ? Number(cmd.duracion_s) : 10;
      cancelarTemporizador();
      estado.bombaEncendida = true;
      estado.motivoBomba = 'RIEGO_REMOTO_ACTIVO';
      comandoActivoId = id;
      if (idNum !== null) ultimoIdProcesado = idNum;
      aviso(`comando #${id} ENCENDER ejecutado (GPIO 27 ON por ${duracionS}s)`);

      await publicar(config.mqtt.topics.confirmacion, {
        nodo_id: estado.nodoId,
        id,
        actuador: cmd.actuador || 'bomba_riego',
        accion: 'ENCENDER',
        estado: 'CONFIRMADO',
        duracion_s: duracionS,
        bomba_encendida: true,
      });

      timerAutoApagado = setTimeout(() => {
        timerAutoApagado = null;
        if (cerrando || !estado.bombaEncendida) return;
        estado.bombaEncendida = false;
        estado.motivoBomba = 'DURACION_COMPLETADA';
        const finId = comandoActivoId;
        comandoActivoId = null;
        aviso(`temporizador cumplido (${duracionS}s): GPIO 27 OFF autónomo`);
        void publicar(config.mqtt.topics.confirmacion, {
          nodo_id: estado.nodoId,
          ...(finId != null && { id: finId }),
          actuador: 'bomba_riego',
          accion: 'APAGAR',
          estado: 'FINALIZADO',
          bomba_encendida: false,
        }).catch(() => {});
      }, duracionS * 1000);
    }
  }

  await new Promise((res, rej) => {
    const onErr = (err) => {
      mq.off('connect', onConn);
      rej(err);
    };
    const onConn = () => {
      mq.off('error', onErr);
      mq.subscribe(config.mqtt.topics.comandos, { qos: 1 }, async (err) => {
        if (err) return rej(err);
        try {
          await publicar(config.mqtt.topics.estado, 'ONLINE', true);
          res();
        } catch (e) {
          rej(e);
        }
      });
    };
    if (mq.connected) onConn();
    else {
      mq.once('connect', onConn);
      mq.once('error', onErr);
    }
  });

  mq.on('message', (topic, mensaje) => {
    if (topic === config.mqtt.topics.comandos) {
      void manejarComando(mensaje).catch((e) => aviso(`ERROR comando: ${e.message}`));
    }
  });

  async function publicarTelemetria() {
    await aplicarCandadoFisico();
    const pkt = construirTelemetriaEsp32(estado);
    await publicar(config.mqtt.topics.telemetria, pkt);
    return pkt;
  }

  if (autoPublicar) {
    await publicarTelemetria();
    timerEnvio = setInterval(() => {
      void publicarTelemetria().catch((e) => aviso(`ERROR telemetría: ${e.message}`));
    }, intervaloMs);
  }

  aviso(`activo (escenario=${escenario}, intervalo=${intervaloMs}ms)`);

  return {
    publicarTelemetria,
    setEstado(parcial) {
      Object.assign(estado, parcial);
      if (parcial.suelo) estado.suelo = [...parcial.suelo];
    },
    get bombaEncendida() {
      return estado.bombaEncendida;
    },
    get estadoActual() {
      return { ...estado, suelo: [...estado.suelo] };
    },
    async cerrar() {
      if (cerrando) return;
      cerrando = true;
      cancelarTemporizador();
      if (timerEnvio) clearInterval(timerEnvio);
      await publicar(config.mqtt.topics.estado, 'OFFLINE', true).catch(() => {});
      await mq.endAsync().catch(() => {});
      aviso('detenido');
    },
  };
}

function leerArg(argv, flag, defecto) {
  const idx = argv.indexOf(flag);
  return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : defecto;
}

const esPrincipal = process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (esPrincipal) {
  const cfg = cargarConfig();
  const escenario = leerArg(process.argv.slice(2), '--escenario', 'normal');
  const intervaloMs = Number(leerArg(process.argv.slice(2), '--intervalo', '15000')) || 15000;
  const sim = await crearGemeloEsp32(cfg, { escenario, intervaloMs });
  const apagar = () => sim.cerrar().then(() => process.exit(0));
  process.on('SIGINT', apagar);
  process.on('SIGTERM', apagar);
}
