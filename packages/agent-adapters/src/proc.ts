import { spawn } from "node:child_process";

/** Child environment without variables that belong to the gateway or to a surrounding agent session. */
export function childEnv(extra: { keepClaudeToken?: boolean } = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(AGENTPOCKET_|T3CODE_|OPENAI_|ANTHROPIC_|CLAUDE)/.test(key)) continue;
    env[key] = value;
  }
  if (extra.keepClaudeToken && process.env["CLAUDE_CODE_OAUTH_TOKEN"]) {
    env["CLAUDE_CODE_OAUTH_TOKEN"] = process.env["CLAUDE_CODE_OAUTH_TOKEN"];
  }
  return env;
}

export interface ExecResult { code: number | null; stdout: string; stderr: string }

/** Runs a program with an argument array. No shell is involved, so arguments are never interpreted. */
export function exec(file: string, args: string[], opts: { input?: string; timeoutMs?: number; cwd?: string; signal?: AbortSignal } = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: opts.cwd, env: childEnv(), stdio: ["pipe", "pipe", "pipe"], signal: opts.signal, timeout: opts.timeoutMs ?? 20_000 });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => { if (stdout.length < 8_000_000) stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d: string) => { if (stderr.length < 100_000) stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
  });
}
