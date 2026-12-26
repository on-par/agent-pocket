/** Decides which tool calls run without asking. Anything not recognised as harmless asks. */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type Verdict = "allow" | "ask" | "deny";

/** Resolves symlinks for the part of the path that exists, so a link cannot lead out of the project. */
export function realTarget(path: string): string {
  let head = path;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) break;
    tail.unshift(basename(head));
    head = parent;
  }
  return join(realpathSync(head), ...tail);
}

export function isInside(root: string, path: string): boolean {
  const rel = relative(realTarget(root), realTarget(isAbsolute(path) ? path : resolve(root, path)));
  return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
}

const SECRET = /(^|\/)(\.env(\..*)?|\.dev\.vars|\.npmrc|\.netrc|\.pypirc|id_(rsa|ed25519|ecdsa)[^/]*|credentials(\.json)?|auth\.json|secrets?(\.[^/]+)?|[^/]*\.(pem|p12|pfx|key|keystore|mobileprovision))$/i;
const SECRET_DIR = /(^|\/)(\.ssh|\.aws|\.gnupg|\.secrets?|secrets?)\//i;
/** Files that change what later commands or people's machines and pipelines do. */
const CONTROL = /(^|\/)(\.git|\.claude|\.codex|\.husky|\.github|\.vscode|\.circleci)(\/|$)|(^|\/)(\.gitmodules|\.mcp\.json|wrangler\.(toml|jsonc?)|vercel\.json|fly\.toml)$/i;

export function isSecretPath(path: string): boolean {
  return SECRET.test(path) || SECRET_DIR.test(path);
}

const SAFE_ARG = /^[A-Za-z0-9_./:@=,^~+-]+$/;
const GIT_READ = new Set(["status", "diff", "log", "show", "rev-parse"]);
const GIT_BAD_FLAG = /^(--output|-O|--ext-diff|--textconv|--no-index|--git-dir|--work-tree|--exec|-c$)/;

/** True only for a single read-only command with plain arguments that stay inside the project. */
export function isReadOnlyCommand(command: string, root: string): boolean {
  const parts = command.trim().split(/ +/);
  if (parts.length === 0 || !parts.every((p) => SAFE_ARG.test(p))) return false;
  const [cmd, ...args] = parts;
  for (const a of args) {
    // `HEAD:path` names a file inside a commit, so check the part after the colon too.
    const path = a.replace(/^[^:]*:/, "");
    if (a.startsWith("-") ? a.includes("/") : a.startsWith("~") || !isInside(root, path) || isSecretPath(a) || isSecretPath(path)) return false;
  }
  if (cmd === "pwd") return args.length === 0;
  if (cmd === "ls") return true;
  if (cmd === "git") return GIT_READ.has(args[0] ?? "") && !args.some((a) => GIT_BAD_FLAG.test(a));
  return false;
}

export function classifyClaudeTool(tool: string, input: Record<string, unknown>, root: string): Verdict {
  const path = String(input["file_path"] ?? input["notebook_path"] ?? input["path"] ?? root);
  switch (tool) {
    case "TodoWrite": case "TaskCreate": case "TaskUpdate": case "TaskList": case "TaskGet":
      return "allow";
    case "Read": case "Glob": case "Grep": {
      const pattern = tool === "Read" ? "" : String(input["glob"] ?? (tool === "Glob" ? input["pattern"] : "") ?? "");
      if (isSecretPath(path) || isSecretPath(pattern) || pattern.includes("..") || isAbsolute(pattern)) return "ask";
      return isInside(root, path) ? "allow" : "ask";
    }
    case "Edit": case "Write": case "NotebookEdit":
      return isInside(root, path) && !isSecretPath(path) && !CONTROL.test(path) ? "allow" : "ask";
    case "Bash":
      return isReadOnlyCommand(String(input["command"] ?? ""), root) ? "allow" : "ask";
    default:
      return "ask";
  }
}

/** Files a person decides about even in auto mode: secrets, project controls, and anything outside the project. */
export function needsPerson(tool: string, input: Record<string, unknown>, root: string): boolean {
  return ["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit"].includes(tool) && classifyClaudeTool(tool, input, root) !== "allow";
}

export function describeTool(tool: string, input: Record<string, unknown>): { title: string; detail: string } {
  if (tool === "Bash") return { title: "Run a command", detail: String(input["command"] ?? "") };
  if (tool === "Edit" || tool === "Write" || tool === "NotebookEdit") {
    const body = String(input["content"] ?? input["new_string"] ?? input["new_source"] ?? "");
    return { title: "Change a protected file", detail: `${input["file_path"] ?? input["notebook_path"]}\n\n${body}` };
  }
  if (tool === "Read") return { title: "Read a protected file", detail: String(input["file_path"] ?? "") };
  return { title: `Use ${tool}`, detail: JSON.stringify(input, null, 1) };
}
