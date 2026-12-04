// Paso 6 · Módulo Asesor Ligero de IA (modo 100 % asesor, CERO comandos sobre actuadores).
// Consume inv.v_dataset_ia y registra ANOMALIA, PRONOSTICO y RECOMENDACION en inv.prediccion_ia.
// Compatible con GET /actuadores del backend (lee prediccion_ia con tipo='RECOMENDACION' y detalle.texto).
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { cargarConfig, redactarUrl } from './config.js';
import { crearPool } from './db.js';
import { hora } from './puente.js';

export const MODELO_ASESOR = 'asesor-agronomico-v1';

const redondear = (v, dec = 2) => {
  if (v == null || !Number.isFinite(Number(v))) return null;
  const f = 10 ** dec;
  return Math.round(Number(v) * f) / f;
};

const acotar = (v, min, max) => Math.max(min, Math.min(max, v));

const numValido = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Déficit de Presión de Vapor (VPD) en kPa mediante ecuación de Tetens.
 */
export function calcularVpdKpa(tempC, humPct) {
  const t = numValido(tempC);
  const hr = numValido(humPct);
  if (t === null || hr === null) return null;
  const vpSat = 0.61078 * Math.exp((17.27 * t) / (t + 237.3));
  const vpd = vpSat * (1 - acotar(hr, 0, 100) / 100);
  return redondear(Math.max(0, vpd), 2);
}

/**
 * Regresión lineal por mínimos cuadrados ordinarios sobre pares { tHoras, y }.
 * Devuelve pendiente (unidades/hora), ordenada al origen y coeficiente R² en [0, 1].
 */
export function regresionLineal(puntos) {
  if (!Array.isArray(puntos) || puntos.length < 3) return null;
  const n = puntos.length;
  let sumX = 0;
  let sumY = 0;
  for (const p of puntos) {
    sumX += p.tHoras;
    sumY += p.y;
  }
  const mediaX = sumX / n;
  const mediaY = sumY / n;

  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of puntos) {
    const dx = p.tHoras - mediaX;
    const dy = p.y - mediaY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx <= 1e-9) return null;

  const pendiente = sxy / sxx;
  const intercepto = mediaY - pendiente * mediaX;
  const r2 = syy <= 1e-9 ? 1 : acotar((sxy * sxy) / (sxx * syy), 0, 1);

  return {
    pendiente,
    intercepto,
    r2: redondear(r2, 3),
    spanHoras: puntos[n - 1].tHoras - puntos[0].tHoras,
  };
}

function promedioSueloFila(f) {
  const vals = [f.humedad_suelo_1_pct, f.humedad_suelo_2_pct, f.humedad_suelo_3_pct]
    .map(numValido)
    .filter((v) => v !== null);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
}

/**
 * Detecta anomalías espaciales, hidráulicas, estadísticas y de hardware sobre v_dataset_ia.
 * @param {object} params
 * @param {Array<object>} params.filas Filas ordenadas cronológicamente (vieja -> nueva).
 * @param {boolean} [params.huboRiegoReciente=false] Si existió un comando ENCENDER en la ventana.
 */
export function detectarAnomalias({ filas = [], huboRiegoReciente = false } = {}) {
  if (!filas.length) return [];
  const anomalias = [];
  const ultima = filas[filas.length - 1];

  // 1. Desbalance espacial entre las 3 zonas de humedad de sustrato (>= 25 % de diferencia)
  const zonas = [
    { zona: 1, valor: numValido(ultima.humedad_suelo_1_pct) },
    { zona: 2, valor: numValido(ultima.humedad_suelo_2_pct) },
    { zona: 3, valor: numValido(ultima.humedad_suelo_3_pct) },
  ].filter((z) => z.valor !== null);

  if (zonas.length >= 2) {
    const valores = zonas.map((z) => z.valor);
    const maxZ = Math.max(...valores);
    const minZ = Math.min(...valores);
    const brecha = redondear(maxZ - minZ, 2);
    if (brecha >= 25.0) {
      const zonaSeca = zonas.find((z) => z.valor === minZ)?.zona;
      const zonaHumeda = zonas.find((z) => z.valor === maxZ)?.zona;
      anomalias.push({
        variableCodigo: 'humedad_suelo',
        valor: brecha,
        confianza: redondear(acotar(0.7 + (brecha - 25) / 80, 0.7, 0.98), 3),
        detalle: {
          codigo: 'DESBALANCE_ZONAS_SUELO',
          brecha_pct: brecha,
          zona_min: zonaSeca,
          zona_max: zonaHumeda,
          zonas,
          texto: `Desbalance de humedad entre Zona ${zonaHumeda} (${maxZ}%) y Zona ${zonaSeca} (${minZ}%): revisar posible gotero obstruido o sonda mal insertada.`,
        },
      });
    }
  }

  // 2. Caída de nivel de tanque >= 10 % sin comandos de riego recientes (posible fuga)
  const tanques = filas.map((f) => numValido(f.nivel_tanque_pct)).filter((v) => v !== null);
  if (tanques.length >= 2 && !huboRiegoReciente) {
    const caida = redondear(tanques[0] - tanques[tanques.length - 1], 2);
    if (caida >= 10.0) {
      anomalias.push({
        variableCodigo: 'nivel_tanque',
        valor: caida,
        confianza: redondear(acotar(0.75 + (caida - 10) / 100, 0.75, 0.96), 3),
        detalle: {
          codigo: 'POSIBLE_FUGA_TANQUE',
          nivel_inicial_pct: tanques[0],
          nivel_actual_pct: tanques[tanques.length - 1],
          caida_pct: caida,
          texto: `El tanque descendió ${caida}% (${tanques[0]}% -> ${tanques[tanques.length - 1]}%) sin riego registrado: verificar fugas en mangueras o tanque.`,
        },
      });
    }
  }

  // 3. Salto estadístico abrupto (Z-score >= 3) en temperatura del aire
  const serieTemp = filas.map((f) => numValido(f.temp_aire_c)).filter((v) => v !== null);
  if (serieTemp.length >= 6) {
    const previas = serieTemp.slice(0, -1);
    const actual = serieTemp[serieTemp.length - 1];
    const media = previas.reduce((a, b) => a + b, 0) / previas.length;
    const varianza = previas.reduce((acc, v) => acc + (v - media) ** 2, 0) / previas.length;
    const sigma = Math.max(0.5, Math.sqrt(varianza));
    const salto = Math.abs(actual - media);
    const zScore = salto / sigma;
    if (zScore >= 3.0 && salto >= 4.0) {
      anomalias.push({
        variableCodigo: 'temperatura_aire',
        valor: redondear(actual, 2),
        confianza: redondear(acotar(0.65 + (zScore - 3) * 0.08, 0.65, 0.97), 3),
        detalle: {
          codigo: 'SALTO_ATIPICO_TEMPERATURA',
          media_previa_c: redondear(media, 2),
          valor_actual_c: redondear(actual, 2),
          z_score: redondear(zScore, 2),
          texto: `Cambio brusco de temperatura del aire (${redondear(media, 1)}°C -> ${redondear(actual, 1)}°C, z=${redondear(zScore, 1)}).`,
        },
      });
    }
  }

  // 4. Tasa elevada de fallas de hardware en la ventana (>= 40 % con al menos 3 paquetes)
  if (filas.length >= 3) {
    const conFalla = filas.filter((f) => f.hubo_falla_hw === true).length;
    const tasa = conFalla / filas.length;
    if (tasa >= 0.4) {
      anomalias.push({
        variableCodigo: null,
        valor: redondear(tasa * 100, 2),
        confianza: 0.9,
        detalle: {
          codigo: 'INTERMITENCIA_HARDWARE',
          paquetes_con_falla: conFalla,
          total_paquetes: filas.length,
          tasa_pct: redondear(tasa * 100, 1),
          texto: `Se detectaron fallas de lectura en ${conFalla} de ${filas.length} paquetes recientes (${redondear(tasa * 100, 0)}%): revisar cableado y alimentación de sensores.`,
        },
      });
    }
  }

  return anomalias;
}

/**
 * Pronostica la humedad promedio de sustrato a +1 hora mediante regresión lineal.
 */
export function generarPronosticoSuelo({ filas = [], ahora = new Date() } = {}) {
  const serie = filas
    .map((f) => ({ ms: new Date(f.tomado_en).getTime(), y: promedioSueloFila(f) }))
    .filter((p) => Number.isFinite(p.ms) && p.y !== null);

  if (serie.length < 3) return null;
  const t0 = serie[0].ms;
  const spanMs = serie[serie.length - 1].ms - t0;
  if (spanMs < 60_000) return null; // requiere al menos 1 minuto de ventana temporal

  const puntos = serie.map((p) => ({ tHoras: (p.ms - t0) / 3_600_000, y: p.y }));
  const reg = regresionLineal(puntos);
  if (!reg) return null;

  // Acotar pendiente extrapolada a rangos físicamente plausibles (-25 %/h a +50 %/h)
  const pendienteAcotada = acotar(reg.pendiente, -25, 50);
  const ultimo = puntos[puntos.length - 1];
  const proyectado1h = acotar(ultimo.y + pendienteAcotada * 1.0, 0, 100);

  // Ponderar confianza por R² y por duración de la ventana (óptima >= 15 min)
  const factorVentana = acotar(reg.spanHoras / 0.25, 0.25, 1.0);
  const confianza = redondear(acotar(0.3 + 0.65 * reg.r2 * factorVentana, 0.2, 0.95), 3);

  let horasHastaRiego = null;
  if (ultimo.y > 35.0 && pendienteAcotada < -0.3) {
    horasHastaRiego = redondear((ultimo.y - 35.0) / Math.abs(pendienteAcotada), 1);
  }

  const ahoraDate = ahora instanceof Date ? ahora : new Date(ahora);
  return {
    variableCodigo: 'humedad_suelo',
    objetivoEn: new Date(ahoraDate.getTime() + 3_600_000).toISOString(),
    valor: redondear(proyectado1h, 2),
    actual: redondear(ultimo.y, 1),
    pendienteHora: redondear(pendienteAcotada, 2),
    horasHastaRiego,
    confianza,
    r2: reg.r2,
  };
}

/**
 * Construye una recomendación agronómica legible (consumida por GET /actuadores en detalle.texto).
 */
export function construirRecomendacion({ filas = [], pronostico = null, anomalias = [] } = {}) {
  if (!filas.length) return null;
  const u = filas[filas.length - 1];
  const tempAire = numValido(u.temp_aire_c);
  const humAire = numValido(u.humedad_aire_pct);
  const tempSuelo = numValido(u.temp_suelo_c);
  const nivelTanque = numValido(u.nivel_tanque_pct);
  const sueloProm = redondear(promedioSueloFila(u), 1);
  const vpd = calcularVpdKpa(tempAire, humAire);

  const mensajes = [];
  let confianza = 0.85;

  // Prioridad informativa 1: Nivel de tanque preventivo o crítico
  if (nivelTanque !== null && nivelTanque <= 15) {
    mensajes.push(`Tanque en nivel crítico (${nivelTanque}%): rellenar de inmediato para liberar el bloqueo de seguridad de la bomba.`);
    confianza = 0.95;
  } else if (nivelTanque !== null && nivelTanque <= 30) {
    mensajes.push(`Nivel de tanque preventivo (${nivelTanque}%): programar recarga pronto antes del umbral de corte (15%).`);
  }

  // Prioridad informativa 2: Clima y VPD en albahaca
  if (humAire !== null && humAire > 85) {
    mensajes.push(`Riesgo fúngico alto por humedad relativa (${humAire}% > 85%): ventilar manualmente; el riego automático permanece inhibido.`);
    confianza = 0.92;
  } else if (tempAire !== null && tempAire > 30) {
    mensajes.push(`Estrés térmico (${tempAire}°C > 30°C${vpd !== null ? `, VPD ${vpd} kPa` : ''}): favorecer ventilación pasiva y sombreo.`);
  } else if (tempAire !== null && tempAire < 10) {
    mensajes.push(`Alerta de frío (${tempAire}°C < 10°C): resguardar el follaje de necrosis térmica; riego inhibido.`);
  } else if (vpd !== null && vpd > 1.6) {
    mensajes.push(`Demanda evaporativa elevada (VPD ${vpd} kPa): vigilar hidratación de la albahaca.`);
  }

  // Prioridad informativa 3: Anomalía destacada
  if (anomalias.length > 0 && mensajes.length < 2) {
    mensajes.push(anomalias[0].detalle.texto);
  }

  // Prioridad informativa 4: Pronóstico de sustrato o estado óptimo
  if (mensajes.length === 0) {
    if (pronostico?.horasHastaRiego != null && pronostico.horasHastaRiego <= 12) {
      mensajes.push(
        `Sustrato en ${sueloProm}% con secado de ${pronostico.pendienteHora}%/h: se estima próximo riego automático (<35%) en ~${pronostico.horasHastaRiego} h.`,
      );
      confianza = pronostico.confianza;
    } else if (sueloProm !== null && sueloProm < 35) {
      mensajes.push(`Sustrato seco (${sueloProm}% < 35%): requiere ciclo de riego controlado.`);
    } else {
      mensajes.push(
        `Microclima estable para albahaca${sueloProm !== null ? ` (sustrato ${sueloProm}%` : ''}${vpd !== null ? `, VPD ${vpd} kPa)` : sueloProm !== null ? ')' : ''}. Mantener monitoreo rutinario.`,
      );
    }
  }

  const texto = mensajes.join(' ');

  return {
    confianza,
    valor: sueloProm ?? tempAire ?? null,
    detalle: {
      texto,
      vpd_kpa: vpd,
      temp_aire_c: tempAire,
      humedad_aire_pct: humAire,
      temp_suelo_c: tempSuelo,
      humedad_suelo_prom_pct: sueloProm,
      nivel_tanque_pct: nivelTanque,
      pendiente_suelo_pct_h: pronostico?.pendienteHora ?? null,
      horas_hasta_riego: pronostico?.horasHastaRiego ?? null,
      anomalias_detectadas: anomalias.map((a) => a.detalle.codigo),
    },
  };
}

/**
 * Ejecuta una corrida del asesor sobre PostgreSQL local y persiste resultados en inv.prediccion_ia.
 * Garantía: solo hace SELECT y INSERT INTO inv.prediccion_ia; jamás inserta comandos ni modifica actuadores.
 */
export async function ejecutarAsesorIa(
  pool,
  config,
  { ventanaMinutos = 180, limiteFilas = 240, ahora = new Date(), log = console.log } = {},
) {
  const aviso = (t) => log(`[${hora()}][ia-asesor] ${t}`);
  const ahoraDate = ahora instanceof Date ? ahora : new Date(ahora);
  const desdeIso = new Date(ahoraDate.getTime() - ventanaMinutos * 60_000).toISOString();

  const [nodoRes, varsRes, datasetRes] = await Promise.all([
    pool.query('SELECT id, codigo FROM inv.nodo WHERE codigo = $1 AND activo', [config.nodoCodigo]),
    pool.query('SELECT id, codigo FROM inv.variable'),
    pool.query(
      `SELECT *
         FROM (
           SELECT *
             FROM inv.v_dataset_ia
            WHERE nodo = $1
              AND tomado_en >= $2
            ORDER BY tomado_en DESC
            LIMIT $3
         ) sub
        ORDER BY tomado_en ASC`,
      [config.nodoCodigo, desdeIso, limiteFilas],
    ),
  ]);

  const nodo = nodoRes.rows[0];
  if (!nodo) throw new Error(`Nodo no encontrado o inactivo: ${config.nodoCodigo}`);

  const filas = datasetRes.rows;
  if (filas.length === 0) {
    aviso('sin lecturas recientes en inv.v_dataset_ia; no se generaron predicciones');
    return { insertadas: 0, anomalias: [], pronostico: null, recomendacion: null };
  }

  const { rows: [riegoRow] } = await pool.query(
    `SELECT exists(
       SELECT 1
         FROM inv.comando_actuador c
         JOIN inv.actuador a ON a.id = c.actuador_id
        WHERE a.nodo_id = $1
          AND c.accion = 'ENCENDER'
          AND c.estado = 'CONFIRMADO'
          AND c.creado_en >= $2
     ) AS hubo_riego`,
    [nodo.id, filas[0].tomado_en],
  );

  const varIdPorCodigo = new Map(varsRes.rows.map((v) => [v.codigo, v.id]));
  const anomalias = detectarAnomalias({ filas, huboRiegoReciente: Boolean(riegoRow?.hubo_riego) });
  const pronostico = generarPronosticoSuelo({ filas, ahora: ahoraDate });
  const recomendacion = construirRecomendacion({ filas, pronostico, anomalias });

  let insertadas = 0;

  for (const a of anomalias) {
    const varId = a.variableCodigo ? (varIdPorCodigo.get(a.variableCodigo) ?? null) : null;
    await pool.query(
      `INSERT INTO inv.prediccion_ia (nodo_id, variable_id, modelo, tipo, generado_en, valor, confianza, detalle)
       VALUES ($1, $2, $3, 'ANOMALIA', $4, $5, $6, $7::jsonb)`,
      [nodo.id, varId, MODELO_ASESOR, ahoraDate.toISOString(), a.valor, a.confianza, JSON.stringify(a.detalle)],
    );
    insertadas++;
    aviso(`ANOMALIA registrada (${a.detalle.codigo}): ${a.detalle.texto}`);
  }

  if (pronostico) {
    const varId = varIdPorCodigo.get(pronostico.variableCodigo) ?? null;
    await pool.query(
      `INSERT INTO inv.prediccion_ia (nodo_id, variable_id, modelo, tipo, generado_en, objetivo_en, valor, confianza, detalle)
       VALUES ($1, $2, $3, 'PRONOSTICO', $4, $5, $6, $7, $8::jsonb)`,
      [
        nodo.id,
        varId,
        MODELO_ASESOR,
        ahoraDate.toISOString(),
        pronostico.objetivoEn,
        pronostico.valor,
        pronostico.confianza,
        JSON.stringify({
          actual_pct: pronostico.actual,
          pendiente_pct_h: pronostico.pendienteHora,
          horas_hasta_riego: pronostico.horasHastaRiego,
          r2: pronostico.r2,
        }),
      ],
    );
    insertadas++;
    aviso(`PRONOSTICO +1h humedad_suelo=${pronostico.valor}% (pendiente=${pronostico.pendienteHora}%/h, conf=${pronostico.confianza})`);
  }

  if (recomendacion) {
    const varId = varIdPorCodigo.get('humedad_suelo') ?? null;
    await pool.query(
      `INSERT INTO inv.prediccion_ia (nodo_id, variable_id, modelo, tipo, generado_en, valor, confianza, detalle)
       VALUES ($1, $2, $3, 'RECOMENDACION', $4, $5, $6, $7::jsonb)`,
      [
        nodo.id,
        varId,
        MODELO_ASESOR,
        ahoraDate.toISOString(),
        recomendacion.valor,
        recomendacion.confianza,
        JSON.stringify(recomendacion.detalle),
      ],
    );
    insertadas++;
    aviso(`RECOMENDACION registrada: "${recomendacion.detalle.texto}"`);
  }

  return { insertadas, anomalias, pronostico, recomendacion };
}

const esPrincipal = process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();
if (esPrincipal) {
  const cfg = cargarConfig();
  console.log(`Ejecutando asesor IA en ${redactarUrl(cfg.databaseUrl)}...`);
  const pool = crearPool(cfg.databaseUrl);
  try {
    const res = await ejecutarAsesorIa(pool, cfg);
    console.log(`Corrida finalizada (${res.insertadas} fila(s) insertadas en inv.prediccion_ia).`);
  } catch (err) {
    console.error(`ERROR en asesor IA: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
