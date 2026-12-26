import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";

export const HOME = process.env["AGENTPOCKET_HOME"] ?? join(homedir(), ".agentpocket");

const Config = z.object({
  /** Loopback unless the owner opens it to the LAN; the device then needs TLS and a paired key. */
  listen: z.string().default("127.0.0.1"),
  port: z.number().int().default(8788),
  /** Name the device connects to. The TLS certificate is issued for it. */
  host: z.string().regex(/^[A-Za-z0-9.-]+$/),
  model: z.string().default("ggml-small.en-q5_1.bin"),
  voice: z.string().optional(),
  /** The only folders agents may be started in. */
  projects: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/), name: z.string(), path: z.string() })).default([]),
  /** Every Git repository directly inside these folders is a project too. */
  roots: z.array(z.string()).default([]),
  /** Let each agent's own reviewer decide routine actions. Off, every action that is not plainly harmless asks. */
  auto: z.boolean().default(false),
});
export type Config = z.infer<typeof Config>;

export function loadConfig(): Config {
  const file = join(HOME, "config.json");
  if (!existsSync(file)) throw new Error(`Missing ${file}. Run: npm run pocket -- init <project folder>...`);
  const config = Config.parse(JSON.parse(readFileSync(file, "utf8")));
  for (const p of config.projects) p.path = realpathSync(p.path);
  addRepositories(config);
  if (config.projects.length === 0) throw new Error("No projects. Run: npm run pocket -- add-project <folder>");
  return config;
}

export const slug = (s: string) => s.replace(/[^A-Za-z0-9_.-]+/g, "-");

/** Appends the repositories found in the roots, most recently used first. Worktrees, whose .git is a file, are left out. */
export function addRepositories(config: Pick<Config, "projects" | "roots">): void {
  const found: { path: string; at: number }[] = [];
  for (const root of config.roots) {
    try {
      for (const e of readdirSync(root, { withFileTypes: true })) {
        const git = join(root, e.name, ".git");
        if (!e.isDirectory() || e.name.startsWith(".") || !statSync(git, { throwIfNoEntry: false })?.isDirectory()) continue;
        found.push({ path: realpathSync(join(root, e.name)), at: (statSync(join(git, "index"), { throwIfNoEntry: false }) ?? statSync(git)).mtimeMs });
      }
    } catch (e) { console.error(`Skipping ${root}: ${(e as Error).message}`); }
  }
  for (const { path } of found.sort((a, b) => b.at - a.at)) {
    if (config.projects.some((p) => p.path === path)) continue;
    const name = basename(path);
    let id = slug(name);
    for (let n = 2; config.projects.some((p) => p.id === id); n++) id = `${slug(name)}-${n}`;
    config.projects.push({ id, name, path });
  }
}

export function saveConfig(config: z.input<typeof Config>): void {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  chmodSync(HOME, 0o700);
  writeFileSync(join(HOME, "config.json"), JSON.stringify(Config.parse(config), null, 2) + "\n", { mode: 0o600 });
}

/** A self-signed certificate. The device receives it over USB and trusts nothing else. */
export function loadTls(host: string, home = HOME): { key: string; cert: string } {
  const keyFile = join(home, "tls-key.pem"), certFile = join(home, "tls-cert.pem");
  if (!existsSync(keyFile) || !existsSync(certFile)) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const cnf = join(home, "tls.cnf");
    writeFileSync(cnf, `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=AgentPocket gateway\n[ext]\nsubjectAltName=DNS:${host}\nbasicConstraints=critical,CA:TRUE\n`);
    execFileSync("/usr/bin/openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", keyFile]);
    chmodSync(keyFile, 0o600);
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-new", "-key", keyFile, "-sha256", "-days", "3650", "-config", cnf, "-out", certFile]);
  }
  return { key: readFileSync(keyFile, "utf8"), cert: readFileSync(certFile, "utf8") };
}
