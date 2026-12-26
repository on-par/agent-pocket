import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { isReadOnlyCommand } from "./policy.ts";
import { childEnv, exec } from "./proc.ts";
import { CancelledError, VOICE_INSTRUCTIONS, type AgentAdapter, type ApprovalRequest, type Availability, type NativeSession, type RunHost, type RunRequest, type RunResult } from "./types.ts";

type Json = Record<string, any>;
interface Turn { req: RunRequest; host: RunHost; text: string; last: string; files: Map<string, string>; done: (r: RunResult) => void; fail: (e: Error) => void }

const NO_PLUGINS = ["plugins", "apps", "browser_use", "browser_use_external", "computer_use"].flatMap((f) => ["--disable", f]);

/** Codex through `codex app-server`, the JSON-RPC interface its own editor clients use. */
export class CodexAdapter implements AgentAdapter {
  readonly id = "codex";
  readonly name = "Codex";
  readonly aliases = ["codex", "codecs", "code x", "kodex", "codec", "co-dex"];
  readonly kind = "coding" as const;
  readonly cost = "subscription" as const;
  readonly capabilities = { sessions: true, streaming: true, cancel: true, approvals: "per-action", nativeSessions: true, reattach: false } as const;
  readonly #bin: string;
  readonly #model: string | undefined;
  #child: ChildProcessWithoutNullStreams | null = null;
  #ready: Promise<void> | null = null;
  #nextId = 1;
  readonly #calls = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  readonly #turns = new Map<string, Turn>();

  constructor(opts: { bin: string; model?: string }) { this.#bin = opts.bin; this.#model = opts.model; }

  async probe(): Promise<Availability> {
    try {
      const [version, login] = await Promise.all([exec(this.#bin, ["--version"]), exec(this.#bin, ["login", "status"])]);
      const detail = (login.stdout + login.stderr).trim().split("\n")[0] ?? "";
      // An API-key login would bill per token, which the user has not agreed to.
      if (/api key/i.test(detail)) return { available: false, detail: "Signed in with an API key; a ChatGPT login is required.", version: version.stdout.trim() };
      return { available: login.code === 0, detail, version: version.stdout.trim() };
    } catch (e) {
      return { available: false, detail: `Not usable: ${(e as Error).message}` };
    }
  }

  close(): void { this.#child?.kill(); }

  #start(): Promise<void> {
    this.#ready ??= (async () => {
      // Turn off plugins and every configured MCP server: their tools could act outside the sandbox and the
      // approval flow. Plugins go first; naming a plugin's server in -c makes Codex reject the whole config.
      const listed = await exec(this.#bin, [...NO_PLUGINS, "mcp", "list", "--json"]);
      if (listed.code !== 0) throw new Error("Could not list Codex MCP servers, so they cannot be turned off");
      const servers = (JSON.parse(listed.stdout || "[]") as { name: string }[]).map((s) => s.name);
      const off = servers.flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]);
      const child = spawn(this.#bin, [...NO_PLUGINS, "app-server", ...off, "-c", "notify=[]"], { env: childEnv(), stdio: ["pipe", "pipe", "pipe"] });
      this.#child = child;
      child.stderr.resume();
      child.stdin.on("error", () => {});
      createInterface({ input: child.stdout }).on("line", (line) => this.#onLine(line));
      const lost = (why: string) => {
        if (this.#child !== child) return;
        this.#child = null;
        this.#ready = null;
        const error = new Error(why);
        for (const c of this.#calls.values()) c.reject(error);
        this.#calls.clear();
        for (const t of this.#turns.values()) t.fail(error);
        this.#turns.clear();
      };
      child.on("error", (e) => lost(`Codex could not start: ${e.message}`));
      child.on("close", (code) => lost(`Codex app-server exited (${code})`));
      await this.#call("initialize", { clientInfo: { name: "agentpocket", title: "AgentPocket", version: "0.1.0" }, capabilities: null });
      this.#send({ method: "initialized" });
    })().catch((e) => { this.#ready = null; throw e; });
    return this.#ready;
  }

  #send(message: Json): void { this.#child?.stdin.write(JSON.stringify(message) + "\n"); }

  #call(method: string, params: Json): Promise<Json> {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      this.#calls.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
  }

  #onLine(line: string): void {
    let msg: Json;
    try { msg = JSON.parse(line) as Json; } catch { return; }
    if (msg["id"] !== undefined && msg["method"]) { void this.#onServerRequest(msg); return; }
    if (msg["id"] !== undefined) {
      const call = this.#calls.get(msg["id"]);
      this.#calls.delete(msg["id"]);
      if (msg["error"]) call?.reject(new Error(msg["error"].message ?? "Codex error"));
      else call?.resolve(msg["result"] ?? {});
      return;
    }
    const p = (msg["params"] ?? {}) as Json;
    const turn = this.#turns.get(p["threadId"]);
    if (!turn) return;
    if (msg["method"] === "item/agentMessage/delta") {
      turn.host.onText(p["delta"]);
    } else if (msg["method"] === "item/started") {
      const item = p["item"] as Json;
      if (item["type"] === "commandExecution") turn.host.onProgress(`Running ${String(item["command"]).slice(0, 60)}`);
      if (item["type"] === "fileChange") {
        const diff = (item["changes"] as Json[] ?? []).map((c) => `${c["path"]}\n${c["diff"] ?? ""}`).join("\n\n");
        turn.files.set(item["id"], diff);
        turn.host.onProgress("Editing files");
      }
    } else if (msg["method"] === "item/completed") {
      const item = p["item"] as Json;
      if (item["type"] === "agentMessage") turn.last = item["text"];
    } else if (msg["method"] === "turn/completed") {
      this.#turns.delete(p["threadId"]);
      const { status, error } = p["turn"] as Json;
      if (status === "completed") turn.done({ text: turn.last });
      else if (status === "interrupted") turn.fail(new CancelledError());
      else turn.fail(new Error(error?.message ?? `Codex turn ${status}`));
    }
  }

  async #onServerRequest(msg: Json): Promise<void> {
    const p = (msg["params"] ?? {}) as Json;
    const turn = this.#turns.get(p["threadId"]);
    const reply = (result: Json) => this.#send({ id: msg["id"], result });
    const ask = async (r: ApprovalRequest) => (turn ? turn.host.requestApproval(r) : false);
    switch (msg["method"]) {
      case "item/commandExecution/requestApproval": {
        const command = String(p["command"] ?? "");
        const network = p["networkApprovalContext"] as Json | null | undefined;
        const plain = unwrapShell(command);
        if (turn && !network && !p["reason"] && p["kind"] === "command" && plain && isReadOnlyCommand(plain, turn.req.cwd)) return reply({ decision: "accept" });
        const extra = [network ? `Network access: ${JSON.stringify(network)}` : "", p["reason"] ? `Reason: ${p["reason"]}` : ""].filter(Boolean).join("\n");
        return reply({ decision: (await ask({ title: network ? "Use the network" : "Run a command", detail: [command, extra].filter(Boolean).join("\n\n") })) ? "accept" : "decline" });
      }
      case "item/fileChange/requestApproval": {
        // Edits inside the project are sandboxed already; Codex asks here only for a wider write.
        const detail = [p["reason"], p["grantRoot"] ? `Folder: ${p["grantRoot"]}` : "", turn?.files.get(p["itemId"])].filter(Boolean).join("\n\n");
        return reply({ decision: (await ask({ title: "Change files", detail: detail || "File change" })) ? "accept" : "decline" });
      }
      case "item/permissions/requestApproval":
        return reply({ permissions: {}, scope: "turn" });
      case "mcpServer/elicitation/request":
        return reply({ action: "decline", content: null });
      default:
        this.#send({ id: msg["id"], error: { code: -32601, message: "Not supported by AgentPocket" } });
    }
  }

  async listSessions(cwd: string): Promise<NativeSession[]> {
    await this.#start();
    const r = await this.#call("thread/list", { cwd, limit: 10 });
    return ((r["data"] ?? []) as Json[]).map((t) => ({ nativeId: t["id"], title: String(t["name"] ?? t["preview"] ?? "Codex session").slice(0, 80), updatedAt: Number(t["updatedAt"] ?? 0) * 1000 }));
  }

  async run(req: RunRequest, host: RunHost): Promise<RunResult> {
    await this.#start();
    const settings: Json = {
      cwd: req.cwd, sandbox: "workspace-write",
      developerInstructions: VOICE_INSTRUCTIONS,
      // auto_review is Codex's own reviewer. The sandbox stays the same either way.
      ...(req.auto ? { approvalPolicy: "on-request", approvalsReviewer: "auto_review" } : { approvalPolicy: "untrusted", approvalsReviewer: "user" }),
      ...(this.#model ? { model: this.#model } : {}),
    };
    const opened = req.nativeSessionId
      ? await this.#call("thread/resume", { threadId: req.nativeSessionId, excludeTurns: true, ...settings })
      : await this.#call("thread/start", settings);
    const threadId = String(opened["thread"].id);
    host.onSession(threadId);
    if (req.signal.aborted) throw new CancelledError();

    let turnId = "";
    const interrupt = () => { if (turnId) this.#call("turn/interrupt", { threadId, turnId }).catch(() => {}); };
    const finished = new Promise<RunResult>((done, fail) => {
      this.#turns.set(threadId, { req, host, text: "", last: "", files: new Map(), done, fail });
    });
    finished.catch(() => {});
    req.signal.addEventListener("abort", interrupt, { once: true });
    try {
      const started = await this.#call("turn/start", {
        threadId, input: [{ type: "text", text: req.prompt, text_elements: [] }],
        sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: true },
      });
      turnId = started["turn"].id;
      if (req.signal.aborted) interrupt();
      return await finished;
    } finally {
      this.#turns.delete(threadId);
      req.signal.removeEventListener("abort", interrupt);
    }
  }
}

/** Codex reports `/bin/zsh -lc '<command>'`. Returns the inner command only when quoting is trivial. */
export function unwrapShell(command: string): string | null {
  const m = /^(?:\/bin\/)?(?:zsh|bash|sh) -l?c (?:'([^'"\\$`]*)'|"([^'"\\$`]*)"|([^\s'"\\$`]+))$/.exec(command);
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : command;
}
