import { homedir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter, CodexAdapter, type AgentAdapter } from "@agentpocket/agent-adapters";
import { HOME, loadConfig, loadTls } from "./config.ts";
import { Gateway } from "./gateway.ts";
import { LocalSpeech } from "./speech.ts";
import { Store } from "./store.ts";

const config = loadConfig();
const bin = (name: string) => process.env[`${name.toUpperCase()}_BIN`] ?? join(homedir(), ".local/bin", name);
const candidates: AgentAdapter[] = [new ClaudeAdapter({ bin: bin("claude") }), new CodexAdapter({ bin: bin("codex") })];
const agents = (await Promise.all(candidates.map(async (a) => {
  const p = await a.probe();
  console.log(`${a.name}: ${p.available ? "available" : "unavailable"} (${p.detail})`);
  return p.available ? a : null;
}))).filter((a) => a !== null);

const store = new Store(join(HOME, "gateway.sqlite"));
const gateway = new Gateway({ config, store, agents, tls: loadTls(config.host), speech: new LocalSpeech({ model: join(HOME, "models", config.model), voice: config.voice }) });
console.log(`Listening on ${config.listen}:${await gateway.listen()}`);
let stopping = false;
const stop = async () => { if (stopping) return; stopping = true; await gateway.close(); store.close(); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
