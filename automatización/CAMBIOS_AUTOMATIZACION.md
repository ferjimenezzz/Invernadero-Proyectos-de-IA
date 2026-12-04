# Bitácora y Documentación Técnica de Automatización — Invernadero de Albahaca

Documento maestro con **todos los cambios, decisiones técnicas, arquitectura, contratos y pruebas** realizados hasta el cierre del **Paso 5** sobre el proyecto `Invernadero-Proyectos-de-IA`.

---

## 1. Resumen Ejecutivo del Avance

| Paso | Nombre | Estado | Verificación |
|---|---|---|---|
| **Paso 1** | Base de Datos Local (PostgreSQL 18) | Completado | `npm run test:bd` (6 archivos SQL en `PASS`) y `npm test` en `backend/` (`38/38`) |
| **Paso 2** | Estructura y Entorno `automatización/` | Completado | `npm install`, `npm run check` y `npm test` (`4/4`) |
| **Paso 3** | Carga Agronómica (`inv.umbral`, `GPIO 27`, reglas) | Completado | `npm run seed:agronomia` (idempotente, doble corrida) + `npm run check` |
| **Paso 4** | Motor de Reglas + Puente Local + Gemelo ESP32 | Completado | `npm test` en `automatización/` (`17/17`: unitarias + E2E con broker Aedes y PostgreSQL 18) |
| **Paso 5** | Firmware `main.cpp` (Comandos + Candados + Compilación) | Completado | PlatformIO 6.2.0 `SUCCESS` (`RAM 15.9%`, `Flash 84.1%`) + `17/17` auto + `38/38` backend |
| **Paso 6** | Módulo Asesor Ligero en `inv.prediccion_ia` ([PASO_6_IA_ASESORA.md](PASO_6_IA_ASESORA.md)) | Completado | `npm run ia` + `npm test` en `automatización/` (`21/21` en 5 suites) |

---

## 2. Arquitectura Implementada (Modo Local 100 % Funcional)

```mermaid
flowchart LR
    ESP["ESP32 Físico (main.cpp)<br/>o Gemelo Virtual (simulador_esp32.js)"]
    BRK["Broker MQTT<br/>(Aedes local :1883 o EMQX :8883)"]
    PUE["Puente Local (src/puente.js)<br/>Ingesta + Despacho + Expiración"]
    DB[("PostgreSQL 18 Local<br/>Esquema inv (invernadero_test)")]
    MOT["Motor de Reglas (src/motor.js)<br/>Evaluador P1..P4 + Clima"]

    ESP -- "TOPIC_TELEMETRIA (cada 15 s)" --> BRK
    ESP -- "TOPIC_CONFIRMACION / TOPIC_ESTADO" --> BRK
    BRK --> PUE
    PUE -- "inv.fn_ingestar_paquete()<br/>+ pg_notify('canal_telemetria')" --> DB
    DB -- "LISTEN canal_telemetria / canal_alertas<br/>+ polling 3 s" --> MOT
    MOT -- "INSERT inv.comando_actuador (REGLA)<br/>+ inv.alerta (clima)" --> DB
    DB -- "LISTEN canal_comandos<br/>+ polling 3 s" --> PUE
    PUE -- "TOPIC_COMANDOS (JSON)" --> BRK
    BRK --> ESP
```

---

## 3. Detalle Completo por Paso y Archivos Creados / Modificados

### Paso 1 — Preparación y Validación de Base de Datos Local (`backend/`)
- **Dependencias instaladas:** `npm install` en `backend/` (122 paquetes).
- **Configuración local:** Creación de `backend/.env` (ignorado por `.gitignore`) con `LOCAL_DB_URL` apuntando al servicio local `postgresql-x64-18` (`localhost:5432`).
- **Validación ejecutada:**
  - `npm run test:bd`: recreó `invernadero_test` e instaló sin errores `stub_supabase.sql`, `invernadero_bd.sql` (18 tablas, 6 vistas, funciones y triggers), `supabase.sql` (grants y políticas RLS), y aprobó `pruebas_restricciones.sql`, `pruebas_ingesta.sql` y `pruebas_rls.sql`.
  - `npm test`: `38/38` pruebas unitarias del backend en verde.

---

### Paso 2 — Inicialización del Módulo `automatización/`
Se construyó desde cero el paquete Node.js ESM (`engines >= 22`) dentro de `automatización/`:

1. **`automatización/package.json`**:
   - Dependencias de producción: `pg` (`^8.16.3`) y `mqtt` (`^5.16.1`).
   - Dependencia de desarrollo: `aedes` (`^1.2.0`) para pruebas E2E autocontenidas en memoria.
   - Scripts: `check`, `seed:agronomia`, `start`, `puente`, `motor`, `simulador`, `test`.
2. **`automatización/.gitignore` y `automatización/.env.example`**:
   - Ignora `node_modules/`, `.env`, `*.log`, `*.tmp`.
   - Documenta `DATABASE_URL`, `DB_NAME`, `MQTT_URL`, los 4 topics del ESP32 (`telemetria`, `estado`, `comandos`, `confirmacion`), `NODO_CODIGO`, `EVAL_INTERVAL_MS` (`3000` ms) y `CMD_TIMEOUT_MS` (`15000` ms).
3. **`automatización/src/config.js`**:
   - Carga `automatización/.env` con `process.loadEnvFile`.
   - `resolverDatabaseUrl()`: usa `DATABASE_URL` si existe; si no, reutiliza de forma segura `LOCAL_DB_URL` desde `../backend/.env` apuntando a `DB_NAME` (`invernadero_test`).
   - `redactarUrl()`: enmascara contraseñas (`***`) antes de cualquier impresión en consola.
4. **`automatización/src/db.js` y `automatización/src/check.js`**:
   - Pool de conexiones `pg` y diagnóstico completo (`npm run check`) que verifica la existencia del esquema `inv` y lista conteos, nodo, actuadores, umbrales y reglas.
5. **`automatización/test/config.test.js`**:
   - 4 pruebas unitarias validando resolución de URLs, redacción de credenciales y valores por omisión.

---

### Paso 3 — Carga Agronómica en Base de Datos
Archivos creados: **`automatización/sql/01_carga_agronomica.sql`** y **`automatización/src/seed.js`** (`npm run seed:agronomia`).

El script SQL es **100 % transaccional e idempotente** (puede correrse múltiples veces sin duplicar reglas ni romper llaves foráneas):

1. **Actuador y Nodo:**
   - Actualiza `inv.actuador` (`bomba_riego`) con `pin = 'GPIO 27'`.
   - Actualiza `inv.nodo` (`invernadero_albahaca_01`) con:
     - `topic_telemetria = 'invernadero/albahaca/invernadero_albahaca_01/telemetria'`
     - `topic_comandos = 'invernadero/albahaca/invernadero_albahaca_01/comandos'`
     - `intervalo_ms = 15000` *(alineado con `INTERVALO_ENVIO = 15000UL` del firmware ESP32 para evitar falsos desconectados en `inv.v_estado_nodo`)*.

2. **Nuevos estados catalogados en `inv.estado_sensor`:**
   - `ALERTA_FRIO_CRITICO` (`CRITICO`): aire `< 10.0 °C` o raíz `< 15.0 °C`.
   - `ALERTA_CALOR_EXTREMO` (`CRITICO`): aire `> 30.0 °C`.
   - `ALERTA_AMBIENTE_SECO` (`ALERTA`): humedad relativa `< 50.0 %`.
   - `ALERTA_HUMEDAD_ALTA_HONGOS` (`CRITICO`): humedad relativa `> 85.0 %`.
   - `FALLA_SENSOR` (`ERROR_HW`): falla o desconexión total en sensores críticos.

3. **Matriz de Umbrales en `inv.umbral` (`cultivo = 'albahaca'`):**

   | Variable | `min_critico` | `min_optimo` | `max_optimo` | `max_critico` | Unidad |
   |---|---:|---:|---:|---:|---|
   | `temperatura_aire` | `10.00` | `18.00` | `25.00` | `30.00` | `°C` |
   | `humedad_aire` | `NULL` | `50.00` | `70.00` | `85.00` | `%` |
   | `humedad_suelo` | `NULL` | `35.00` | `75.00` | `NULL` | `%` |
   | `temperatura_suelo` | `NULL` | `15.00` | `28.00` | `NULL` | `°C` |
   | `iluminancia` | `NULL` | `2000.00` | `15000.00` | `NULL` | `lx` |
   | `nivel_tanque` | `15.00` | `NULL` | `NULL` | `NULL` | `%` |

4. **Jerarquía de 7 Reglas en `inv.regla_automatizacion` (sobre `bomba_riego`):**

   | Prioridad | Estado Disparador | Acción | `duracion_s` | `espera_s` | Propósito |
   |---:|---|---|---:|---:|---|
   | **1** | `ALERTA_BOMBA_EN_SECO` | `APAGAR` | `NULL` | `0` | Corte inmediato si tanque `<= 15 %` (incluso en `MANUAL`) |
   | **1** | `ERROR_ULTRASONICO` | `APAGAR` | `NULL` | `0` | Corte inmediato si falla HC-SR04 (incluso en `MANUAL`) |
   | **1** | `FALLA_SENSOR` | `APAGAR` | `NULL` | `0` | Corte si fallan todos los sensores de suelo |
   | **2** | `PELIGRO_INUNDACION` | `APAGAR` | `NULL` | `0` | Corte si algún sensor `> 75 %` + histéresis hasta `< 70 %` |
   | **3** | `ALERTA_FRIO_CRITICO` | `APAGAR` | `NULL` | `0` | Bloquea riego automático si aire `< 10 °C` o raíz `< 15 °C` |
   | **3** | `ALERTA_HUMEDAD_ALTA_HONGOS` | `APAGAR` | `NULL` | `0` | Inhibe riego automático si HR `> 85 %` |
   | **4** | `RIEGO_NECESARIO` | `ENCENDER` | `10` | `300` | Riego normal si algún sensor válido `< 35 %` en modo `AUTOMATICO` |

---

### Paso 4 — Motor de Reglas, Puente Local y Gemelo Virtual del ESP32

1. **`automatización/src/evaluador.js`** *(Lógica pura sin red ni BD)*:
   - `evaluarClima()`: evalúa `temperatura_aire`, `humedad_aire` y `temperatura_suelo` verificando validez y frescura temporal (`60 s`).
   - `evaluarReglas()`: implementa la jerarquía estricta **P1 → P4**, histéresis de inundación (`> 75 %` activa bloqueo; se libera únicamente cuando todos los sensores válidos bajan de `< 70 %`), respeto de modo `MANUAL` en P3/P4 (forzando seguridad en P1/P2), y verificación de `espera_s` (`300 s` de cooldown).

2. **`automatización/src/puente.js`** *(Puente MQTT ↔ PostgreSQL 18 local)*:
   - Recibe `TOPIC_TELEMETRIA`, valida tamaño (`<= 16 KB`) y formato JSON (conservando evidencia truncada a 2000 caracteres si llega corrupto), invoca `inv.fn_ingestar_paquete()` y notifica `canal_telemetria`.
   - Escucha `LISTEN canal_comandos` + polling cada `3 s`, publica comandos `PENDIENTE` en `TOPIC_COMANDOS` y los marca `ENVIADO` (`enviado_en`).
   - Escucha `TOPIC_CONFIRMACION`:
     - `CONFIRMADO` (o `RECIBIDO_Y_EJECUTADO`) → actualiza comando a `CONFIRMADO` (disparando el trigger `tg_comando_confirmado` en PostgreSQL que actualiza `actuador.encendido`).
     - `FALLIDO` → marca el comando como `FALLIDO` registrando el motivo del rechazo.
     - `FINALIZADO` / `AUTO_APAGADO` / `APAGADO_SEGURIDAD` → sincroniza `inv.actuador.encendido = false`.
   - Expira comandos atorados en `PENDIENTE`/`ENVIADO` que superen `CMD_TIMEOUT_MS` (`15 s`) pasándolos a `FALLIDO`.

3. **`automatización/src/motor.js`** *(Servicio continuo del motor)*:
   - Reacciona en tiempo real a `LISTEN canal_telemetria` y `LISTEN canal_alertas` + polling de respaldo cada `3 s`.
   - Sincroniza apertura y cierre de alertas climáticas (`ALERTA_FRIO_CRITICO`, `ALERTA_CALOR_EXTREMO`, `ALERTA_AMBIENTE_SECO`, `ALERTA_HUMEDAD_ALTA_HONGOS`) en `inv.alerta`.
   - Cancela automáticamente comandos `ENCENDER` en estado `PENDIENTE`/`ENVIADO` cuando irrumpe una condición de bloqueo P1/P2/P3, e inserta comandos con `origen = 'REGLA'`.

4. **`automatización/src/simulador_esp32.js` y `automatización/src/index.js`**:
   - Gemelo virtual del ESP32 con 9 escenarios preconfigurados (`normal`, `seco`, `tanque_vacio`, `error_ultrasonico`, `inundacion`, `hongos`, `frio`, `calor`, `ambiente_seco`), candado físico local (`<= 15 %` o falla ultrasónica), apagado autónomo tras `duracion_s` e idempotencia ante duplicados QoS 1.
   - `index.js` (`npm start`) levanta puente + motor en un solo proceso con cierre limpio (`SIGINT`/`SIGTERM`).

5. **Pruebas (`automatización/test/evaluador.test.js` y `automatización/test/e2e.test.js`)**:
   - 8 pruebas unitarias del evaluador + 5 pruebas E2E completas levantando broker `aedes` en memoria + PostgreSQL 18 real (`17/17` en verde).

---

### Paso 5 — Actualización Segura del Firmware ESP32 (`sensores/Codigo Esp32/src/main.cpp`)

Se editó `main.cpp` siguiendo criterio de **mínima intervención** para no alterar nada que ya funcionaba:

1. **Qué NO se tocó (intacto al 100 %):**
   - Credenciales Wi-Fi y broker EMQX (`WiFiClientSecure` + `setInsecure()`, puerto `8883`).
   - Los 4 topics MQTT, LWT (`OFFLINE`/`ONLINE`), cola offline en RAM (`std::queue<String>`, 120 mensajes) e `INTERVALO_ENVIO = 15000UL`.
   - Pines, calibración, filtros EMA y lecturas de DHT22, BH1750, DS18B20, HC-SR04 y los 3 capacitivos.
   - Llaves exactas del JSON de telemetría (`humedad_relativa_pct`, `nivel_llenado_pct`, bloques `ambiente`, `luz`, `suelo_profundidad`, `tanque_agua`, `suelo_superficie` y `actuadores`).

2. **Qué se agregó / corrigió en `main.cpp`:**
   - **Protección de lógica inversa del relé (`GPIO 27`):** El hardware real activa la bomba con `LOW` y la apaga con `HIGH`. Se definieron `RELE_ON = LOW` y `RELE_OFF = HIGH` encapsulados únicamente en `bombaEncender()` y `bombaApagar(motivo)` (evitando que un `LOW` accidental encienda la bomba durante un bloqueo).
   - **Parseo y confirmación JSON con `ArduinoJson`:**
     - `procesarComandoEntrante()` valida JSON, verifica actuador `bomba_riego`, filtra duplicados QoS 1 (`ultimoIdProcesado`), ejecuta `APAGAR` o `ENCENDER` (acotando `duracion_s` a `1..3600 s`, por omisión `10 s`) y rechaza `ENCENDER` con `FALLIDO` si `tanqueBloqueado` está activo (`SIN_LECTURA_TANQUE`, `ERROR_ULTRASONICO` o `ALERTA_TANQUE_VACIO`).
     - `publicarConfirmacion()` serializa JSON válido en `TOPIC_CONFIRMACION` y se subió `client.setBufferSize` de `1024` a `1536` bytes.
   - **Temporizador autónomo no bloqueante (`millis()`):** `verificarTemporizadorBomba()` apaga la bomba al cumplirse `duracion_s` y publica `FINALIZADO` (llamado al inicio de `loop()` y dentro del bucle de espera de `conectarWiFi()`).
   - **Candado físico local de tanque:** `aplicarCandadoTanque()` corta inmediatamente la bomba y publica `APAGADO_SEGURIDAD` si falla el HC-SR04 o el nivel cae a `<= 15 %`. Además, arranca bloqueado (`SIN_LECTURA_TANQUE`) hasta obtener la primera medición válida del tanque.
   - **Eliminación de sobrescritura local:** Se retiró el bloque de auto-riego local dentro de `construirJSON()` que antes pisaba `PIN_RELEVADOR` cada 15 s.

3. **Verificación de compilación:**
   - Compilado con **PlatformIO Core 6.2.0** (`espressif32 @ 9.0.0`, placa `esp32doit-devkit-v1`):
     - Resultado: **`SUCCESS`** (0 errores, 0 warnings).
     - Uso de memoria: **RAM 15.9 %** (`52,068 / 327,680 bytes`), **Flash 84.1 %** (`1,102,124 / 1,310,720 bytes`).

---

## 4. Contrato MQTT Vigente de Comandos y Confirmaciones

### Comando (`TOPIC_COMANDOS` → ESP32)
```json
{
  "id": 12,
  "actuador": "bomba_riego",
  "accion": "ENCENDER",
  "duracion_s": 10
}
```
*(Para apagar: `"accion": "APAGAR"` sin `duracion_s`).*

### Confirmación (ESP32 → `TOPIC_CONFIRMACION`)
```json
{
  "nodo_id": "invernadero_albahaca_01",
  "id": 12,
  "actuador": "bomba_riego",
  "accion": "ENCENDER",
  "estado": "CONFIRMADO",
  "duracion_s": 10,
  "bomba_encendida": true
}
```
Estados posibles emitidos por el ESP32 / Gemelo Virtual:
- `CONFIRMADO`: orden ejecutada (o duplicado QoS 1 reconocido).
- `FALLIDO`: orden rechazada (`motivo`: `ALERTA_TANQUE_VACIO`, `ERROR_ULTRASONICO`, `SIN_LECTURA_TANQUE`, `JSON_INVALIDO`, `ACTUADOR_DESCONOCIDO`, `ACCION_DESCONOCIDA`).
- `FINALIZADO`: la bomba se apagó sola en el ESP32 al cumplirse `duracion_s`.
- `APAGADO_SEGURIDAD`: el candado local del ESP32 cortó la bomba por nivel de tanque `<= 15 %` o falla ultrasónica.

---

## 5. Cómo Ejecutar Todo el Entorno Local Hoy

En 3 terminales (con PostgreSQL 18 local activo):

```powershell
# Terminal 1: Broker MQTT local (puerto 1883)
cd backend
npm run broker

# Terminal 2: Puente MQTT <-> PostgreSQL + Motor de Reglas
cd automatización
npm run seed:agronomia
npm start

# Terminal 3: Gemelo virtual del ESP32 (ej. escenario sustrato seco)
cd automatización
npm run simulador -- --escenario seco --intervalo 5000
```
