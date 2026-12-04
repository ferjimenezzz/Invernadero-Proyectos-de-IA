// Conexión PostgreSQL local y consultas de verificación de catálogos del esquema inv.
import pg from 'pg';

const { Pool } = pg;

export function crearPool(databaseUrl) {
  return new Pool({
    connectionString: databaseUrl,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  });
}

/**
 * Obtiene resumen de catálogos y configuración agronómica actual en inv.*.
 */
export async function consultarCatalogos(pool, nodoCodigo) {
  const { rows: [info] } = await pool.query(
    `SELECT current_database() AS base_datos,
            current_user AS usuario,
            exists(SELECT 1 FROM information_schema.schemata WHERE schema_name = 'inv') AS tiene_esquema_inv`,
  );

  if (!info?.tiene_esquema_inv) {
    throw new Error(`La base "${info?.base_datos}" no contiene el esquema "inv". Ejecuta npm run test:bd en backend/.`);
  }

  const [conteosRes, nodosRes, actuadoresRes, umbralesRes, reglasRes] = await Promise.all([
    pool.query(`
      SELECT
        (SELECT count(*)::int FROM inv.cultivo) AS cultivos,
        (SELECT count(*)::int FROM inv.invernadero) AS invernaderos,
        (SELECT count(*)::int FROM inv.sensor WHERE activo) AS sensores_activos,
        (SELECT count(*)::int FROM inv.estado_sensor) AS estados_sensor
    `),
    pool.query(
      `SELECT id, codigo, placa, intervalo_ms, activo, topic_telemetria, topic_comandos
         FROM inv.nodo
        WHERE codigo = $1`,
      [nodoCodigo],
    ),
    pool.query(
      `SELECT a.id, a.codigo, a.nombre, a.tipo, a.pin, a.modo, a.encendido
         FROM inv.actuador a
         JOIN inv.nodo n ON n.id = a.nodo_id
        WHERE n.codigo = $1
        ORDER BY a.id`,
      [nodoCodigo],
    ),
    pool.query(
      `SELECT v.codigo AS variable, v.unidad, u.min_optimo, u.max_optimo, u.min_critico, u.max_critico, u.fuente
         FROM inv.variable v
         LEFT JOIN inv.umbral u ON u.variable_id = v.id
        ORDER BY v.id`,
    ),
    pool.query(
      `SELECT r.id, r.nombre, r.estado_disparador, a.codigo AS actuador, r.accion, r.duracion_s, r.espera_s, r.prioridad, r.activa
         FROM inv.regla_automatizacion r
         JOIN inv.actuador a ON a.id = r.actuador_id
        ORDER BY r.prioridad, r.id`,
    ),
  ]);

  return {
    info,
    conteos: conteosRes.rows[0],
    nodo: nodosRes.rows[0] ?? null,
    actuadores: actuadoresRes.rows,
    umbrales: umbralesRes.rows,
    reglas: reglasRes.rows,
  };
}
