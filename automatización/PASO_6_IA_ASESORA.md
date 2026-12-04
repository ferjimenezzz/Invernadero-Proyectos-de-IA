# Paso 6 · Módulo Asesor Ligero de Inteligencia Artificial (`src/asesor_ia.js`)

Documentación técnica detallada del **Paso 6** dentro de `automatización/`, diseñado para analizar series históricas limpias desde `inv.v_dataset_ia` y registrar diagnósticos preventivos (`ANOMALIA`, `PRONOSTICO` y `RECOMENDACION`) en `inv.prediccion_ia` **sin emitir jamás comandos directos sobre `bomba_riego`**.

---

## 1. Principio de Diseño y Candado de Seguridad

En sistemas ciberfísicos agrícolas, la actuación sobre hardware hídrico (`GPIO 27`) debe permanecer determinista y auditable:
- **El Motor de Reglas (`src/motor.js` + `src/evaluador.js`)** es el único componente autorizado en `automatización/` para escribir en `inv.comando_actuador` bajo la jerarquía estricta `P1 → P4`.
- **El Módulo Asesor de IA (`src/asesor_ia.js`)** opera **100 % en modo lectura + asesoría**:
  - **Lee:** `inv.nodo`, `inv.variable`, `inv.v_dataset_ia` y el historial confirmado de `inv.comando_actuador` (solo `SELECT`).
  - **Escribe:** únicamente en `inv.prediccion_ia` (`INSERT`).
  - **Garantía verificada por pruebas (`test/asesor_ia.test.js`):** tras cada corrida, `count(*) FROM inv.comando_actuador` y `inv.actuador.encendido` permanecen intactos.

---

## 2. Flujo de Datos e Integración con Backend y App Móvil

```mermaid
flowchart LR
    DS[("Vista inv.v_dataset_ia<br/>(1 fila limpia por paquete)")]
    CMD[("inv.comando_actuador<br/>(solo lectura: ¿hubo riego?)")]
    IA["Módulo Asesor IA<br/>(src/asesor_ia.js)"]
    PRED[("Tabla inv.prediccion_ia<br/>ANOMALIA · PRONOSTICO · RECOMENDACION")]
    API["Backend Express :3000<br/>GET /actuadores (datos.js + formato.js)"]
    APP["App Móvil Expo<br/>Tarjeta 'Recomendación de IA'"]

    DS --> IA
    CMD --> IA
    IA -- "INSERT (modelo = asesor-agronomico-v1)" --> PRED
    PRED -- "Última fila tipo = 'RECOMENDACION'" --> API
    API -- "insight: { title, text: detalle.texto }" --> APP
```

### Compatibilidad directa con `backend/`
En `backend/src/api/datos.js` (`prediccion`) y `backend/src/api/formato.js` (`resumenActuadores`), el endpoint `GET /actuadores` consulta:
```sql
SELECT detalle, generado_en
  FROM inv.prediccion_ia
 WHERE tipo = 'RECOMENDACION'
 ORDER BY generado_en DESC
 LIMIT 1;
```
Y extrae `detalle.texto` (o `detalle.mensaje` / `detalle.recomendacion`). El módulo `asesor_ia.js` escribe exactamente esa estructura JSONB, activando automáticamente la tarjeta de recomendaciones en la app móvil sin modificar una sola línea del backend ni de la app.

---

## 3. Modelos Matemáticos y Reglas Analíticas Implementadas

### 3.1 Cálculo Biofísico de VPD (`calcularVpdKpa`)
Calcula el **Déficit de Presión de Vapor** en kiloPascales ($\text{kPa}$) a partir de `temp_aire_c` ($T$) y `humedad_aire_pct` ($HR$) mediante la ecuación de **Tetens** (idéntica a la usada en `backend/src/api/formato.js` y `app web/assets/js/app.js`):

$$VP_{\text{sat}} = 0.61078 \cdot \exp\left(\frac{17.27 \cdot T}{T + 237.3}\right)$$

$$VPD = \max\left(0,\ VP_{\text{sat}} \cdot \left(1 - \frac{HR}{100}\right)\right)$$

- Si $VPD > 1.6\text{ kPa}$, advierte demanda evaporativa elevada (transpiración acelerada en albahaca).

---

### 3.2 Pronóstico de Humedad de Sustrato a $+1\text{ h}$ (`generarPronosticoSuelo`)
Aplica **regresión lineal por mínimos cuadrados ordinarios (OLS)** sobre el promedio válido de las 3 sondas capacitivas (`humedad_suelo_1..3_pct`) en función del tiempo transcurrido en horas ($t$):

$$m = \frac{\sum (t_i - \bar{t})(y_i - \bar{y})}{\sum (t_i - \bar{t})^2}, \qquad b = \bar{y} - m\bar{t}, \qquad R^2 = \frac{\left[\sum (t_i - \bar{t})(y_i - \bar{y})\right]^2}{\sum (t_i - \bar{t})^2 \sum (y_i - \bar{y})^2}$$

- **Requisitos mínimos anti-ruido:** al menos **3 paquetes válidos** y una ventana temporal $\ge 60\text{ s}$.
- **Acotamiento físico:** la pendiente $m$ se limita a $[-25,\ +50]\text{ \%/h}$ y la humedad proyectada a $[0,\ 100]\text{ \%}$ para evitar extrapolaciones irreales en ventanas cortas.
- **Estimación de tiempo hasta el próximo riego (`horasHastaRiego`):** si la humedad actual $y_{\text{actual}} > 35\text{ \%}$ y la pendiente indica secado ($m < -0.3\text{ \%/h}$):
  $$t_{\text{riego}} = \frac{y_{\text{actual}} - 35.0}{|m|}\quad (\text{en horas})$$
- **Confianza (`0.20` a `0.95`):** pondera el ajuste $R^2$ junto con la amplitud temporal de la ventana observada (alcanza peso completo a partir de $\ge 15\text{ min}$).
- **Registro en BD:** inserta una fila `tipo = 'PRONOSTICO'`, `variable_id` de `humedad_suelo`, `objetivo_en = generado_en + 1 hour`, `valor` proyectado y `detalle` con `{ actual_pct, pendiente_pct_h, horas_hasta_riego, r2 }`.

---

### 3.3 Detección Preventiva de Anomalías (`detectarAnomalias`)
Evalúa 4 familias de anomalías operativas que un umbral individual fijo no detecta por sí solo:

| Código en `detalle.codigo` | Variable Asociada | Condición de Disparo | Diagnóstico Operativo |
|---|---|---|---|
| `DESBALANCE_ZONAS_SUELO` | `humedad_suelo` | $\max(\text{Zona}_{1..3}) - \min(\text{Zona}_{1..3}) \ge 25.0\text{ \%}$ en la última lectura | Posible gotero obstruido en la zona seca o sonda capacitiva desplazada. |
| `POSIBLE_FUGA_TANQUE` | `nivel_tanque` | Caída $\ge 10.0\text{ \%}$ entre el inicio y fin de la ventana **sin ningún comando `ENCENDER` confirmado** en ese lapso | Posible fuga en manguera, acople o depósito de agua. |
| `SALTO_ATIPICO_TEMPERATURA` | `temperatura_aire` | En $\ge 6$ muestras: $\|T_{\text{actual}} - \mu_{\text{previa}}\| \ge 4.0\text{ °C}$ y $z\text{-score} \ge 3.0$ (con piso $\sigma \ge 0.5\text{ °C}$) | Cambio térmico brusco o lectura espuria del DHT22. |
| `INTERMITENCIA_HARDWARE` | `NULL` (nodo general) | En $\ge 3$ paquetes: proporción de `hubo_falla_hw = true` $\ge 40\text{ \%}$ | Falso contacto en borneras, caída de tensión o cableado suelto. |

Cada anomalía detectada inserta una fila en `inv.prediccion_ia` con `tipo = 'ANOMALIA'`, `valor` numérico de la desviación, `confianza` calculada y `detalle` JSONB estructurado.

---

### 3.4 Síntesis de Recomendación Agronómica (`construirRecomendacion`)
Construye una única recomendación priorizada (`tipo = 'RECOMENDACION'`) combinando estado hidráulico, microclima, anomalías y pronóstico:
1. **Nivel de tanque:** alerta inmediata si `<= 15 %` o aviso preventivo de recarga si `16 % – 30 %`.
2. **Estrés climático / riesgo fúngico:** humedad `> 85 %` (hongos), calor `> 30 °C`, frío `< 10 °C` o `VPD > 1.6 kPa`.
3. **Anomalía prioritaria:** incluye la descripción de la anomalía más relevante detectada en la ventana.
4. **Pronóstico de riego o estabilidad:** informa en cuántas horas se estima el siguiente riego automático (`< 35 %`) según la pendiente de secado, o confirma microclima estable con valores actuales de sustrato y VPD.

Ejemplo real de `detalle` guardado en `inv.prediccion_ia`:
```json
{
  "texto": "Sustrato en 45% con secado de -5%/h: se estima próximo riego automático (<35%) en ~2 h.",
  "vpd_kpa": 1.18,
  "temp_aire_c": 23,
  "humedad_aire_pct": 58,
  "temp_suelo_c": 21,
  "humedad_suelo_prom_pct": 45,
  "nivel_tanque_pct": 75,
  "pendiente_suelo_pct_h": -5,
  "horas_hasta_riego": 2,
  "anomalias_detectadas": []
}
```

---

## 4. Modos de Ejecución y Configuración

1. **Ejecución bajo demanda:**
   ```powershell
   cd automatización
   npm run ia
   ```
   Analiza las últimas 3 horas (`ventanaMinutos = 180`, hasta `240` paquetes) en PostgreSQL local e imprime en consola las anomalías, el pronóstico `+1h` y la recomendación generada.

2. **Ejecución periódica integrada en `npm start` (`src/index.js`):**
   - Controlada por la variable `IA_INTERVAL_MS` (por omisión `300000` ms = cada **5 minutos**).
   - Si se define `IA_INTERVAL_MS=0` en `automatización/.env`, el asesor periódico queda desactivado y solo corre manualmente con `npm run ia`.

---

## 5. Pruebas Automatizadas (`test/asesor_ia.test.js`)

Incluidas dentro de `npm test` (`21/21` pruebas totales en `automatización/`):
- **Suite unitaria pura:** valida exactitud de VPD (Tetens), regresión lineal OLS ($m$ y $R^2$), disparo de `DESBALANCE_ZONAS_SUELO`, `POSIBLE_FUGA_TANQUE` (y no-disparo cuando sí hubo riego confirmado), `SALTO_ATIPICO_TEMPERATURA`, pronóstico `+1h` y texto de recomendación.
- **Suite de integración con PostgreSQL 18 (`invernadero_test`):** ingesta 6 paquetes reales con `inv.fn_ingestar_paquete()`, ejecuta `ejecutarAsesorIa()`, comprueba las filas insertadas en `inv.prediccion_ia` (`ANOMALIA`, `PRONOSTICO`, `RECOMENDACION`) y verifica que `inv.comando_actuador` tenga **0 filas** y `bomba_riego` permanezca **apagada**.
