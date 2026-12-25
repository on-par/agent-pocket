import { randomUUID } from "node:crypto";
import { exec } from "./proc.ts";
import { CancelledError, type AgentAdapter, type Availability, type RunHost, type RunRequest, type RunResult } from "./types.ts";

/** OpenClaw through `openclaw agent --json`, which runs one turn on a configured OpenClaw gateway. */
export class OpenClawAdapter implements AgentAdapter {
  readonly id = "openclaw";
  readonly name = "OpenClaw";
  readonly aliases = ["openclaw", "open claw", "open claude", "open clause"];
  readonly kind = "chat" as const;
  readonly cost = "subscription" as const;
  readonly capabilities = { sessions: true, streaming: false, cancel: false, approvals: "none", nativeSessions: false, reattach: false } as const;
  readonly #bin: string;

  constructor(opts: { bin: string }) { this.#bin = opts.bin; }

  async probe(): Promise<Availability> {
    try {
      const r = await exec(this.#bin, ["health", "--json"], { timeoutMs: 15_000 });
      return r.code === 0 ? { available: true, detail: "Gateway healthy" } : { available: false, detail: "Installed, but its gateway is not configured or not running" };
    } catch (e) { return { available: false, detail: `Not usable: ${(e as Error).message}` }; }
  }

  async run(req: RunRequest, host: RunHost): Promise<RunResult> {
    const session = req.nativeSessionId ?? randomUUID();
    host.onSession(session);
    // --message=<text> keeps a prompt that starts with a dash from being read as an option.
    const r = await exec(this.#bin, ["agent", "--session-id", session, `--message=${req.prompt}`, "--json"], { timeoutMs: 610_000 });
    if (req.signal.aborted) throw new CancelledError("Stopped waiting; OpenClaw may have finished the turn");
    if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").at(-1)?.slice(0, 300) || "OpenClaw failed");
    const out = JSON.parse(r.stdout) as { result?: { payloads?: { text?: string }[] } };
    return { text: (out.result?.payloads ?? []).map((p) => p.text ?? "").join("\n").trim() };
  }
}
