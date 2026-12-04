// =========================================================================
// Firmware ESP32 · Invernadero de Albahaca
// - Riego controlado exclusivamente por comandos MQTT remotos (ArduinoJson).
// - Apagado autónomo no bloqueante mediante millis() según duracion_s.
// - Candado físico local por tanque vacío (<= 15 %) o falla de HC-SR04.
// - Relé de lógica inversa en GPIO 27: LOW = ENCENDIDO, HIGH = APAGADO.
// =========================================================================
#include <Arduino.h>
#include <Wire.h>
#include <BH1750.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <DHT.h>
#include <math.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <queue>

// ==========================================
// CONFIGURACIÓN DE RED Y MQTT
// ==========================================
const char* WIFI_SSID     = "UTEQ-Alumnos";
const char* WIFI_PASSWORD = "";

const char* MQTT_BROKER   = "b19ca3e7.ala.us-east-1.emqxsl.com";
const int   MQTT_PORT     = 8883;
const char* MQTT_USER     = "esp32_albahaca";
const char* MQTT_PASS     = "4lb4h4c4_67//";

const char* TOPIC_TELEMETRIA  = "invernadero/albahaca/invernadero_albahaca_01/telemetria";
const char* TOPIC_ESTADO      = "invernadero/albahaca/invernadero_albahaca_01/estado";
const char* TOPIC_COMANDOS    = "invernadero/albahaca/invernadero_albahaca_01/comandos";
const char* TOPIC_CONFIRMACION = "invernadero/albahaca/invernadero_albahaca_01/confirmacion";

WiFiClientSecure espClient;
PubSubClient client(espClient);

// ==========================================
// BÚFER OFFLINE (MEMORIA TEMPORAL)
// ==========================================
std::queue<String> colaMensajesOffline;
const size_t CAPACIDAD_MAX_COLA = 120;

unsigned long ultimoEnvio = 0;
const unsigned long INTERVALO_ENVIO = 15000UL; // 15 segundos

// ==========================================
// CONFIGURACIÓN DE PINES Y SENSORES (GUÍA DE YARA / BORNERAS)
// ==========================================
// DHT22 (Ambiente): pin digital asignado en bornera de la placa
#define DHTPIN 4
#define DHTTYPE DHT22
DHT dht(DHTPIN, DHTTYPE);

// Humedad de suelo capacitiva (ADC1: 32, 33, 34 -> seguros con WiFi activo)
const int PINES_SUELO[3] = {32, 33, 34};

// BH1750 (Luz - Bus I2C estándar)
const int SDA_PIN = 21;
const int SCL_PIN = 22;
BH1750 sensorLuz;
bool bh1750Iniciado = false;

// HC-SR04 (Nivel de agua)
const int TRIG_PIN = 19;
const int ECHO_PIN = 18;

// DS18B20 (Temperatura de suelo - OneWire con pull-up 4.7kΩ a 3.3V en placa)
const int ONE_WIRE_BUS = 5;
OneWire oneWire(ONE_WIRE_BUS);
DallasTemperature sensorTempSuelo(&oneWire);

// --- PIN ACTUADOR (BORNERA DE RELÉ / SISTEMA DE RIEGO) ---
const int PIN_RELEVADOR = 27;
const uint8_t RELE_ON   = LOW;   // Relé de lógica inversa: LOW activa la bomba
const uint8_t RELE_OFF  = HIGH;  // HIGH mantiene la bomba apagada

bool bombaEncendida = false;
const char* motivoBomba = "EN_ESPERA";
unsigned long inicioRiegoMs = 0;
unsigned long duracionRiegoMs = 0;
long comandoActivoId = -1;
long ultimoIdProcesado = -1;

bool tanqueBloqueado = true;
const char* motivoBloqueoTanque = "SIN_LECTURA_TANQUE";

const unsigned long DURACION_DEFECTO_S = 10UL;
const unsigned long DURACION_MAX_S     = 3600UL;

void bombaEncender() {
  digitalWrite(PIN_RELEVADOR, RELE_ON);
  bombaEncendida = true;
}

void bombaApagar(const char* motivo) {
  digitalWrite(PIN_RELEVADOR, RELE_OFF);
  bombaEncendida = false;
  duracionRiegoMs = 0;
  motivoBomba = motivo;
}

// Calibración
const int AIRE_CRUDO = 2450;
const int AGUA_CRUDO = 550;
const int ADC_MIN_VALIDO = 100;
const int ADC_MAX_VALIDO = 4000;

float humedad_filtrada[3] = {0, 0, 0};
bool filtroInicializado[3] = {false, false, false};
const float ALFA = 0.15f;

const float TEMP_OFFSET = 0.00f;
const float HUM_OFFSET = 0.00f;
const float DHT_TEMP_MIN = -40.0f;
const float DHT_TEMP_MAX = 80.0f;
const float DHT_HUM_MIN = 0.0f;
const float DHT_HUM_MAX = 100.0f;

const float DS_TEMP_MIN = -55.0f;
const float DS_TEMP_MAX = 125.0f;
const float DS_TEMP_AMBIGUA = 85.0f;
const float TOLERANCIA_85 = 0.01f;

const float TANQUE_VACIO_CM = 40.0f;
const float TANQUE_LLENO_CM = 5.0f;
const float HC_SR04_MIN_CM = 2.0f;
const float HC_SR04_MAX_CM = 400.0f;
const unsigned long TIMEOUT_ECO_US = 30000UL;

// ==========================================
// FUNCIONES DE CONECTIVIDAD DE COMANDOS Y CONFIRMACIÓN
// ==========================================
void publicarConfirmacion(long id, const char* accion, const char* estado, const char* motivo, long duracionS) {
  if (!client.connected()) {
    Serial.println("[MQTT] No conectado: no se pudo enviar confirmación al topic de confirmación.");
    return;
  }

  JsonDocument doc;
  doc["nodo_id"] = "invernadero_albahaca_01";
  if (id >= 0) {
    doc["id"] = id;
  }
  doc["actuador"] = "bomba_riego";
  doc["accion"] = accion;
  doc["estado"] = estado;
  if (motivo != nullptr && motivo[0] != '\0') {
    doc["motivo"] = motivo;
  }
  if (duracionS >= 0) {
    doc["duracion_s"] = duracionS;
  }
  doc["bomba_encendida"] = bombaEncendida;

  String confirmacion;
  serializeJson(doc, confirmacion);

  if (client.publish(TOPIC_CONFIRMACION, confirmacion.c_str())) {
    Serial.print("[MQTT] Confirmación enviada a ");
    Serial.print(TOPIC_CONFIRMACION);
    Serial.print(": ");
    Serial.println(confirmacion);
  } else {
    Serial.println("[MQTT] Error al publicar mensaje de confirmación.");
  }
}

void verificarTemporizadorBomba() {
  if (bombaEncendida && duracionRiegoMs > 0 && (millis() - inicioRiegoMs) >= duracionRiegoMs) {
    long idFinalizado = comandoActivoId;
    comandoActivoId = -1;
    bombaApagar("DURACION_COMPLETADA");
    Serial.println("[RIEGO] Temporizador cumplido: bomba apagada autónomamente.");
    publicarConfirmacion(idFinalizado, "APAGAR", "FINALIZADO", "DURACION_COMPLETADA", -1);
  }
}

void aplicarCandadoTanque() {
  if (tanqueBloqueado && bombaEncendida) {
    long idCortado = comandoActivoId;
    comandoActivoId = -1;
    bombaApagar(motivoBloqueoTanque);
    Serial.print("[SEGURIDAD] Candado local de tanque activado: ");
    Serial.println(motivoBloqueoTanque);
    publicarConfirmacion(idCortado, "APAGAR", "APAGADO_SEGURIDAD", motivoBloqueoTanque, -1);
  }
}

void procesarComandoEntrante(const String& payload) {
  Serial.print("[MQTT] Comando recibido en ");
  Serial.print(TOPIC_COMANDOS);
  Serial.print(": ");
  Serial.println(payload);

  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, payload);
  if (err) {
    publicarConfirmacion(-1, "", "FALLIDO", "JSON_INVALIDO", -1);
    return;
  }

  long id = doc["id"] | -1L;
  const char* actuador = doc["actuador"] | "bomba_riego";
  const char* accion = doc["accion"] | "";
  long dur = doc["duracion_s"] | 0L;

  if (strcmp(actuador, "bomba_riego") != 0) {
    publicarConfirmacion(id, accion, "FALLIDO", "ACTUADOR_DESCONOCIDO", -1);
    return;
  }

  if (id >= 0 && id == ultimoIdProcesado && (strcmp(accion, "ENCENDER") == 0 || strcmp(accion, "APAGAR") == 0)) {
    publicarConfirmacion(id, accion, "CONFIRMADO", nullptr, -1);
    return;
  }

  if (strcmp(accion, "APAGAR") == 0) {
    bombaApagar("COMANDO_REMOTO_APAGAR");
    comandoActivoId = -1;
    if (id >= 0) ultimoIdProcesado = id;
    publicarConfirmacion(id, "APAGAR", "CONFIRMADO", nullptr, -1);
    return;
  }

  if (strcmp(accion, "ENCENDER") == 0) {
    if (tanqueBloqueado) {
      bombaApagar(motivoBloqueoTanque);
      comandoActivoId = -1;
      publicarConfirmacion(id, "ENCENDER", "FALLIDO", motivoBloqueoTanque, -1);
      return;
    }

    if (dur <= 0) dur = (long)DURACION_DEFECTO_S;
    if ((unsigned long)dur > DURACION_MAX_S) dur = (long)DURACION_MAX_S;

    bombaEncender();
    motivoBomba = "COMANDO_REMOTO";
    inicioRiegoMs = millis();
    duracionRiegoMs = (unsigned long)dur * 1000UL;
    comandoActivoId = id;
    if (id >= 0) ultimoIdProcesado = id;

    publicarConfirmacion(id, "ENCENDER", "CONFIRMADO", nullptr, dur);
    return;
  }

  publicarConfirmacion(id, accion, "FALLIDO", "ACCION_DESCONOCIDA", -1);
}

void callbackMQTT(char* topic, byte* payload, unsigned int length) {
  String mensaje = "";
  mensaje.reserve(length);
  for (unsigned int i = 0; i < length; i++) {
    mensaje += (char)payload[i];
  }

  if (String(topic) == TOPIC_COMANDOS) {
    procesarComandoEntrante(mensaje);
  }
}

// ==========================================
// FUNCIONES AUXILIARES
// ==========================================
bool lecturaSueloValida(int valor) {
  return valor >= ADC_MIN_VALIDO && valor <= ADC_MAX_VALIDO;
}

int calcularHumedadSuelo(float valorFiltrado) {
  if (!isfinite(valorFiltrado)) return -1;
  float denominador = (float)(AIRE_CRUDO - AGUA_CRUDO);
  if (fabsf(denominador) < 0.0001f) return -1;
  float porcentaje = 100.0f * (AIRE_CRUDO - valorFiltrado) / denominador;
  if (porcentaje < 0.0f) porcentaje = 0.0f;
  if (porcentaje > 100.0f) porcentaje = 100.0f;
  return (int)(porcentaje + 0.5f);
}

// ==========================================
// GESTIÓN DE BÚFER OFFLINE
// ==========================================
void guardarEnBufer(const String& json) {
  if (colaMensajesOffline.size() >= CAPACIDAD_MAX_COLA) {
    colaMensajesOffline.pop();
    Serial.println("[BÚFER] Advertencia: Búfer lleno. Se descartó la lectura más antigua.");
  }
  colaMensajesOffline.push(json);
  Serial.print("[BÚFER] Lectura guardada offline. Mensajes acumulados en RAM: ");
  Serial.println(colaMensajesOffline.size());
}

void vaciarBuferOffline() {
  if (colaMensajesOffline.empty()) return;
  Serial.println("\n[BÚFER] Recomunicación establecida. Procesando cola...");
  while (!colaMensajesOffline.empty() && client.connected()) {
    String jsonPendiente = colaMensajesOffline.front();
    if (client.publish(TOPIC_TELEMETRIA, jsonPendiente.c_str())) {
      colaMensajesOffline.pop();
      delay(100);
    } else {
      break;
    }
  }
}

// ==========================================
// FUNCIONES DE CONEXIÓN
// ==========================================
void conectarWiFi() {
  if (WiFi.status() == WL_CONNECTED) return;
  Serial.print("Conectando a Wi-Fi: ");
  Serial.println(WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  int intentos = 0;
  while (WiFi.status() != WL_CONNECTED && intentos < 20) {
    delay(500);
    verificarTemporizadorBomba();
    Serial.print(".");
    intentos++;
  }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.println("\nWi-Fi Conectado.");
  } else {
    Serial.println("\n[RED] No se pudo conectar a Wi-Fi. Se operará en modo Offline.");
  }
}

void reconectarMQTT() {
  if (WiFi.status() != WL_CONNECTED) return;
  if (!client.connected()) {
    Serial.print("Intentando conexión MQTT a EMQX...");
    String clientId = "ESP32_Invernadero_" + String(random(0xffff), HEX);
    if (client.connect(clientId.c_str(), MQTT_USER, MQTT_PASS, TOPIC_ESTADO, 1, true, "OFFLINE")) {
      Serial.println(" ¡CONECTADO!");
      client.publish(TOPIC_ESTADO, "ONLINE", true);

      if (client.subscribe(TOPIC_COMANDOS, 1)) {
        Serial.print("[MQTT] Suscrito activamente a: ");
        Serial.println(TOPIC_COMANDOS);
      } else {
        Serial.print("[MQTT] Error al suscribirse a: ");
        Serial.println(TOPIC_COMANDOS);
      }

      vaciarBuferOffline();
    } else {
      Serial.println(" Fallo, rc=" + String(client.state()));
    }
  }
}

// ==========================================
// CONSTRUCCIÓN DE JSON Y CONTROL DE RIEGO
// ==========================================
String construirJSON() {
  // 1. DHT22
  float h_raw = dht.readHumidity();
  float t_raw = dht.readTemperature();
  bool tempAmbienteValida = isfinite(t_raw) && t_raw >= DHT_TEMP_MIN && t_raw <= DHT_TEMP_MAX;
  bool humedadAmbienteValida = isfinite(h_raw) && h_raw >= DHT_HUM_MIN && h_raw <= DHT_HUM_MAX;
  float t_calib = tempAmbienteValida ? (t_raw + TEMP_OFFSET) : 0.0f;
  float h_calib = humedadAmbienteValida ? (h_raw + HUM_OFFSET) : 0.0f;
  const char* dht_estado = (tempAmbienteValida && humedadAmbienteValida) ? "OPTIMO" : "ERROR_DHT";

  // 2. BH1750
  float luxes = 0.0f;
  bool luzValida = false;
  const char* luz_estado = "ERROR_BH1750";
  if (bh1750Iniciado) {
    luxes = sensorLuz.readLightLevel();
    luzValida = isfinite(luxes) && luxes >= 0.0f;
    if (!luzValida) {
      luz_estado = "ERROR_BH1750";
      luxes = 0.0f;
    } else if (luxes < 2000.0f) luz_estado = "SOMBRA_EXCESIVA";
    else if (luxes <= 15000.0f) luz_estado = "ILUMINACION_ADECUADA";
    else luz_estado = "SOL_DIRECTO_EXTREMO";
  }

  // 3. DS18B20
  bool ds18b20Detectado = sensorTempSuelo.getDeviceCount() > 0;
  float temp_raiz = 0.0f;
  bool tempRaizValida = false;
  const char* raiz_estado = "ERROR_DS18B20_DESCONECTADO";
  if (ds18b20Detectado) {
    sensorTempSuelo.requestTemperatures();
    float t_ds = sensorTempSuelo.getTempCByIndex(0);
    if (isfinite(t_ds) && t_ds != DEVICE_DISCONNECTED_C && fabsf(t_ds - DS_TEMP_AMBIGUA) >= TOLERANCIA_85 && t_ds >= DS_TEMP_MIN && t_ds <= DS_TEMP_MAX) {
      temp_raiz = t_ds;
      tempRaizValida = true;
      if (temp_raiz < 15.0f) raiz_estado = "ALERTA_FRIO_ACTIVAR_CALEFACCION";
      else if (temp_raiz <= 28.0f) raiz_estado = "TEMPERATURA_OPTIMA";
      else raiz_estado = "PELIGRO_SOBRECALENTADO";
    }
  }

  // 4. HC-SR04
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);
  long duracion = pulseIn(ECHO_PIN, HIGH, TIMEOUT_ECO_US);
  float dist_agua = 0.0f;
  bool distanciaValida = false;
  int pct_agua = 0;
  const char* agua_estado = "ERROR_ULTRASONICO";

  if (duracion > 0) {
    dist_agua = duracion * 0.0343f / 2.0f;
    distanciaValida = isfinite(dist_agua) && dist_agua >= HC_SR04_MIN_CM && dist_agua <= HC_SR04_MAX_CM;
    if (distanciaValida) {
      float denominador_tanque = TANQUE_VACIO_CM - TANQUE_LLENO_CM;
      if (fabsf(denominador_tanque) > 0.0001f) {
        float nivel = 100.0f * (TANQUE_VACIO_CM - dist_agua) / denominador_tanque;
        pct_agua = (int)(nivel + 0.5f);
        pct_agua = constrain(pct_agua, 0, 100);
        agua_estado = (pct_agua <= 15) ? "ALERTA_BOMBA_EN_SECO" : ((pct_agua >= 85) ? "NIVEL_MAXIMO" : "NIVEL_SEGURO");
      }
    }
  }

  if (!distanciaValida) {
    tanqueBloqueado = true;
    motivoBloqueoTanque = "ERROR_ULTRASONICO";
  } else if (pct_agua <= 15) {
    tanqueBloqueado = true;
    motivoBloqueoTanque = "ALERTA_TANQUE_VACIO";
  } else {
    tanqueBloqueado = false;
  }
  aplicarCandadoTanque();

  // Construcción manual del JSON
  String json = "{";
  json += "\"nodo_id\":\"invernadero_albahaca_01\",";
  json += "\"cultivo\":\"albahaca\",";
  json += "\"sensores\":{";

  json += "\"ambiente\":{";
  json += "\"tipo\":\"DHT22\",";
  json += "\"temperatura_c\":" + String(tempAmbienteValida ? t_calib : 0.0f, 2) + ",";
  json += "\"humedad_relativa_pct\":" + String(humedadAmbienteValida ? h_calib : 0.0f, 2) + ",";
  json += "\"estado\":\"" + String(dht_estado) + "\"},";

  json += "\"luz\":{";
  json += "\"tipo\":\"BH1750\",";
  json += "\"luxes\":" + String(luzValida ? luxes : 0.0f, 2) + ",";
  json += "\"estado\":\"" + String(luz_estado) + "\"},";

  json += "\"suelo_profundidad\":{";
  json += "\"tipo\":\"DS18B20\",";
  json += "\"temperatura_c\":" + String(tempRaizValida ? temp_raiz : 0.0f, 2) + ",";
  json += "\"estado\":\"" + String(raiz_estado) + "\"},";

  json += "\"tanque_agua\":{";
  json += "\"tipo\":\"HC-SR04\",";
  json += "\"distancia_cm\":" + String(distanciaValida ? dist_agua : 0.0f, 2) + ",";
  json += "\"nivel_llenado_pct\":" + String(distanciaValida ? pct_agua : 0) + ",";
  json += "\"estado\":\"" + String(agua_estado) + "\"},";

  // 5. Suelo Superficie
  json += "\"suelo_superficie\":[";

  for (int i = 0; i < 3; i++) {
    int valor_crudo = analogRead(PINES_SUELO[i]);
    bool sueloValido = lecturaSueloValida(valor_crudo);
    int pct_suelo = 0;
    const char* suelo_estado = "ALERTA_DESCONECTADO";

    if (sueloValido) {
      if (!filtroInicializado[i]) {
        humedad_filtrada[i] = valor_crudo;
        filtroInicializado[i] = true;
      } else {
        humedad_filtrada[i] = ALFA * valor_crudo + (1.0f - ALFA) * humedad_filtrada[i];
      }
      pct_suelo = calcularHumedadSuelo(humedad_filtrada[i]);
      if (pct_suelo < 0) {
        sueloValido = false;
        pct_suelo = 0;
      } else if (pct_suelo < 35) { suelo_estado = "RIEGO_NECESARIO"; }
      else if (pct_suelo <= 75)  { suelo_estado = "OPTIMO"; }
      else { suelo_estado = "PELIGRO_INUNDACION"; }
    }

    json += "{";
    json += "\"id\":" + String(i + 1) + ",";
    json += "\"pin\":" + String(PINES_SUELO[i]) + ",";
    json += "\"humedad_pct\":" + String(sueloValido ? pct_suelo : 0) + ",";
    json += "\"estado\":\"" + String(suelo_estado) + "\"";
    json += "}" + String((i < 2) ? "," : "");
  }
  json += "]";
  json += "},";

  json += "\"actuadores\":{";
  json += "\"bomba_riego\":{";
  json += "\"tipo\":\"Mini_Bomba_Sumergible_5V\",";
  json += "\"pin\":" + String(PIN_RELEVADOR) + ",";
  json += "\"estado\":\"" + String(bombaEncendida ? "ENCENDIDO" : "APAGADO") + "\",";
  json += "\"motivo\":\"" + String(motivoBomba) + "\"";
  json += "}}}";

  return json;
}

// ==========================================
// SETUP
// ==========================================
void setup() {
  Serial.begin(115200);
  delay(1000);

  // Iniciar Relevador (Siempre HIGH/Apagado por seguridad al arrancar)
  pinMode(PIN_RELEVADOR, OUTPUT);
  bombaApagar("ARRANQUE_SEGURO");

  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);

  for (int i = 0; i < 3; i++) {
    int lectura = analogRead(PINES_SUELO[i]);
    if (lecturaSueloValida(lectura)) {
      humedad_filtrada[i] = lectura;
      filtroInicializado[i] = true;
    }
  }

  dht.begin();
  Wire.begin(SDA_PIN, SCL_PIN);
  bh1750Iniciado = sensorLuz.begin();

  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  digitalWrite(TRIG_PIN, LOW);

  sensorTempSuelo.begin();

  conectarWiFi();

  espClient.setInsecure();
  client.setServer(MQTT_BROKER, MQTT_PORT);
  client.setBufferSize(1536);
  client.setCallback(callbackMQTT);

  Serial.println("SISTEMA INVERNADERO AGRONÓMICO ROBUSTO INICIALIZADO (CON RIEGO)");
}

// ==========================================
// LOOP
// ==========================================
void loop() {
  verificarTemporizadorBomba();
  if (WiFi.status() != WL_CONNECTED) { conectarWiFi(); }
  if (WiFi.status() == WL_CONNECTED && !client.connected()) { reconectarMQTT(); }
  if (client.connected()) { client.loop(); }

  unsigned long ahora = millis();
  if (ahora - ultimoEnvio >= INTERVALO_ENVIO) {
    ultimoEnvio = ahora;

    String payloadPayload = construirJSON();
    Serial.println("\n--- NUEVA LECTURA AGRONÓMICA (Y ESTADO DE RIEGO) GENERADA ---");

    if (client.connected()) {
      if (client.publish(TOPIC_TELEMETRIA, payloadPayload.c_str())) {
        Serial.println("-> Transmisión directa a EMQX exitosa.");
        vaciarBuferOffline();
      } else {
        Serial.println("-> Error al transmitir a EMQX. Guardando lectura offline...");
        guardarEnBufer(payloadPayload);
      }
    } else {
      Serial.println("-> Sin conexión a red. Guardando lectura offline...");
      guardarEnBufer(payloadPayload);
    }
  }
}