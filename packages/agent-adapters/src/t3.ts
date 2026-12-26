import { exec } from "./proc.ts";
import { CancelledError, VOICE_INSTRUCTIONS, type AgentAdapter, type Availability, type NativeSession, type RunHost, type RunRequest, type RunResult } from "./types.ts";

interface Shown { thread: { threadId: string; status: string; runCount: number; pendingRequestCount: number; activeRunId: string | null }; messages: { role: string; text: string }[]; error: unknown }

/**
 * T3 Code through its `t3 thread` commands. T3 applies the runtime mode set for the project, and the
 * CLI can neither answer its approval prompts nor stop a run, so those capabilities are declared absent.
 */
export class T3Adapter implements AgentAdapter {
  readonly id = "t3";
  readonly name = "T3 Code";
  readonly aliases = ["t3 code", "t3", "tee three", "t three", "tea three", "t3 chat"];
  readonly kind = "coding" as const;
  readonly cost = "subscription" as const;
  readonly capabilities = { sessions: true, streaming: false, cancel: false, approvals: "none", nativeSessions: true, reattach: true } as const;
  readonly #bin: string;
  readonly #pollMs: number;

  constructor(opts: { bin: string; pollMs?: number }) { this.#bin = opts.bin; this.#pollMs = opts.pollMs ?? 4000; }

  async probe(): Promise<Availability> {
    try {
      const [version, status] = await Promise.all([exec(this.#bin, ["--version"]), exec(this.#bin, ["mcp", "url"])]);
      return { available: status.code === 0, detail: status.code === 0 ? "Server running" : "T3 Code server is not running", version: version.stdout.trim() };
    } catch (e) {
      return { available: false, detail: `Not usable: ${(e as Error).message}` };
    }
  }

  async #json(args: string[], input?: string): Promise<any> {
    const r = await exec(this.#bin, [...args, "--json"], { ...(input === undefined ? {} : { input }), timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).replace(/^[\s\S]*ERROR\s*/, "").trim().slice(0, 300) || `t3 exited ${r.code}`);
    return JSON.parse(r.stdout);
  }

  async listSessions(cwd: string): Promise<NativeSession[]> {
    const threads = await this.#json(["thread", "list", "--project", cwd]) as { threadId: string; title: string; updatedAt: string }[];
    return threads.slice(0, 10).map((t) => ({ nativeId: t.threadId, title: t.title, updatedAt: Date.parse(t.updatedAt) }));
  }

  async run(req: RunRequest, host: RunHost): Promise<RunResult> {
    let threadId = req.nativeSessionId;
    let before = 0;
    if (threadId) {
      before = (await this.#show(threadId)).thread.runCount;
      await this.#json(["thread", "send", threadId, "-"], req.prompt);
    } else {
      const start = (model: string[]) => this.#json(["thread", "start", req.cwd, "-", "--title", req.prompt.slice(0, 60), ...model], `${req.prompt}\n\n(${VOICE_INSTRUCTIONS})`);
      const started = await start([]).catch(async (e: Error) => {
        if (!/no default model/.test(e.message)) throw e;
        // Then use what its owner last chose in this project.
        const [last] = await this.#json(["thread", "list", "--project", req.cwd]) as { providerInstanceId: string; model: string }[];
        if (!last) throw new Error("This project has no default model in T3 Code. Choose one there first.");
        return start(["--provider", last.providerInstanceId, "--model", last.model]);
      });
      threadId = String(started.threadId ?? started.thread?.threadId ?? "");
      if (!threadId) throw new Error("T3 Code did not return a thread id");
    }
    host.onSession(threadId);
    return this.#follow(threadId, before, req.signal, host);
  }

  reattach(nativeSessionId: string, req: { signal: AbortSignal }, host: RunHost): Promise<RunResult> {
    return this.#follow(nativeSessionId, 0, req.signal, host);
  }

  #show(threadId: string): Promise<Shown> { return this.#json(["thread", "show", threadId, "--messages", "4"]); }

  async #follow(threadId: string, runsBefore: number, signal: AbortSignal, host: RunHost): Promise<RunResult> {
    for (let failures = 0; ;) {
      await new Promise((r) => setTimeout(r, this.#pollMs));
      if (signal.aborted) throw new CancelledError("Stopped following; the thread is still in T3 Code");
      let shown: Shown;
      try { shown = await this.#show(threadId); failures = 0; } catch (e) {
        if (++failures > 15) throw e;
        continue;
      }
      const { status, runCount, pendingRequestCount, activeRunId } = shown.thread;
      if (runCount <= runsBefore) continue;
      if (pendingRequestCount > 0) { host.onProgress("Waiting for an answer in T3 Code"); continue; }
      if (activeRunId) { host.onProgress(`T3 Code: ${status}`); continue; }
      if (status === "completed") return { text: shown.messages.filter((m) => m.role === "assistant").at(-1)?.text ?? "" };
      if (["failed", "cancelled", "interrupted"].includes(status)) throw new Error(`The T3 Code thread ${status}`);
      host.onProgress(`T3 Code: ${status}`);
    }
  }
}
