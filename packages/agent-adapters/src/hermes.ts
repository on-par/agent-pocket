import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { childEnv, exec } from "./proc.ts";
import { CancelledError, VOICE_INSTRUCTIONS, type AgentAdapter, type Availability, type RunHost, type RunRequest, type RunResult } from "./types.ts";

/**
 * Hermes Agent through `hermes chat --format stream-json`. A single-query run cannot ask anyone, so Hermes
 * applies its own rules: it refuses commands it considers dangerous unless its owner configured otherwise.
 */
export class HermesAdapter implements AgentAdapter {
  readonly id = "hermes";
  readonly name = "Hermes";
  readonly aliases = ["hermes", "hermes agent", "hermies", "her mees", "ermes"];
  readonly kind = "coding" as const;
  readonly cost = "subscription" as const;
  readonly capabilities = { sessions: true, streaming: true, cancel: true, approvals: "none", nativeSessions: false, reattach: false } as const;
  readonly #bin: string;

  constructor(opts: { bin: string }) { this.#bin = opts.bin; }

  async probe(): Promise<Availability> {
    try {
      const r = await exec(this.#bin, ["--version"]);
      return { available: r.code === 0, detail: r.code === 0 ? "Installed; sign-in is not checked" : "Hermes did not start", version: r.stdout.split("\n")[0]!.trim() };
    } catch (e) {
      return { available: false, detail: `Not usable: ${(e as Error).message}` };
    }
  }

  run(req: RunRequest, host: RunHost): Promise<RunResult> {
    if (req.signal.aborted) return Promise.reject(new CancelledError());
    const args = ["chat", "--format", "stream-json", "--source", "tool", "--in", req.cwd, "--query-file", "-", ...(req.nativeSessionId ? ["--resume", req.nativeSessionId] : [])];
    return new Promise((resolve, reject) => {
      const child = spawn(this.#bin, args, { cwd: req.cwd, env: childEnv(), stdio: ["pipe", "pipe", "ignore"] });
      let result: { exit_code?: number; text?: string; error?: string } | null = null;
      const abort = () => child.kill();
      req.signal.addEventListener("abort", abort, { once: true });
      const lines = createInterface({ input: child.stdout });
      lines.on("line", (line) => {
        let m: Record<string, any>;
        try { m = JSON.parse(line) as Record<string, any>; } catch { return; }
        if (m["type"] === "text") host.onText(String(m["text"] ?? ""));
        else if (m["type"] === "tool_use") host.onProgress(`Using ${m["name"]}`);
        else if (m["type"] === "result") {
          result = m;
          if (m["session_id"]) host.onSession(String(m["session_id"]));
        }
      });
      child.on("error", reject);
      child.on("close", (code) => {
        req.signal.removeEventListener("abort", abort);
        if (req.signal.aborted) reject(new CancelledError());
        else if (!result) reject(new Error(`Hermes ended without a result (${code})`));
        else if (result.error || result.exit_code) reject(new Error(`Hermes could not finish. ${result.error ?? result.text ?? ""}`.trim()));
        else resolve({ text: result.text ?? "" });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(req.nativeSessionId ? req.prompt : `${req.prompt}\n\n(${VOICE_INSTRUCTIONS})`);
    });
  }
}
