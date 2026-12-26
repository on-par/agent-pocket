// AgentPocket for the M5Stack Core2. Mirrors packages/protocol/src/index.ts.
#include <ArduinoJson.h>
#include <ESPmDNS.h>
#include <M5Unified.h>
#include <Preferences.h>
#include <WebSocketsClient.h>
#include <WiFi.h>
#include <mbedtls/base64.h>
#include <mbedtls/ctr_drbg.h>
#include <mbedtls/ecdsa.h>
#include <mbedtls/entropy.h>
#include <mbedtls/sha256.h>
#include <vector>
#include "avatar.h"

SET_LOOP_TASK_STACK_SIZE(20 * 1024);  // TLS handshakes and ECDSA run on the loop task.

#ifndef FW_VERSION
#define FW_VERSION "0.2.0"
#endif

constexpr int RATE = 16000, MIC_SAMPLES = 1024, MIC_BUFFERS = 4, HEADER = 12;
constexpr uint32_t MAX_RECORD_MS = 60000;
constexpr size_t TTS_CAPACITY = RATE * 2 * 60;
constexpr int BAR_H = 26, FOOT_Y = 184, LINE_H = 20;

// ---- State ----

struct Item { String id, title, subtitle; bool selected; };
struct Approval { String id, agent, project, title, detail, nonce; bool truncated; };
// Home is the robot. Text opens only when asked for.
enum class Screen { Home, List, Text };

Preferences nvs;
WebSocketsClient ws;
M5Canvas canvas(&M5.Display);
Avatar avatar;

String ssid, wifiPass, host, caCert, pairCode, deviceId, privHex, pubHex;
uint16_t port = 0;
bool wsStarted = false, online = false;

Screen screen = Screen::Home;
String agentName = "Agent", projectName, projectId, sessionTitle, state = "ready", statusDetail, body, listWhat, banner;
std::vector<Item> items;
std::vector<Approval> approvals;
std::vector<String> bodyLines;
int running = 0, scrollPx = 0, dragFrom = 0;
bool dirty = true, speakReplies = true;
unsigned frameMs = 0, frameWorst = 0;
uint32_t shownAt = 0, lastTouch = 0;
bool approvalRead = false;
uint32_t stateAt = 0, tagUntil = 0;  // When the state last changed; how long the project's name stays up.
Activity activity = Activity::Thinking;

int16_t* mic[MIC_BUFFERS];
bool recording = false;
float micLevel = 0;
uint32_t recStream = 0, recCount = 0, recStarted = 0, talkUntil = 0;

uint8_t* tts = nullptr;
size_t ttsLen = 0, ttsPos = 0;
uint32_t ttsStream = 0;
bool ttsActive = false, ttsEnded = false;
uint32_t playedAt = 0;  // When the byte at playedFrom reached the speaker.
size_t playedFrom = 0;

// ---- Keys ----

int rng(void*, unsigned char* out, size_t len) { esp_fill_random(out, len); return 0; }

// ---- Finding the gateway ----

IPAddress gatewayIp;

// Replaces WiFi.hostByName (see platformio.ini), whose .local lookups fail on some networks. Only the address
// comes from here: TLS still checks the name against the pinned certificate, so a wrong answer cannot connect.
extern "C" int __real__ZN16WiFiGenericClass10hostByNameEPKcR9IPAddress(const char* name, IPAddress& out);
extern "C" int __wrap__ZN16WiFiGenericClass10hostByNameEPKcR9IPAddress(const char* name, IPAddress& out) {
  const String n = name;
  if (!n.endsWith(".local")) return __real__ZN16WiFiGenericClass10hostByNameEPKcR9IPAddress(name, out);
  static bool started = false;
  if (!started) started = MDNS.begin("agentpocket");
  out = started ? MDNS.queryHost(n.substring(0, n.length() - 6), 1500) : IPAddress();
  Serial.printf("mdns %s\n", (uint32_t)out ? "found" : "not found");
  if (!(uint32_t)out) out.fromString(nvs.getString("ip"));
  gatewayIp = out;
  return (uint32_t)out != 0;
}

String toHex(const uint8_t* data, size_t len) {
  static const char* digits = "0123456789abcdef";
  String s;
  s.reserve(len * 2);
  for (size_t i = 0; i < len; i++) { s += digits[data[i] >> 4]; s += digits[data[i] & 15]; }
  return s;
}

// Wi-Fi must be on: the hardware generator is only random with the radio running.
bool makeKey() {
  mbedtls_ecp_keypair k;
  mbedtls_ecp_keypair_init(&k);
  uint8_t d[32], q[65];
  size_t n = 0;
  bool ok = mbedtls_ecp_gen_key(MBEDTLS_ECP_DP_SECP256R1, &k, rng, nullptr) == 0 && mbedtls_mpi_write_binary(&k.d, d, 32) == 0 &&
            mbedtls_ecp_point_write_binary(&k.grp, &k.Q, MBEDTLS_ECP_PF_UNCOMPRESSED, &n, q, sizeof q) == 0;
  mbedtls_ecp_keypair_free(&k);
  if (!ok) return false;
  privHex = toHex(d, 32);
  pubHex = toHex(q, 65);
  nvs.putString("priv", privHex);
  nvs.putString("pub", pubHex);
  return true;
}

String sign(const String& message) {
  uint8_t hash[32], der[MBEDTLS_ECDSA_MAX_LEN];
  size_t len = 0;
  mbedtls_sha256_ret((const uint8_t*)message.c_str(), message.length(), hash, 0);
  mbedtls_ecdsa_context k;
  mbedtls_ecdsa_init(&k);
  bool ok = mbedtls_ecp_group_load(&k.grp, MBEDTLS_ECP_DP_SECP256R1) == 0 && mbedtls_mpi_read_string(&k.d, 16, privHex.c_str()) == 0 &&
            mbedtls_ecdsa_write_signature(&k, MBEDTLS_MD_SHA256, hash, 32, der, &len, rng, nullptr) == 0;
  mbedtls_ecdsa_free(&k);
  if (!ok) return "";
  uint8_t b64[200];
  size_t n = 0;
  mbedtls_base64_encode(b64, sizeof b64, &n, der, len);
  return String((const char*)b64, n);
}

// ---- Messages out ----

void send(JsonDocument& m) {
  String s;
  serializeJson(m, s);
  ws.sendTXT(s);
}
void sendType(const char* type) { JsonDocument m; m["type"] = type; send(m); }
void requestList(const char* what) { JsonDocument m; m["type"] = "list"; m["what"] = what; send(m); }

// ---- Text ----

void useBodyFont() { canvas.setFont(&fonts::FreeSans9pt7b); canvas.setTextSize(1); canvas.setTextDatum(top_left); }

std::vector<String> wrap(const String& text, int width) {
  std::vector<String> out;
  useBodyFont();
  String line;
  int lastSpace = -1;
  for (size_t i = 0; i <= text.length(); i++) {
    char c = i < text.length() ? text[i] : '\n';
    if (c == '\n') { out.push_back(line); line = ""; lastSpace = -1; continue; }
    line += c;
    if (c == ' ') lastSpace = line.length() - 1;
    if (canvas.textWidth(line) > width) {
      int cut = lastSpace > 0 && lastSpace < (int)line.length() - 1 ? lastSpace + 1 : line.length() - 1;
      if (cut < 1) cut = 1;
      out.push_back(line.substring(0, cut));
      line = line.substring(cut);
      lastSpace = line.lastIndexOf(' ');
    }
  }
  return out;
}

String fit(const String& text, int width) {
  if (canvas.textWidth(text) <= width) return text;
  String s = text;
  while (s.length() && canvas.textWidth(s + "...") > width) s.remove(s.length() - 1);
  return s + "...";
}

void setBody(const String& text) { body = text; bodyLines = wrap(text, 300); scrollPx = 0; dirty = true; }
void setState(const String& s) { state = s; stateAt = millis(); }
void go(Screen to) { screen = to; scrollPx = 0; dirty = true; }

void showNextApproval() {
  scrollPx = 0;
  approvalRead = false;
  shownAt = millis();
  dirty = true;
  if (approvals.empty()) { bodyLines = wrap(body, 300); return; }
  const Approval& a = approvals.front();
  bodyLines = wrap(a.title + "\n" + a.detail + (a.truncated ? "\n[Too long to show in full. It can only be denied.]" : ""), 300);
  M5.Power.setVibration(160); delay(120); M5.Power.setVibration(0);
}

// ---- Drawing ----

uint16_t rgb(uint32_t c) { return canvas.color565(c >> 16, c >> 8 & 255, c & 255); }
const uint32_t C_BG = 0x0B0F14, C_PANEL = 0x1B232D, C_INK = 0xE8EDF2, C_MUTED = 0x8C9AA8, C_BLUE = 0x3B82F6, C_GREEN = 0x1F9D61, C_RED = 0xD64545, C_AMBER = 0xE0A030;

void label(const String& s, int x, int y, uint32_t color, textdatum_t datum = middle_center) {
  canvas.setTextDatum(datum);
  canvas.setTextColor(rgb(color));
  canvas.drawString(s, x, y);
}
void button(int x, int y, int w, int h, uint32_t fill, const char* text, uint32_t ink = C_INK) {
  canvas.fillRoundRect(x, y, w, h, 9, rgb(fill));
  label(text, x + w / 2, y + h / 2, ink);
}
int viewTop() { return BAR_H + 4; }
int contentHeight() { return screen == Screen::List && approvals.empty() ? (int)items.size() * 44 : (int)bodyLines.size() * LINE_H; }
int viewHeight() { return screen == Screen::List && approvals.empty() ? 240 - BAR_H : (approvals.empty() ? 236 : FOOT_Y - 4) - viewTop(); }
int maxScroll() { return max(0, contentHeight() - viewHeight()); }

bool provisioned() { return ssid.length() && host.length() && (deviceId.length() || pairCode.length()); }

// ---- The robot ----

Mood mood() {
  const uint32_t since = millis() - stateAt;
  if (!online) return Mood::Asleep;
  if (recording) return Mood::Listening;
  if (ttsActive && ttsPos) return Mood::Speaking;
  if (state == "transcribing") return Mood::Thinking;
  if (state == "error" && since < 6000) return Mood::Sad;
  if (state == "completed" && since < 3000) return Mood::Happy;
  if (running || state == "processing") return Mood::Working;
  return millis() - lastTouch < 60000 || since < 60000 ? Mood::Idle : Mood::Asleep;
}

// Progress arrives as a short phrase, such as "Editing main.cpp".
Activity activityOf(const String& p) {
  if (p.startsWith("Running")) return Activity::Running;
  if (p.startsWith("Editing")) return Activity::Writing;
  if (p.startsWith("Reading") || p.startsWith("Gl") || p.startsWith("Gr")) return Activity::Reading;
  if (p.startsWith("Web")) return Activity::Web;
  return Activity::Thinking;
}

int projectHue() {
  uint32_t h = 2166136261u;
  for (char c : projectId) h = (h ^ (uint8_t)c) * 16777619u;
  return (h ^ h >> 15) % 24 * 15;
}

MouthShape currentMouth() {
  if (!ttsActive || !playedAt) return {Mouth::Closed, 0};
  // The driver holds about 60 ms of sound that has not been heard yet.
  const int32_t ms = (int32_t)(millis() - playedAt) - 60;
  if (ms < 0) return {Mouth::Closed, 0};
  const size_t at = playedFrom + (size_t)ms * (RATE / 1000) * 2;
  if (at + MOUTH_WINDOW * 2 > ttsPos) return {Mouth::Closed, 0};
  return mouthShape((const int16_t*)(tts + at), MOUTH_WINDOW);
}

// True when only the area x, y, w, h changed.
bool drawHome(int& x, int& y, int& w, int& h) {
  AvatarInput in;
  in.mood = mood();
  in.activity = activity;
  in.mouth = currentMouth();
  in.mic = recording ? micLevel : 0;
  in.running = running;
  in.hue = projectHue();
  static uint32_t checked = 0;
  static bool low = false;
  if (!checked || millis() - checked > 20000) { checked = millis(); low = M5.Power.getBatteryLevel() < 15 && !M5.Power.isCharging(); }
  in.lowBattery = low;
  if (dirty) avatar.redraw();  // Something else may have been on the screen.
  if (avatar.draw(canvas, in, x, y, w, h)) return true;
  useBodyFont();
  // Words appear in two cases: the device cannot work yet, or the project just changed.
  String note;
  if (!provisioned()) note = "Connect to the Mac by USB to set up";
  else if (!online && banner.length()) note = banner;
  else if (millis() < tagUntil) note = projectName;
  if (note.length()) {
    note = fit(note, 280);
    int wide = canvas.textWidth(note) + 32;
    canvas.fillSmoothRoundRect(160 - wide / 2, 204, wide, 30, 15, rgb(C_PANEL));
    label(note, 160, 219, C_INK);
  }
  return false;
}

void drawText(int top, int height) {
  useBodyFont();
  canvas.setClipRect(0, top, 320, height);
  canvas.setTextColor(rgb(C_INK));
  for (size_t i = scrollPx / LINE_H; i < bodyLines.size(); i++) {
    int y = top + (int)i * LINE_H - scrollPx;
    if (y > top + height) break;
    canvas.drawString(bodyLines[i], 8, y);
  }
  canvas.clearClipRect();
  if (maxScroll() > 0) {
    int h = max(14, height * height / contentHeight());
    canvas.fillRect(316, top + (height - h) * scrollPx / maxScroll(), 3, h, rgb(C_MUTED));
  }
}

unsigned drawMs = 0;
void draw() {
  const uint32_t began = millis();
  if (screen != Screen::Home || !approvals.empty()) canvas.fillScreen(rgb(C_BG));
  useBodyFont();
  if (!approvals.empty()) {
    const Approval& a = approvals.front();
    canvas.fillRect(0, 0, 320, BAR_H, rgb(C_AMBER));
    label(fit("Allow? " + a.agent + ", " + a.project, 304), 8, BAR_H / 2, C_BG, middle_left);
    drawText(viewTop(), viewHeight());
    useBodyFont();
    button(8, FOOT_Y, 148, 48, C_RED, "Deny");
    if (a.truncated) button(164, FOOT_Y, 148, 48, C_PANEL, "Too long", C_MUTED);
    else if (!approvalRead) button(164, FOOT_Y, 148, 48, C_PANEL, "Scroll to end", C_MUTED);
    else button(164, FOOT_Y, 148, 48, C_GREEN, "Approve");
  } else if (screen == Screen::List) {
    canvas.setClipRect(0, BAR_H, 320, 240 - BAR_H);
    for (size_t i = 0; i < items.size(); i++) {
      int y = BAR_H + (int)i * 44 - scrollPx;
      if (y > 240 || y < -44) continue;
      const Item& it = items[i];
      canvas.fillRoundRect(6, y + 3, 306, 39, 7, rgb(it.selected ? C_BLUE : C_PANEL));
      if (it.subtitle.length()) {
        label(fit(it.title, 286), 16, y + 14, C_INK, middle_left);
        canvas.setFont(&fonts::Font2);
        label(it.subtitle, 16, y + 32, C_MUTED, middle_left);
        useBodyFont();
      } else label(fit(it.title, 286), 16, y + 22, C_INK, middle_left);
    }
    canvas.clearClipRect();
    if (items.empty()) label("Nothing here yet", 160, 120, C_MUTED);
    canvas.fillRect(0, 0, 320, BAR_H, rgb(C_PANEL));
    label("< Back", 8, BAR_H / 2, C_INK, middle_left);
    label(listWhat, 312, BAR_H / 2, C_MUTED, middle_right);
  } else if (screen == Screen::Text) {
    canvas.fillRect(0, 0, 320, BAR_H, rgb(C_PANEL));
    label("< Close", 8, BAR_H / 2, C_INK, middle_left);
    label(fit(projectName, 200), 312, BAR_H / 2, C_MUTED, middle_right);
    drawText(viewTop(), viewHeight());
  } else {
    int x, y, w, h;
    if (drawHome(x, y, w, h)) M5.Display.setClipRect(x, y, w, h);
  }
  drawMs = millis() - began;
  canvas.pushSprite(0, 0);
  M5.Display.clearClipRect();
  dirty = false;
}

// ---- Audio. Microphone and speaker share one I2S port, so only one is ever started. ----

void stopSpeaking(bool tellGateway) {
  if (!ttsActive) return;
  M5.Speaker.stop();
  while (M5.Speaker.isPlaying()) delay(1);
  M5.Speaker.end();
  ttsActive = false;
  ttsStream = 0;
  if (tellGateway) sendType("speech.stop");
  dirty = true;
}

void sendMic(uint32_t n) {
  uint8_t* f = (uint8_t*)mic[n % MIC_BUFFERS];
  f[0] = 'A'; f[1] = 'P'; f[2] = 1; f[3] = 1;
  memcpy(f + 4, &recStream, 4);  // Little endian, like the protocol.
  memcpy(f + 8, &n, 4);
  ws.sendBIN((const uint8_t*)f, HEADER + MIC_SAMPLES * 2);
}

void startRecording() {
  if (recording || !online || !approvals.empty()) return;
  // audio.start also tells the gateway to stop this utterance; those still waiting are kept.
  stopSpeaking(false);
  M5.Speaker.end();
  if (!M5.Mic.begin()) { statusDetail = "Microphone did not start"; dirty = true; return; }
  recStream = esp_random();
  recCount = 0;
  recStarted = millis();
  recording = true;
  micLevel = 0;
  statusDetail = "";
  JsonDocument m; m["type"] = "audio.start"; m["stream"] = recStream;
  send(m);
  dirty = true;
}

void stopRecording() {
  if (!recording) return;
  while (M5.Mic.isRecording()) delay(1);
  for (uint32_t n = recCount > 2 ? recCount - 2 : 0; n < recCount; n++) sendMic(n);
  M5.Mic.end();
  recording = false;
  talkUntil = 0;
  JsonDocument m; m["type"] = "audio.end"; m["stream"] = recStream;
  send(m);
  dirty = true;
}

// record() waits for a free slot of two, so once buffer n is queued, buffer n-2 is full.
void pumpMic() {
  if (!recording) return;
  if (!M5.Mic.record(mic[recCount % MIC_BUFFERS] + HEADER / 2, MIC_SAMPLES, RATE)) return;
  recCount++;
  if (recCount > 2) {
    sendMic(recCount - 3);
    const int16_t* s = mic[(recCount - 3) % MIC_BUFFERS] + HEADER / 2;
    float sum = 0;
    for (int i = 0; i < MIC_SAMPLES; i += 4) sum += (float)s[i] * s[i];
    micLevel = min(1.0f, sqrtf(sum / (MIC_SAMPLES / 4)) / 4000);
  }
  if (millis() - recStarted > MAX_RECORD_MS || (talkUntil && millis() > talkUntil)) stopRecording();
}

void pumpSpeaker() {
  if (!ttsActive) return;
  size_t ready = ttsLen - ttsPos;
  if (ready && (ttsEnded || ready >= 8192) && M5.Speaker.isPlaying(0) < 2) {
    size_t n = min(ready, (size_t)8192) & ~1u;
    if (!M5.Speaker.isPlaying(0)) { playedAt = millis(); playedFrom = ttsPos; }
    if (n) M5.Speaker.playRaw((const int16_t*)(tts + ttsPos), n / 2, RATE, false, 1, 0);
    ttsPos += n ? n : ready;
  } else if (!ready && ttsEnded && !M5.Speaker.isPlaying()) {
    stopSpeaking(false);
    setState("ready");
  }
}

// ---- Messages in ----

void applySelection(JsonObjectConst s) {
  agentName = s["agentName"] | "Agent";
  const String id = s["projectId"] | "";
  if (id != projectId) { projectId = id; tagUntil = millis() + 3000; }
  projectName = s["projectName"] | "";
  sessionTitle = s["sessionTitle"] | "";
}

void onJson(const uint8_t* data, size_t len) {
  JsonDocument m;
  if (deserializeJson(m, data, len)) return;
  const String type = m["type"] | "";
  if (type == "challenge") {
    const String nonce = m["nonce"] | "";
    JsonDocument r;
    r["v"] = 1;
    r["fw"] = FW_VERSION;
    if (deviceId.length()) {
      r["type"] = "auth";
      r["deviceId"] = deviceId;
      r["sig"] = sign("agentpocket-auth|v1|" + deviceId + "|" + nonce);
    } else {
      r["type"] = "pair";
      r["code"] = pairCode;
      r["publicKey"] = pubHex;
      r["sig"] = sign("agentpocket-pair|v1|" + pairCode + "|" + nonce + "|" + pubHex);
      r["name"] = "Core2";
      r["hw"] = "m5stack-core2";
    }
    send(r);
  } else if (type == "paired") {
    deviceId = m["deviceId"] | "";
    nvs.putString("dev", deviceId);
    nvs.remove("code");
    pairCode = "";
  } else if (type == "welcome") {
    online = true;
    if (gatewayIp.toString() != nvs.getString("ip")) nvs.putString("ip", gatewayIp.toString());
    banner = "";
    setState("ready");
    statusDetail = "";
    applySelection(m["selection"]);
    running = m["counts"]["running"] | 0;
    speakReplies = m["prefs"]["speak"] | true;
    Serial.println("welcome");
  } else if (type == "state") {
    setState(m["state"] | "ready");
    if (state == "processing") activity = Activity::Thinking;
    statusDetail = m["detail"] | "";
    Serial.printf("state %s %s\n", state.c_str(), statusDetail.c_str());
  } else if (type == "transcript") {
    const String text = m["text"] | "";
    setBody("> " + text);
    Serial.printf("transcript %s\n", text.c_str());
  } else if (type == "reply") {
    const String text = m["text"] | "";
    setBody(text);
    Serial.printf("reply %s\n", text.c_str());
  } else if (type == "selection") {
    applySelection(m["selection"]);
  } else if (type == "progress") {
    statusDetail = m["text"] | "";
    activity = activityOf(statusDetail);
  } else if (type == "counts") {
    running = m["counts"]["running"] | 0;
  } else if (type == "list") {
    if (screen == Screen::List && listWhat == (m["what"] | "")) {
      items.clear();
      for (JsonObjectConst i : m["items"].as<JsonArrayConst>()) items.push_back({i["id"] | "", i["title"] | "", i["subtitle"] | "", i["selected"] | false});
      scrollPx = 0;
    }
  } else if (type == "task") {
    go(Screen::Text);
    setBody(String(m["task"]["title"] | "") + "\n\n" + (m["task"]["text"] | ""));
  } else if (type == "show") {
    go(Screen::Text);
    setBody(m["text"] | "");
  } else if (type == "hide") {
    go(Screen::Home);
  } else if (type == "notification") {
    JsonDocument r;
    r["type"] = "notification.ack";
    r["ids"].add(m["id"]);
    send(r);
    // A reply follows at once when the work ended while connected; otherwise this is all there is.
    setBody(String(m["title"] | "") + "\n" + (m["body"] | "") + (body.length() ? "\n\n" + body : String("")));
    M5.Power.setVibration(110); delay(60); M5.Power.setVibration(0);
  } else if (type == "approval") {
    JsonObjectConst a = m["approval"];
    approvals.push_back({a["id"] | "", a["agent"] | "", a["project"] | "", a["title"] | "", a["detail"] | "", a["nonce"] | "", a["truncated"] | true});
    if (recording) stopRecording();
    stopSpeaking(false);
    if (approvals.size() == 1) showNextApproval();
    Serial.println("approval shown");
  } else if (type == "approval.closed") {
    const String id = m["id"] | "";
    for (size_t i = 0; i < approvals.size(); i++) if (approvals[i].id == id) {
      approvals.erase(approvals.begin() + i);
      if (i == 0) showNextApproval();
      break;
    }
    Serial.printf("approval %s\n", m["result"] | "");
  } else if (type == "tts.start") {
    if (!tts || recording || (m["bytes"] | 0u) > TTS_CAPACITY) { sendType("speech.stop"); return; }
    stopSpeaking(false);
    ttsStream = m["stream"] | 0u;
    ttsLen = ttsPos = playedFrom = 0;
    playedAt = 0;
    ttsEnded = false;
    ttsActive = M5.Speaker.begin();
  } else if (type == "tts.end") {
    if ((m["stream"] | 0u) == ttsStream) { ttsEnded = true; Serial.printf("tts received %u bytes\n", (unsigned)ttsLen); }
  } else if (type == "error") {
    const String code = m["code"] | "";
    statusDetail = banner = m["message"] | "Error";
    Serial.printf("error %s\n", code.c_str());
    if (code == "audio_gap" && recording) stopRecording();
    if (code == "bad_code") { pairCode = ""; nvs.remove("code"); }
  }
  dirty = true;
}

void onFrame(const uint8_t* f, size_t len) {
  if (len < HEADER || f[0] != 'A' || f[1] != 'P' || f[2] != 1 || f[3] != 2 || !ttsActive) return;
  uint32_t stream;
  memcpy(&stream, f + 4, 4);
  size_t n = len - HEADER;
  if (stream != ttsStream || ttsLen + n > TTS_CAPACITY) return;
  memcpy(tts + ttsLen, f + HEADER, n);
  ttsLen += n;
}

void onWs(WStype_t type, uint8_t* data, size_t len) {
  if (type == WStype_TEXT) onJson(data, len);
  else if (type == WStype_BIN) onFrame(data, len);
  else if (type == WStype_CONNECTED) Serial.println("gateway connected");
  else if (type == WStype_DISCONNECTED) {
    if (online) Serial.println("gateway disconnected");
    online = false;
    if (recording) { while (M5.Mic.isRecording()) delay(1); M5.Mic.end(); recording = false; }
    talkUntil = 0;
    ttsEnded = true;
    // The gateway sends open approvals again after reconnecting.
    if (!approvals.empty()) { approvals.clear(); showNextApproval(); }
    dirty = true;
  }
}

// ---- Menu and touch ----

void openMenu() {
  screen = Screen::List;
  listWhat = "Menu";
  scrollPx = 0;
  items = {{"read", "Read last reply", "", false}, {"projects", "Projects", "", false}, {"agents", "Agents", "", false}, {"sessions", "Sessions", "", false}, {"tasks", "Recent tasks", "", false},
           {"new", "New session", "", false}, {"speak", speakReplies ? "Spoken replies: on" : "Spoken replies: off", "", false}};
  dirty = true;
}

void chooseItem(size_t index) {
  if (index >= items.size()) return;
  const String id = items[index].id;
  JsonDocument m;
  if (listWhat == "Menu") {
    if (id == "speak") { speakReplies = !speakReplies; m["type"] = "prefs"; m["speak"] = speakReplies; send(m); openMenu(); return; }
    if (id == "new") { m["type"] = "select"; m["newSession"] = true; send(m); go(Screen::Home); return; }
    if (id == "read") { go(Screen::Text); setBody(body.length() ? body : String("Nothing yet")); return; }
    listWhat = id;
    items.clear();
    scrollPx = 0;
    requestList(id.c_str());
  } else if (listWhat == "tasks") {
    m["type"] = "task.get"; m["id"] = id; send(m);
  } else {
    m["type"] = "select";
    m[listWhat == "agents" ? "agentId" : listWhat == "projects" ? "projectId" : "sessionId"] = id;
    send(m);
    go(Screen::Home);
  }
  dirty = true;
}

void decide(bool approve) {
  const Approval& a = approvals.front();
  const char* decision = approve ? "approve" : "deny";
  JsonDocument m;
  m["type"] = "approval.decide";
  m["id"] = a.id;
  m["decision"] = decision;
  m["sig"] = sign("agentpocket-approval|v1|" + deviceId + "|" + a.id + "|" + a.nonce + "|" + decision);
  send(m);
  approvals.erase(approvals.begin());
  showNextApproval();
}

void stopEverything() {
  if (ttsActive) { stopSpeaking(true); return; }
  if (running) { JsonDocument m; m["type"] = "text"; m["text"] = "cancel"; send(m); }
}

// Taps on anything except an approval. Also reachable over USB, which is why approvals are not handled here.
void tap(int x, int y) {
  if (screen == Screen::List) {
    if (y < BAR_H) { if (listWhat == "Menu") go(Screen::Home); else openMenu(); }
    else chooseItem((y - BAR_H + scrollPx) / 44);
  } else if (screen == Screen::Text) {
    if (y < BAR_H) go(Screen::Home);
  } else if (ttsActive) stopSpeaking(true);
}

// On the robot: sideways changes project, up opens the text of the last reply, down opens the menu.
void swipe(int dx, int dy) {
  if (screen != Screen::Home || !online) return;
  if (abs(dx) > abs(dy)) { JsonDocument m; m["type"] = "select"; m["step"] = dx < 0 ? 1 : -1; send(m); }
  else if (dy > 0) openMenu();
  else { go(Screen::Text); setBody(body.length() ? body : String("Nothing yet")); }
}

void handleTouch() {
  static bool talking = false, guarded = false, moved = false, held = false, armed = false;
  static uint32_t approvalSeen = 0, pressedAt = 0;
  auto t = M5.Touch.getDetail();
  if (t.wasPressed()) {
    lastTouch = pressedAt = millis();
    dragFrom = scrollPx;
    moved = held = false;
    approvalSeen = shownAt;
    // A finger already on its way down when an approval appears must not decide it.
    guarded = !approvals.empty() && millis() - shownAt < 700;
    armed = approvals.empty() && ((screen == Screen::Home && t.y < 240) || (t.y >= 240 && t.x > 107 && t.x < 213));
  }
  if (t.isPressed() && !talking) {
    if (abs(t.distanceX()) > 14 || abs(t.distanceY()) > 14) moved = true;
    // Holding anywhere on the robot talks to it. The short wait tells a hold from a tap or a swipe.
    if (armed && !moved && !held && millis() - pressedAt > 160) {
      held = true;
      if (approvals.empty()) {
        if (screen != Screen::Home) go(Screen::Home);
        startRecording();
        talking = recording;
        if (talking) { M5.Power.setVibration(90); delay(25); M5.Power.setVibration(0); }
      }
    }
    if (moved && t.base_y < 240 && (screen != Screen::Home || !approvals.empty())) {
      int next = constrain(dragFrom - t.distanceY(), 0, maxScroll());
      if (next != scrollPx) { scrollPx = next; dirty = true; }
    }
  }
  if (t.wasReleased()) {
    lastTouch = millis();
    if (talking) { talking = false; stopRecording(); return; }
    if (guarded || held) return;
    if (!approvals.empty()) {
      if (moved || approvalSeen != shownAt || t.y < FOOT_Y || t.y >= 240) return;
      if (t.x < 156) decide(false);
      else if (t.x > 164 && approvalRead && !approvals.front().truncated) decide(true);
      return;
    }
    if (moved) {
      if (t.base_y < 240 && max(abs(t.distanceX()), abs(t.distanceY())) > 45) swipe(t.distanceX(), t.distanceY());
      return;
    }
    if (t.y >= 240) {
      if (t.x < 107) { if (screen != Screen::Home) go(Screen::Home); else if (online) openMenu(); }
      else if (t.x > 213) stopEverything();
      return;
    }
    tap(t.x, t.y);
  }
  if (!approvals.empty() && !approvalRead && scrollPx >= maxScroll()) { approvalRead = true; dirty = true; }
}

// ---- USB ----

void screenshot() {
  Serial.println("SHOT");
  uint32_t run = 0;
  uint16_t last = 0;
  int column = 0;
  auto flush = [&] { if (run) { Serial.printf("%04x%04x", (unsigned)run, last); if (++column % 16 == 0) Serial.println(); } };
  for (int y = 0; y < 240; y++) for (int x = 0; x < 320; x++) {
    uint16_t c = canvas.readPixel(x, y);
    if (run && c == last && run < 65535) run++;
    else { flush(); last = c; run = 1; }
  }
  flush();
  Serial.println("\nEND");
}

void onCommand(const String& line) {
  JsonDocument m;
  if (deserializeJson(m, line)) return;
  const String cmd = m["cmd"] | "";
  if (cmd == "provision") {
    for (const char* k : {"ssid", "pass", "host", "ip", "ca", "code"}) nvs.putString(k, m[k] | "");
    nvs.putUShort("port", m["port"] | 0);
    // A new pairing always gets a new key.
    for (const char* k : {"dev", "priv", "pub"}) nvs.remove(k);
    Serial.println("provisioned, restarting");
    Serial.flush();
    ESP.restart();
  } else if (cmd == "status") {
    Serial.printf("fw=%s wifi=%d rssi=%d online=%d paired=%d heap=%u psram=%u stack=%u battery=%d charging=%d state=%s mood=%d running=%d frame=%u+%u/%ums approvals=%u uptime=%lu\n", FW_VERSION, WiFi.status() == WL_CONNECTED, WiFi.RSSI(), online,
                  deviceId.length() > 0, ESP.getFreeHeap(), ESP.getFreePsram(), uxTaskGetStackHighWaterMark(nullptr), M5.Power.getBatteryLevel(), (int)M5.Power.isCharging(), state.c_str(), (int)mood(), running, drawMs, frameMs - drawMs, frameWorst, approvals.size(), millis() / 1000);
    frameWorst = 0;
  } else if (cmd == "shot") {
    draw();
    screenshot();
  } else if (cmd == "text" && online) {
    JsonDocument r; r["type"] = "text"; r["text"] = m["text"]; send(r);
  } else if (cmd == "talk") {
    startRecording();
    if (recording) talkUntil = millis() + (m["ms"] | 3000);
  } else if (cmd == "tap") {
    if (approvals.empty()) tap(m["x"] | 0, m["y"] | 0);
    else Serial.println("refused: only a finger can answer an approval");
  } else if (cmd == "swipe" && approvals.empty()) {
    swipe(m["dx"] | 0, m["dy"] | 0);
  }
}

void pumpSerial() {
  static String line;
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n') { onCommand(line); line = ""; }
    else if (line.length() < 8192) line += c;
  }
}

// ---- Main ----

void setup() {
  Serial.setRxBufferSize(8192);
  auto cfg = M5.config();
  cfg.serial_baudrate = 115200;
  M5.begin(cfg);
  M5.Speaker.setVolume(190);
  M5.Speaker.end();
  canvas.setPsram(true);
  canvas.setColorDepth(16);
  if (!canvas.createSprite(320, 240)) Serial.println("no memory for the screen");
  for (auto& b : mic) b = (int16_t*)heap_caps_malloc(HEADER + MIC_SAMPLES * 2, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  tts = (uint8_t*)ps_malloc(TTS_CAPACITY);
  nvs.begin("agentpocket");
  ssid = nvs.getString("ssid"); wifiPass = nvs.getString("pass"); host = nvs.getString("host"); caCert = nvs.getString("ca");
  pairCode = nvs.getString("code"); deviceId = nvs.getString("dev"); privHex = nvs.getString("priv"); pubHex = nvs.getString("pub");
  port = nvs.getUShort("port");
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  if (provisioned()) WiFi.begin(ssid.c_str(), wifiPass.c_str());
  lastTouch = millis();
  Serial.printf("AgentPocket %s, board %d, setup=%d\n", FW_VERSION, (int)M5.getBoard(), provisioned());
}

void loop() {
  M5.update();
  pumpSerial();
  handleTouch();

  static bool wasUp = false;
  bool up = WiFi.status() == WL_CONNECTED;
  if (up != wasUp) { wasUp = up; dirty = true; Serial.printf("wifi %s\n", up ? "up" : "down"); }
  if (up && !wsStarted && provisioned()) {
    if (!privHex.length() && !makeKey()) { banner = "Could not create a key"; }
    else {
      ws.onEvent(onWs);
      ws.setReconnectInterval(5000);
      ws.enableHeartbeat(15000, 8000, 2);
      ws.beginSslWithCA(host.c_str(), port, "/device", caCert.c_str(), "");
      wsStarted = true;
    }
  }
  // Each call reads one message. Speech must keep arriving faster than it plays while frames are drawn.
  if (wsStarted && (up || online) && provisioned()) for (int i = ttsActive && !ttsEnded ? 4 : 1; i > 0; i--) ws.loop();
  pumpMic();
  pumpSpeaker();

  const bool awake = millis() - lastTouch < 60000 || recording || ttsActive || running || !approvals.empty();
  static int brightness = -1;
  int want = awake ? 150 : 25;
  if (want != brightness) { brightness = want; M5.Display.setBrightness(want); }

  static uint32_t frame = 0;
  // Recording comes first: a long frame could lose sound.
  const uint32_t every = recording ? 120 : !awake ? 400 : ttsActive ? 50 : 66;
  const bool robot = screen == Screen::Home && approvals.empty();
  if (robot ? millis() - frame >= every : dirty) {
    frame = millis();
    draw();
    frameMs = millis() - frame;
    if (frameMs > frameWorst) frameWorst = frameMs;
  }
  if (!recording) delay(4);
}
