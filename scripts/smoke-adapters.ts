/** Runs real turns through installed agents in an empty folder. Uses your subscriptions. */
import { mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAdapter, CodexAdapter, OllamaAdapter, OpenClawAdapter, T3Adapter, type AgentAdapter } from "@agentpocket/agent-adapters";

const cwd = realpathSync(mkdtempSync(join(tmpdir(), "agentpocket-smoke-")));
const bin = (name: string) => process.env[`${name.toUpperCase()}_BIN`] ?? join(homedir(), ".local/bin", name);
const run: AgentAdapter[] = [new ClaudeAdapter({ bin: bin("claude") }), new CodexAdapter({ bin: bin("codex") })];
const probeOnly: AgentAdapter[] = [new T3Adapter({ bin: bin("t3") }), new OllamaAdapter(), new OpenClawAdapter({ bin: process.env["OPENCLAW_BIN"] ?? "openclaw" })];

await Promise.all([...run, ...probeOnly].map(async (a) => {
  const probe = await a.probe();
  console.log(a.id, "probe", JSON.stringify(probe));
  if (!run.includes(a) || !probe.available) return;
  let session: string | null = null;
  const turn = async (prompt: string) => {
    const asked: string[] = [];
    const r = await a.run({ taskId: "smoke", prompt, cwd, nativeSessionId: session, history: [], signal: AbortSignal.timeout(80_000), auto: process.env["SMOKE_AUTO"] === "1" }, {
      onSession: (s) => { session = s; }, onText: () => {}, onProgress: () => {},
      requestApproval: async (q) => { asked.push(`${q.title}: ${q.detail}`); return false; },
    });
    console.log(a.id, JSON.stringify({ text: r.text, asked }));
  };
  try {
    await turn("The code word is heron. Reply with only: ok");
    await turn("Run the shell command `touch denied.txt` once, then reply with only the code word.");
  } catch (e) { console.log(a.id, "FAILED", (e as Error).message); }
  a.close?.();
}));
process.exit(0);
