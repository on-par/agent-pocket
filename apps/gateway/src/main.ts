import { homedir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter, CodexAdapter, HermesAdapter, T3Adapter, UnsupportedAdapter, type AgentAdapter } from "@agentpocket/agent-adapters";
import { HOME, loadConfig, loadTls } from "./config.ts";
import { Gateway } from "./gateway.ts";
import { LocalSpeech } from "./speech.ts";
import { Store } from "./store.ts";

const config = loadConfig();
const bin = (name: string) => process.env[`${name.toUpperCase()}_BIN`] ?? join(homedir(), ".local/bin", name);
const candidates: AgentAdapter[] = [
  new ClaudeAdapter({ bin: bin("claude") }), new CodexAdapter({ bin: bin("codex") }), new T3Adapter({ bin: bin("t3") }), new HermesAdapter({ bin: bin("hermes") }),
  new UnsupportedAdapter("grok", "Grok Bot", ["grok bot", "grokbot", "grock bot", "grok pot", "grok", "grock"], "It has no official way for other programs to send it work"),
];
const missing: { agent: AgentAdapter; reason: string }[] = [];
const agents = (await Promise.all(candidates.map(async (a) => {
  const p = await a.probe();
  console.log(`${a.name}: ${p.available ? "available" : "unavailable"} (${p.detail})`);
  if (!p.available) missing.push({ agent: a, reason: p.detail });
  return p.available ? a : null;
}))).filter((a) => a !== null);

const store = new Store(join(HOME, "gateway.sqlite"));
const gateway = new Gateway({ config, store, agents, missing, tls: loadTls(config.host), speech: new LocalSpeech({ model: join(HOME, "models", config.model), voice: config.voice, names: config.projects.map((p) => p.name) }) });
console.log(`${config.projects.length} projects, auto mode ${config.auto ? "on" : "off"}`);
console.log(`Listening on ${config.listen}:${await gateway.listen()}`);
let stopping = false;
const stop = async () => { if (stopping) return; stopping = true; await gateway.close(); store.close(); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
