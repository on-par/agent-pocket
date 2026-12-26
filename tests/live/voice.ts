/** Speaks a request to the running gateway as a simulated device: real speech recognition, agent, and speech. Uses your subscription. */
import { createSign, generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { FrameKind, decodeFrame, encodeFrame, signing } from "@agentpocket/protocol";
import { WebSocket, type ClientOptions } from "ws";
import { HOME, loadConfig, loadTls } from "../../apps/gateway/src/config.ts";
import { LocalSpeech } from "../../apps/gateway/src/speech.ts";
import { Store } from "../../apps/gateway/src/store.ts";

const config = loadConfig(), store = new Store(join(HOME, "gateway.sqlite"));
const speech = new LocalSpeech({ model: join(HOME, "models", config.model) });
const pcm = await speech.synthesize(process.argv[2] ?? "Ask Claude to reply with only the word heron.");
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = publicKey.export({ format: "jwk" });
const pub = `04${Buffer.from(jwk.x!, "base64url").toString("hex")}${Buffer.from(jwk.y!, "base64url").toString("hex")}`;
const sign = (text: string) => createSign("sha256").update(text).sign(privateKey, "base64");
const ws = new WebSocket(`wss://127.0.0.1:${config.port}/device`, { ca: loadTls(config.host).cert, servername: config.host } as ClientOptions);
const send = (m: object) => ws.send(JSON.stringify(m));
let id = "", bytes = 0;
const started = Date.now();
const finish = (code: number) => { if (id) store.removeDevice(id); process.exit(code); };
setTimeout(() => { console.log("timed out"); finish(1); }, 60_000);
ws.on("error", (e) => { console.log(e.message); finish(1); });
ws.on("message", (data, binary) => {
  if (binary) { bytes += decodeFrame(data as Buffer)!.payload.length; return; }
  const m = JSON.parse(String(data));
  if (["state", "transcript", "reply", "error", "progress", "tts.start"].includes(m.type)) console.log(`${((Date.now() - started) / 1000).toFixed(1)}s`, JSON.stringify(m));
  if (m.type === "challenge") { const code = store.createCode(); send({ type: "pair", v: 1, code, publicKey: pub, sig: sign(signing.pair(code, m.nonce, pub)), name: "Simulator", hw: "sim" }); }
  if (m.type === "paired") id = m.deviceId;
  if (m.type === "welcome") {
    send({ type: "audio.start", stream: 1 });
    for (let at = 0, n = 0; at < pcm.length; at += 2048) ws.send(encodeFrame(FrameKind.MIC, 1, n++, pcm.subarray(at, at + 2048)));
    send({ type: "audio.end", stream: 1 });
  }
  if (m.type === "approval") { console.log("denying:", m.approval.detail); send({ type: "approval.decide", id: m.approval.id, decision: "deny", sig: sign(signing.approval(id, m.approval.id, m.approval.nonce, "deny")) }); }
  if (m.type === "tts.end") { console.log(`spoken reply: ${bytes} bytes`); finish(0); }
});
