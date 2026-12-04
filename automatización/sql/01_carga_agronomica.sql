-- =============================================================================
--  PASO 3 · CARGA AGRONÓMICA PARA AUTOMATIZACIÓN (ALBAHACA)
--  Idempotente: se puede re-ejecutar sin duplicar reglas ni romper FKs.
--  Aplica sobre la BD local ya inicializada con invernadero_bd.sql + supabase.sql.
-- =============================================================================

BEGIN;

-- 1. Registrar GPIO 27 en bomba_riego y alinear topics/intervalo del nodo ESP32
UPDATE inv.actuador a
   SET pin = 'GPIO 27',
       actualizado_en = now()
  FROM inv.nodo n
 WHERE a.nodo_id = n.id
   AND n.codigo = 'invernadero_albahaca_01'
   AND a.codigo = 'bomba_riego';

UPDATE inv.nodo
   SET topic_telemetria = 'invernadero/albahaca/invernadero_albahaca_01/telemetria',
       topic_comandos   = 'invernadero/albahaca/invernadero_albahaca_01/comandos',
       intervalo_ms     = 15000
 WHERE codigo = 'invernadero_albahaca_01';

-- 2. Catalogar estados climáticos y de falla requeridos por las reglas de control
INSERT INTO inv.estado_sensor (codigo, categoria, descripcion, accion_sugerida) VALUES
 ('ALERTA_FRIO_CRITICO',        'CRITICO',  'Temperatura de aire < 10.0 °C o raíz < 15.0 °C (riesgo de necrosis por frío)', 'Bloquear riego automático y proteger cultivo contra frío'),
 ('ALERTA_CALOR_EXTREMO',       'CRITICO',  'Temperatura del aire superior a 30.0 °C (estrés térmico)',                    'Ventilar manualmente (sin extractor físico conectado)'),
 ('ALERTA_AMBIENTE_SECO',       'ALERTA',   'Humedad relativa del aire inferior a 50.0 % (ambiente seco)',                  'Monitorear estrés hídrico (sin humidificador conectado)'),
 ('ALERTA_HUMEDAD_ALTA_HONGOS', 'CRITICO',  'Humedad relativa del aire superior a 85.0 % (riesgo alto de hongos)',          'Inhibir riego automático y ventilar manualmente'),
 ('FALLA_SENSOR',               'ERROR_HW', 'Falla o lectura inválida en sensores críticos (ultrasónico o suelo)',          'Bloquear riego automático y revisar conexiones de hardware')
ON CONFLICT (codigo) DO UPDATE
   SET categoria       = EXCLUDED.categoria,
       descripcion     = EXCLUDED.descripcion,
       accion_sugerida = EXCLUDED.accion_sugerida;

-- 3. Matriz agronómica completa en inv.umbral para el cultivo de albahaca
INSERT INTO inv.umbral (cultivo_id, variable_id, min_optimo, max_optimo, min_critico, max_critico, fuente)
SELECT c.id, v.id, x.min_opt, x.max_opt, x.min_crit, x.max_crit, x.fuente
  FROM (VALUES
        ('temperatura_aire',  18.00, 25.00, 10.00::numeric, 30.00::numeric, 'Matriz agronómica albahaca (DHT22)'),
        ('humedad_aire',      50.00, 70.00, NULL::numeric,  85.00::numeric, 'Matriz agronómica albahaca (DHT22)'),
        ('humedad_suelo',     35.00, 75.00, NULL::numeric,  NULL::numeric,  'Firmware ESP32 v1.0'),
        ('temperatura_suelo', 15.00, 28.00, NULL::numeric,  NULL::numeric,  'Firmware ESP32 v1.0'),
        ('iluminancia',     2000.00, 15000.00, NULL::numeric, NULL::numeric, 'Firmware ESP32 v1.0'),
        ('nivel_tanque',      NULL::numeric, NULL::numeric, 15.00::numeric, NULL::numeric, 'Firmware ESP32 v1.0')
       ) AS x(variable, min_opt, max_opt, min_crit, max_crit, fuente)
  JOIN inv.variable v ON v.codigo = x.variable
  CROSS JOIN inv.cultivo c
 WHERE c.codigo = 'albahaca'
ON CONFLICT (cultivo_id, variable_id) DO UPDATE
   SET min_optimo  = EXCLUDED.min_optimo,
       max_optimo  = EXCLUDED.max_optimo,
       min_critico = EXCLUDED.min_critico,
       max_critico = EXCLUDED.max_critico,
       fuente      = EXCLUDED.fuente;

-- 4. Reglas priorizadas sobre bomba_riego (sin extractores ni calefactores físicos)
--    Se actualizan si ya existen por (actuador_id, estado_disparador) y se insertan las nuevas.
WITH reglas(nombre, estado_disparador, accion, duracion_s, espera_s, prioridad, activa) AS (
    VALUES
        ('P1: Bloquear bomba si tanque <= 15 %',          'ALERTA_BOMBA_EN_SECO',       'APAGAR',   NULL::int, 0,   1, true),
        ('P1: Bloquear bomba por falla de ultrasónico',   'ERROR_ULTRASONICO',          'APAGAR',   NULL::int, 0,   1, true),
        ('P1: Bloquear bomba por falla crítica sensor',   'FALLA_SENSOR',               'APAGAR',   NULL::int, 0,   1, true),
        ('P2: Cortar riego por inundación (> 75 %)',      'PELIGRO_INUNDACION',         'APAGAR',   NULL::int, 0,   2, true),
        ('P3: Bloquear riego por frío extremo',           'ALERTA_FRIO_CRITICO',        'APAGAR',   NULL::int, 0,   3, true),
        ('P3: Inhibir riego por riesgo de hongos (>85%)', 'ALERTA_HUMEDAD_ALTA_HONGOS', 'APAGAR',   NULL::int, 0,   3, true),
        ('P4: Regar cuando el sustrato esté seco (<35%)', 'RIEGO_NECESARIO',            'ENCENDER', 10,        300, 4, true)
),
bomba AS (
    SELECT a.id AS actuador_id
      FROM inv.actuador a
      JOIN inv.nodo n ON n.id = a.nodo_id
     WHERE n.codigo = 'invernadero_albahaca_01'
       AND a.codigo = 'bomba_riego'
     LIMIT 1
),
actualizadas AS (
    UPDATE inv.regla_automatizacion r
       SET nombre     = reg.nombre,
           accion     = reg.accion,
           duracion_s = reg.duracion_s,
           espera_s   = reg.espera_s,
           prioridad  = reg.prioridad,
           activa     = reg.activa
      FROM reglas reg, bomba b
     WHERE r.actuador_id = b.actuador_id
       AND r.estado_disparador = reg.estado_disparador
    RETURNING r.actuador_id, r.estado_disparador
)
INSERT INTO inv.regla_automatizacion (nombre, estado_disparador, actuador_id, accion, duracion_s, espera_s, prioridad, activa)
SELECT reg.nombre, reg.estado_disparador, b.actuador_id, reg.accion, reg.duracion_s, reg.espera_s, reg.prioridad, reg.activa
  FROM reglas reg
 CROSS JOIN bomba b
 WHERE NOT EXISTS (
     SELECT 1
       FROM inv.regla_automatizacion r
      WHERE r.actuador_id = b.actuador_id
        AND r.estado_disparador = reg.estado_disparador
 );

COMMIT;
