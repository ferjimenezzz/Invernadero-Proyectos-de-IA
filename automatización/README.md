# Automatización · Invernadero de Albahaca

Módulo local (Node.js ESM) conectado a **PostgreSQL 18 local** y al **broker MQTT local** para el motor de reglas agronómicas, puente de ingesta/despacho y gemelo virtual del ESP32.

## Estructura

```text
automatización/
├── sql/           Scripts SQL agronómicos (umbrales, reglas, pin de actuador)
├── src/           Configuración, cliente PostgreSQL, motor de reglas, puente MQTT y simulador ESP32
├── test/          Pruebas unitarias y de integración con node --test
├── .env.example   Variables de entorno
└── package.json
```

## Comandos disponibles

```bash
npm install
npm run check           # Valida conexión a PostgreSQL 18 local y resume los catálogos de inv.*
npm run seed:agronomia  # Carga umbrales de aire, estados, GPIO 27 y reglas priorizadas (idempotente)
npm start               # Arranca puente MQTT <-> PostgreSQL + motor de reglas en un proceso
npm run puente          # Solo puente MQTT <-> PostgreSQL (ingesta + despacho LISTEN/polling)
npm run motor           # Solo motor de reglas agronómicas
npm run ia              # Ejecuta una corrida del módulo asesor de IA (inv.v_dataset_ia -> inv.prediccion_ia)
npm run simulador -- --escenario seco --intervalo 15000 # Gemelo virtual ESP32
npm test                # Pruebas unitarias y E2E (con broker Aedes en memoria + PostgreSQL local)
```

## Contrato de comandos ESP32 (MQTT)

- **Comando (`TOPIC_COMANDOS` → ESP32):**
  ```json
  {
    "id": 12,
    "actuador": "bomba_riego",
    "accion": "ENCENDER",
    "duracion_s": 10
  }
  ```
  Para apagado inmediato: `{"id": 13, "actuador": "bomba_riego", "accion": "APAGAR"}`.

- **Confirmación (`ESP32` → `TOPIC_CONFIRMACION`):**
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
  Valores de `estado`: `CONFIRMADO`, `FALLIDO` (con `"motivo"` como `ALERTA_TANQUE_VACIO`, `ERROR_ULTRASONICO`, `SIN_LECTURA_TANQUE`), `FINALIZADO` (al cumplirse `duracion_s` en el ESP32) o `APAGADO_SEGURIDAD` (corte local por tanque `<= 15 %` o falla ultrasónica).
