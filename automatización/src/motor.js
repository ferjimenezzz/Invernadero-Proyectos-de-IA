// Servicio del Motor de Reglas Agronómicas (Node.js + PostgreSQL 18 local).
// - Escucha canal_telemetria y canal_alertas por LISTEN + polling de respaldo cada evalIntervalMs.
// - Sincroniza alertas climáticas (DHT22/DS18B20) con inv.alerta según la matriz de umbrales.
// - Evalúa jerarquía P1 -> P4 sobre bomba_riego, cancela ENCENDER bloqueados y emite comandos REGLA.
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { cargarConfig, redactarUrl } from './config.js';
import { crearPool } from './db.js';
import { evaluarReglas, FRESCURA_DEFECTO_MS } from './evaluador.js';
import { hora } from './puente.js';

const { Client } = pg;

const ALERTAS_CLIMATICAS = [
  'ALERTA_FRIO_CRITICO',
  'ALERTA_CALOR_EXTREMO',
  'ALERTA_AMBIENTE_SECO',
  'ALERTA_HUMEDAD_ALTA_HONGOS',
];

export async function crearMotor(config, { log = console.log, frescuraMs = FRESCURA_DEFECTO_MS } = {}) {
  const aviso = (t) => log(`[${hora()}][motor] ${t}`);
  const pool = crearPool(config.databaseUrl);
  const listenClient = new Client({ connectionString: config.databaseUrl });

  let cerrando = false;
  let evaluando = false;
  let pendienteReevaluar = false;
  let timerRespaldo = null;
  let bloqueadoPorInundacion = false;

  async function sincronizarAlertasClima(nodoId, alertasClima, ahora) {
    // 1. Cerrar alertas climáticas previas cuyo disparador ya desapareció
    const { rows: abiertas } = await pool.query(
      `SELECT id, sensor_id, estado
         FROM inv.alerta
        WHERE nodo_id = $1
          AND resuelta_en IS NULL
          AND estado = ANY($2::text[])`,
      [nodoId, ALERTAS_CLIMATICAS],
    );

    for (const al of abiertas) {
      const sigueActiva = alertasClima.estadosPorSensor.get(al.sensor_id)?.has(al.estado) ?? false;
      if (!sigueActiva) {
        await pool.query('UPDATE inv.alerta SET resuelta_en = $2 WHERE id = $1', [al.id, ahora]);
        aviso(`alerta climática resuelta: ${al.estado} (sensor_id=${al.sensor_id})`);
      }
    }

    // 2. Abrir alertas climáticas nuevas que no estén abiertas todavía
    for (const a of alertasClima.activas) {
      const yaAbierta = abiertas.some((x) => x.sensor_id === a.sensorId && x.estado === a.estado);
      if (yaAbierta) continue;

      const { rows: [ins] } = await pool.query(
        `INSERT INTO inv.alerta (nodo_id, sensor_id, estado, categoria, mensaje, abierta_en, ultima_vez_en)
         SELECT $1, s.id, e.codigo, e.categoria,
                left(s.nombre || ': ' || coalesce(e.descripcion, e.codigo), 250),
                $4, $4
           FROM inv.sensor s
           JOIN inv.estado_sensor e ON e.codigo = $3
          WHERE s.id = $2
         ON CONFLICT (sensor_id, estado) WHERE resuelta_en IS NULL DO NOTHING
         RETURNING id`,
        [nodoId, a.sensorId, a.estado, ahora],
      );
      if (ins) aviso(`alerta climática abierta: ${a.estado} (valor=${a.valor})`);
    }
  }

  async function evaluarCiclo() {
    if (cerrando) return;
    if (evaluando) {
      pendienteReevaluar = true;
      return;
    }
    evaluando = true;

    try {
      const ahora = new Date();
      const [nodoRes, lecturasRes, actuadorRes] = await Promise.all([
        pool.query('SELECT id, codigo FROM inv.nodo WHERE codigo = $1 AND activo', [config.nodoCodigo]),
        pool.query('SELECT * FROM inv.v_ultima_medicion WHERE nodo = $1', [config.nodoCodigo]),
        pool.query(
          `SELECT a.id, a.codigo, a.modo, a.encendido, a.actualizado_en
             FROM inv.actuador a
             JOIN inv.nodo n ON n.id = a.nodo_id
            WHERE n.codigo = $1 AND a.codigo = 'bomba_riego'
            LIMIT 1`,
          [config.nodoCodigo],
        ),
      ]);

      const nodo = nodoRes.rows[0];
      const actuador = actuadorRes.rows[0];
      if (!nodo || !actuador) return;

      const [reglasRes, activosRes, ultimoEncRes] = await Promise.all([
        pool.query(
          `SELECT id, nombre, estado_disparador, accion, duracion_s, espera_s, prioridad, activa
             FROM inv.regla_automatizacion
            WHERE actuador_id = $1 AND activa
            ORDER BY prioridad, id`,
          [actuador.id],
        ),
        pool.query(
          `SELECT id, accion, estado
             FROM inv.comando_actuador
            WHERE actuador_id = $1
              AND estado IN ('PENDIENTE', 'ENVIADO')`,
          [actuador.id],
        ),
        pool.query(
          `SELECT creado_en
             FROM inv.comando_actuador
            WHERE actuador_id = $1
              AND accion = 'ENCENDER'
              AND estado <> 'CANCELADO'
              AND estado <> 'FALLIDO'
            ORDER BY creado_en DESC, id DESC
            LIMIT 1`,
          [actuador.id],
        ),
      ]);

      const hayEncenderActivo = activosRes.rows.some((c) => c.accion === 'ENCENDER');
      const hayApagarActivo = activosRes.rows.some((c) => c.accion === 'APAGAR');

      const decision = evaluarReglas({
        lecturas: lecturasRes.rows,
        actuador,
        reglas: reglasRes.rows,
        ahora,
        frescuraMs,
        bloqueadoPorInundacion,
        ultimoEncendidoEn: ultimoEncRes.rows[0]?.creado_en ?? null,
        hayEncenderActivo,
      });

      bloqueadoPorInundacion = decision.bloqueadoPorInundacion;
      await sincronizarAlertasClima(nodo.id, decision.alertasClima, ahora);

      // Si una regla de seguridad/inhibición cancela órdenes ENCENDER en curso
      if (decision.cancelarEncendidos && hayEncenderActivo) {
        const { rowCount } = await pool.query(
          `UPDATE inv.comando_actuador
              SET estado = 'CANCELADO',
                  motivo = left(coalesce(motivo || ' · ', '') || $2, 250)
            WHERE actuador_id = $1
              AND accion = 'ENCENDER'
              AND estado IN ('PENDIENTE', 'ENVIADO')`,
          [actuador.id, `Cancelado por ${decision.estadoDisparador}`],
        );
        if (rowCount > 0) aviso(`cancelado(s) ${rowCount} ENCENDER por ${decision.estadoDisparador}`);
      }

      if (decision.accion === 'APAGAR') {
        if (hayApagarActivo) return decision;
        if (!decision.regla) {
          aviso(`ADVERTENCIA: sin regla activa en BD para ${decision.estadoDisparador}`);
          return decision;
        }
        const { rows: [cmd] } = await pool.query(
          `INSERT INTO inv.comando_actuador (actuador_id, accion, origen, regla_id, motivo)
           VALUES ($1, 'APAGAR', 'REGLA', $2, $3)
           RETURNING id`,
          [actuador.id, decision.regla.id, decision.motivo.slice(0, 250)],
        );
        aviso(`P${decision.prioridad} -> APAGAR #${cmd.id} (${decision.estadoDisparador})`);
        return decision;
      }

      if (decision.accion === 'ENCENDER') {
        if (!decision.regla) return decision;
        const { rows: [cmd] } = await pool.query(
          `INSERT INTO inv.comando_actuador (actuador_id, accion, duracion_s, origen, regla_id, motivo)
           VALUES ($1, 'ENCENDER', $2, 'REGLA', $3, $4)
           RETURNING id`,
          [actuador.id, decision.duracion_s, decision.regla.id, decision.motivo.slice(0, 250)],
        );
        aviso(`P4 -> ENCENDER #${cmd.id} por ${decision.duracion_s}s (${decision.motivo})`);
        return decision;
      }

      return decision;
    } catch (err) {
      aviso(`ERROR evaluando reglas: ${err.message}`);
      return null;
    } finally {
      evaluando = false;
      if (pendienteReevaluar && !cerrando) {
        pendienteReevaluar = false;
        setImmediate(() => void evaluarCiclo());
      }
    }
  }

  listenClient.on('notification', (msg) => {
    if (msg.channel === 'canal_telemetria' || msg.channel === 'canal_alertas') {
      void evaluarCiclo();
    }
  });
  listenClient.on('error', (err) => {
    if (!cerrando) aviso(`ERROR en cliente LISTEN: ${err.message}`);
  });

  await listenClient.connect();
  await listenClient.query('LISTEN canal_telemetria');
  await listenClient.query('LISTEN canal_alertas');

  await evaluarCiclo();
  timerRespaldo = setInterval(() => void evaluarCiclo(), config.evalIntervalMs);

  aviso(`activo (BD=${redactarUrl(config.databaseUrl)}, intervalo=${config.evalIntervalMs}ms)`);

  return {
    evaluarCiclo,
    get estadoInundacion() {
      return bloqueadoPorInundacion;
    },
    async cerrar() {
      if (cerrando) return;
      cerrando = true;
      if (timerRespaldo) clearInterval(timerRespaldo);
      await listenClient.end().catch(() => {});
      await pool.end().catch(() => {});
      aviso('detenido');
    },
  };
}

const esPrincipal = process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (esPrincipal) {
  const cfg = cargarConfig();
  const motor = await crearMotor(cfg);
  const apagar = () => motor.cerrar().then(() => process.exit(0));
  process.on('SIGINT', apagar);
  process.on('SIGTERM', apagar);
}
