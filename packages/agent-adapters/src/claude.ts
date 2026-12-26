import { listSessions, query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { classifyClaudeTool, describeTool, needsPerson } from "./policy.ts";
import { childEnv, exec } from "./proc.ts";
import { CancelledError, VOICE_INSTRUCTIONS, type AgentAdapter, type Availability, type NativeSession, type RunHost, type RunRequest, type RunResult } from "./types.ts";

const TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit", "Bash", "WebSearch", "WebFetch", "TodoWrite"];

/** Claude Code through the official Agent SDK, using the login of the installed `claude` binary. */
export class ClaudeAdapter implements AgentAdapter {
  readonly id = "claude";
  readonly name = "Claude Code";
  readonly aliases = ["claude code", "claude", "cloud code", "clod code", "claud code", "clawed code", "quad code"];
  readonly kind = "coding" as const;
  readonly cost = "subscription" as const;
  readonly capabilities = { sessions: true, streaming: true, cancel: true, approvals: "per-action", nativeSessions: true, reattach: false } as const;
  readonly #bin: string;
  readonly #model: string | undefined;

  constructor(opts: { bin: string; model?: string }) { this.#bin = opts.bin; this.#model = opts.model; }

  async probe(): Promise<Availability> {
    try {
      const env = childEnv({ keepClaudeToken: true });
      const version = (await exec(this.#bin, ["--version"])).stdout.trim();
      if (env["CLAUDE_CODE_OAUTH_TOKEN"]) return { available: true, detail: "Signed in (setup token)", version };
      const status = JSON.parse((await exec(this.#bin, ["auth", "status"])).stdout) as { loggedIn?: boolean };
      return status.loggedIn ? { available: true, detail: "Signed in", version } : { available: false, detail: "Not signed in. Run `claude` once.", version };
    } catch (e) {
      return { available: false, detail: `Not usable: ${(e as Error).message}` };
    }
  }

  async listSessions(cwd: string): Promise<NativeSession[]> {
    const sessions = await listSessions({ dir: cwd, limit: 10 });
    return sessions.map((s) => ({ nativeId: s.sessionId, title: s.summary, updatedAt: s.lastModified }));
  }

  async run(req: RunRequest, host: RunHost): Promise<RunResult> {
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    req.signal.addEventListener("abort", abort, { once: true });
    const options: Options = {
      cwd: req.cwd,
      pathToClaudeCodeExecutable: this.#bin,
      abortController,
      env: childEnv({ keepClaudeToken: true }),
      // No settings files: a repository or user allowlist must not be able to pre-approve a voice-triggered action.
      settingSources: [],
      strictMcpConfig: true,
      // "auto" is Claude Code's own safety classifier. What it does not settle still reaches canUseTool.
      permissionMode: req.auto ? "auto" : "default",
      tools: TOOLS,
      includePartialMessages: true,
      systemPrompt: { type: "preset", preset: "claude_code", append: VOICE_INSTRUCTIONS },
      ...(this.#model ? { model: this.#model } : {}),
      ...(req.nativeSessionId ? { resume: req.nativeSessionId } : {}),
      hooks: {
        // Claude Code approves in-project reads by itself; this hook sends the ones we protect to canUseTool.
        PreToolUse: [{
          hooks: [async (input) => {
            if (input.hook_event_name !== "PreToolUse") return {};
            const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
            if (req.auto && !needsPerson(input.tool_name, toolInput, req.cwd)) return {};
            const verdict = classifyClaudeTool(input.tool_name, toolInput, req.cwd);
            return verdict === "allow" ? {} : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: verdict } };
          }],
        }],
      },
      canUseTool: async (tool, input) => {
        if (classifyClaudeTool(tool, input, req.cwd) === "allow") return { behavior: "allow", updatedInput: input };
        const ok = await host.requestApproval(describeTool(tool, input));
        return ok ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "The user did not approve this action. Do not try another way to do it; report that it was not approved." };
      },
    };
    try {
      let session = "";
      for await (const message of query({ prompt: req.prompt, options })) {
        if ("session_id" in message && message.session_id && message.session_id !== session) {
          session = message.session_id;
          host.onSession(session);
        }
        if (message.type === "stream_event" && message.event.type === "content_block_delta" && message.event.delta.type === "text_delta") {
          host.onText(message.event.delta.text);
        } else if (message.type === "assistant") {
          for (const block of message.message.content) {
            if (block.type === "tool_use") host.onProgress(progressLabel(block.name, block.input as Record<string, unknown>));
          }
        } else if (message.type === "result") {
          if (message.subtype === "success" && !message.is_error) return { text: message.result };
          throw new Error(message.subtype === "success" ? message.result : `Claude Code stopped: ${message.subtype}`);
        }
      }
      throw new Error("Claude Code ended without a result");
    } catch (e) {
      if (req.signal.aborted) throw new CancelledError();
      throw e;
    } finally {
      req.signal.removeEventListener("abort", abort);
    }
  }
}

function progressLabel(tool: string, input: Record<string, unknown>): string {
  const file = String(input["file_path"] ?? "").split("/").pop();
  if (tool === "Bash") return `Running ${String(input["command"] ?? "").slice(0, 60)}`;
  if (tool === "Read") return `Reading ${file}`;
  if (tool === "Edit" || tool === "Write") return `Editing ${file}`;
  return tool;
}
