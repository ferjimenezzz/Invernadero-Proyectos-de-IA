// Puente local MQTT <-> PostgreSQL 18 (sin Supabase).
// - Suscribe a telemetría, estado y confirmaciones del ESP32/simulador.
// - Ingesta telemetría mediante inv.fn_ingestar_paquete().
// - Despacha comandos PENDIENTE hacia TOPIC_COMANDOS usando LISTEN canal_comandos + polling de respaldo.
// - Expira comandos atorados (PENDIENTE/ENVIADO) tras cmdTimeoutMs marcándolos como FALLIDO.
import mqtt from 'mqtt';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { cargarConfig, redactarUrl } from './config.js';
import { crearPool } from './db.js';

const { Client } = pg;
const MAX_BYTES = 16 * 1024;
const MAX_TEXTO = 2000;

export const hora = (d = new Date()) => d.toTimeString().slice(0, 8);

/**
 * Convierte un mensaje MQTT crudo en un valor jsonb válido para inv.fn_ingestar_paquete,
 * preservando evidencia truncada si no es JSON válido o supera 16 KB.
 */
export function prepararPayloadParaBd(mensaje) {
  const buf = Buffer.isBuffer(mensaje) ? mensaje : Buffer.from(String(mensaje));
  const texto = buf.toString('utf8');
  if (buf.byteLength > MAX_BYTES) {
    return { payloadJson: JSON.stringify(texto.slice(0, MAX_TEXTO)), motivo: `mensaje de ${buf.byteLength} bytes` };
  }
  try {
    const obj = JSON.parse(texto);
    return { payloadJson: JSON.stringify(obj), motivo: null };
  } catch {
    return { payloadJson: JSON.stringify(texto.slice(0, MAX_TEXTO)), motivo: 'JSON inválido' };
  }
}

export async function crearPuente(config, { log = console.log } = {}) {
  const aviso = (t) => log(`[${hora()}][puente] ${t}`);
  const pool = crearPool(config.databaseUrl);
  const listenClient = new Client({ connectionString: config.databaseUrl });

  let timerRespaldo = null;
  let cerrando = false;
  let despachando = false;

  const mq = mqtt.connect(config.mqtt.url, {
    clientId: `puente_local_${process.pid}_${Math.random().toString(16).slice(2, 8)}`,
    clean: true,
    reconnectPeriod: 2000,
    username: config.mqtt.username,
    password: config.mqtt.password,
  });

  async function ingestarTelemetria(topic, mensaje) {
    const recibidoEn = new Date().toISOString();
    const { payloadJson, motivo } = prepararPayloadParaBd(mensaje);
    if (motivo) aviso(`telemetría inválida (${motivo}); se registra evidencia`);
    const { rows: [row] } = await pool.query(
      'SELECT inv.fn_ingestar_paquete($1::jsonb, $2, $3) AS id',
      [payloadJson, topic, recibidoEn],
    );
    await pool.query("SELECT pg_notify('canal_telemetria', $1)", [String(row?.id ?? '')]);
    return row?.id ?? null;
  }

  async function publicarComando(cmd) {
    const payload = {
      id: Number(cmd.id),
      actuador: cmd.actuador_codigo,
      accion: cmd.accion,
      ...(cmd.duracion_s != null && { duracion_s: Number(cmd.duracion_s) }),
      ...(cmd.valor != null && { valor: Number(cmd.valor) }),
    };

    await new Promise((res, rej) => {
      mq.publish(config.mqtt.topics.comandos, JSON.stringify(payload), { qos: 1 }, (err) => {
        if (err) rej(err);
        else res();
      });
    });

    await pool.query(
      `UPDATE inv.comando_actuador
          SET estado = 'ENVIADO',
              enviado_en = coalesce(enviado_en, now())
        WHERE id = $1 AND estado = 'PENDIENTE'`,
      [cmd.id],
    );
    aviso(`comando #${cmd.id} (${cmd.accion}${cmd.duracion_s ? ` ${cmd.duracion_s}s` : ''}) -> ENVIADO`);
  }

  async function despacharPendientes() {
    if (cerrando || despachando || !mq.connected) return;
    despachando = true;
    try {
      const { rows } = await pool.query(
        `SELECT c.id, c.accion, c.duracion_s, c.valor, a.codigo AS actuador_codigo
           FROM inv.comando_actuador c
           JOIN inv.actuador a ON a.id = c.actuador_id
           JOIN inv.nodo n     ON n.id = a.nodo_id
          WHERE n.codigo = $1
            AND c.estado = 'PENDIENTE'
          ORDER BY c.creado_en, c.id`,
        [config.nodoCodigo],
      );
      for (const cmd of rows) {
        await publicarComando(cmd);
      }
    } catch (err) {
      aviso(`ERROR despachando comandos: ${err.message}`);
    } finally {
      despachando = false;
    }
  }

  async function expirarAtorados() {
    if (cerrando) return;
    try {
      const { rowCount } = await pool.query(
        `UPDATE inv.comando_actuador c
            SET estado = 'FALLIDO',
                motivo = left(coalesce(c.motivo || ' · ', '') || 'Tiempo de espera agotado (sin confirmación)', 250)
           FROM inv.actuador a
           JOIN inv.nodo n ON n.id = a.nodo_id
          WHERE c.actuador_id = a.id
            AND n.codigo = $1
            AND c.estado IN ('PENDIENTE', 'ENVIADO')
            AND c.creado_en < now() - make_interval(secs => $2::double precision)`,
        [config.nodoCodigo, config.cmdTimeoutMs / 1000],
      );
      if (rowCount > 0) aviso(`expirados ${rowCount} comando(s) sin respuesta -> FALLIDO`);
    } catch (err) {
      aviso(`ERROR expirando comandos: ${err.message}`);
    }
  }

  async function procesarConfirmacion(mensaje) {
    let data;
    try {
      data = JSON.parse(mensaje.toString('utf8'));
    } catch {
      aviso('confirmación recibida con JSON inválido; ignorada');
      return;
    }
    if (!data || typeof data !== 'object') return;

    const estadoRaw = String(data.estado ?? '').toUpperCase();
    const cmdId = Number.isInteger(Number(data.id)) ? Number(data.id) : null;

    if (estadoRaw === 'FINALIZADO' || estadoRaw === 'AUTO_APAGADO' || estadoRaw === 'APAGADO_SEGURIDAD') {
      const actuadorCodigo = data.actuador || 'bomba_riego';
      await pool.query(
        `UPDATE inv.actuador a
            SET encendido = false,
                actualizado_en = now()
           FROM inv.nodo n
          WHERE a.nodo_id = n.id
            AND n.codigo = $1
            AND a.codigo = $2`,
        [config.nodoCodigo, actuadorCodigo],
      );
      aviso(`actuador ${actuadorCodigo} -> APAGADO (${estadoRaw}${cmdId ? ` cmd #${cmdId}` : ''})`);
      return;
    }

    if (!cmdId) return;

    if (estadoRaw === 'CONFIRMADO' || estadoRaw === 'RECIBIDO_Y_EJECUTADO') {
      const { rowCount } = await pool.query(
        `UPDATE inv.comando_actuador
            SET estado = 'CONFIRMADO',
                confirmado_en = coalesce(confirmado_en, now())
          WHERE id = $1 AND estado IN ('PENDIENTE', 'ENVIADO')`,
        [cmdId],
      );
      if (rowCount > 0) aviso(`comando #${cmdId} -> CONFIRMADO`);
      return;
    }

    if (estadoRaw === 'FALLIDO') {
      const motivoExtra = data.motivo ? ` (${String(data.motivo)})` : '';
      const { rowCount } = await pool.query(
        `UPDATE inv.comando_actuador
            SET estado = 'FALLIDO',
                motivo = left(coalesce(motivo || ' · ', '') || 'Rechazado por dispositivo' || $2, 250)
          WHERE id = $1 AND estado IN ('PENDIENTE', 'ENVIADO')`,
        [cmdId, motivoExtra],
      );
      if (rowCount > 0) aviso(`comando #${cmdId} -> FALLIDO${motivoExtra}`);
    }
  }

  listenClient.on('notification', (msg) => {
    if (msg.channel === 'canal_comandos') {
      void despacharPendientes();
    }
  });
  listenClient.on('error', (err) => {
    if (!cerrando) aviso(`ERROR en cliente LISTEN: ${err.message}`);
  });

  await listenClient.connect();
  await listenClient.query('LISTEN canal_comandos');

  await new Promise((res, rej) => {
    const onErr = (err) => {
      mq.off('connect', onConn);
      rej(err);
    };
    const onConn = () => {
      mq.off('error', onErr);
      const topics = [
        config.mqtt.topics.telemetria,
        config.mqtt.topics.confirmacion,
        config.mqtt.topics.estado,
      ];
      mq.subscribe(topics, { qos: 1 }, (err) => {
        if (err) rej(err);
        else res();
      });
    };
    if (mq.connected) onConn();
    else {
      mq.once('connect', onConn);
      mq.once('error', onErr);
    }
  });

  mq.on('connect', () => {
    const topics = [
      config.mqtt.topics.telemetria,
      config.mqtt.topics.confirmacion,
      config.mqtt.topics.estado,
    ];
    mq.subscribe(topics, { qos: 1 }, (err) => {
      if (err) aviso(`ERROR resuscribiendo: ${err.message}`);
    });
    void despacharPendientes();
  });

  mq.on('error', (err) => {
    if (!cerrando) aviso(`ERROR MQTT: ${err.message}`);
  });

  mq.on('message', (topic, mensaje) => {
    if (topic === config.mqtt.topics.telemetria) {
      void ingestarTelemetria(topic, mensaje).catch((e) => aviso(`ERROR ingesta: ${e.message}`));
    } else if (topic === config.mqtt.topics.confirmacion) {
      void procesarConfirmacion(mensaje).catch((e) => aviso(`ERROR confirmación: ${e.message}`));
    } else if (topic === config.mqtt.topics.estado) {
      aviso(`estado nodo MQTT: ${mensaje.toString('utf8')}`);
    }
  });

  // Despacho inicial + polling de respaldo cada evalIntervalMs
  await despacharPendientes();
  timerRespaldo = setInterval(() => {
    void despacharPendientes();
    void expirarAtorados();
  }, config.evalIntervalMs);

  aviso(`activo (BD=${redactarUrl(config.databaseUrl)}, MQTT=${config.mqtt.url})`);

  return {
    despacharPendientes,
    expirarAtorados,
    async cerrar() {
      if (cerrando) return;
      cerrando = true;
      if (timerRespaldo) clearInterval(timerRespaldo);
      await mq.endAsync().catch(() => {});
      await listenClient.end().catch(() => {});
      await pool.end().catch(() => {});
      aviso('detenido');
    },
  };
}

const esPrincipal = process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (esPrincipal) {
  const cfg = cargarConfig();
  const puente = await crearPuente(cfg);
  const apagar = () => puente.cerrar().then(() => process.exit(0));
  process.on('SIGINT', apagar);
  process.on('SIGTERM', apagar);
}
