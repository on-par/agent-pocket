import { createHash, randomInt, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export interface Device { id: string; name: string; public_key: string; agent_id: string | null; project_id: string | null; session_id: string | null; announce: number; speak: number }
export interface Session { id: string; device_id: string; agent_id: string; project_id: string; native_id: string | null; title: string; updated_at: number }
export interface Task { id: string; device_id: string; session_id: string; agent_id: string; project_id: string; title: string; status: string; text: string; started_at: number; ended_at: number | null; delivered: number; sent: number }

const PAIR_TTL = 5 * 60_000;
const MAX_FAILURES = 5;
const hash = (code: string) => createHash("sha256").update(code).digest("hex");

export class Store {
  readonly #db: DatabaseSync;

  constructor(file: string) {
    this.#db = new DatabaseSync(file);
    this.#db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS codes(hash TEXT PRIMARY KEY, expires_at INTEGER, failures INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT, public_key TEXT, agent_id TEXT, project_id TEXT, session_id TEXT, announce INTEGER DEFAULT 1, speak INTEGER DEFAULT 1, created_at INTEGER);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, device_id TEXT, agent_id TEXT, project_id TEXT, native_id TEXT, title TEXT, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, device_id TEXT, session_id TEXT, agent_id TEXT, project_id TEXT, title TEXT, status TEXT, text TEXT DEFAULT '', started_at INTEGER, ended_at INTEGER, delivered INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS decisions(id TEXT, task_id TEXT, title TEXT, detail TEXT, result TEXT, at INTEGER);
    `);
    // Added after the first release.
    if (!this.#all<{ name: string }>("PRAGMA table_info(tasks)").some((c) => c.name === "sent")) this.#db.exec("ALTER TABLE tasks ADD COLUMN sent INTEGER DEFAULT 0");
  }

  close(): void { this.#db.close(); }
  #get<T>(sql: string, ...args: (string | number | null)[]): T | undefined { return this.#db.prepare(sql).get(...args) as T | undefined; }
  #all<T>(sql: string, ...args: (string | number | null)[]): T[] { return this.#db.prepare(sql).all(...args) as T[]; }
  #run(sql: string, ...args: (string | number | null)[]): number { return Number(this.#db.prepare(sql).run(...args).changes); }

  /** Creates the only valid pairing code, replacing any earlier one. */
  createCode(): string {
    const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
    this.#run("DELETE FROM codes");
    this.#run("INSERT INTO codes(hash, expires_at) VALUES(?,?)", hash(code), Date.now() + PAIR_TTL);
    return code;
  }

  /** True once per code. A few wrong guesses burn the outstanding code. */
  useCode(code: string): boolean {
    if (this.#run("DELETE FROM codes WHERE hash=? AND expires_at>? AND failures<?", hash(code), Date.now(), MAX_FAILURES) === 1) return true;
    this.#run("UPDATE codes SET failures=failures+1");
    return false;
  }

  addDevice(name: string, publicKey: string): Device {
    const id = randomUUID();
    this.#run("INSERT INTO devices(id,name,public_key,created_at) VALUES(?,?,?,?)", id, name, publicKey, Date.now());
    return this.device(id)!;
  }
  device(id: string): Device | undefined { return this.#get("SELECT * FROM devices WHERE id=?", id); }
  devices(): Device[] { return this.#all("SELECT * FROM devices"); }
  removeDevice(id: string): boolean { return this.#run("DELETE FROM devices WHERE id=?", id) === 1; }
  select(id: string, agent: string | null, project: string | null, session: string | null): void {
    this.#run("UPDATE devices SET agent_id=?, project_id=?, session_id=? WHERE id=?", agent, project, session, id);
  }
  setPrefs(id: string, announce: boolean, speak: boolean): void { this.#run("UPDATE devices SET announce=?, speak=? WHERE id=?", +announce, +speak, id); }

  addSession(device: string, agent: string, project: string, title: string): Session {
    const id = randomUUID();
    this.#run("INSERT INTO sessions VALUES(?,?,?,?,NULL,?,?)", id, device, agent, project, title, Date.now());
    return this.session(id, device)!;
  }
  session(id: string, device: string): Session | undefined { return this.#get("SELECT * FROM sessions WHERE id=? AND device_id=?", id, device); }
  sessions(device: string, agent: string, project: string): Session[] {
    return this.#all("SELECT * FROM sessions WHERE device_id=? AND agent_id=? AND project_id=? ORDER BY updated_at DESC LIMIT 12", device, agent, project);
  }
  /** Projects this device has worked in, latest first. */
  recentProjects(device: string): string[] {
    return this.#all<{ project_id: string }>("SELECT project_id FROM sessions WHERE device_id=? GROUP BY project_id ORDER BY MAX(updated_at) DESC", device).map((r) => r.project_id);
  }
  setNative(id: string, native: string): void { this.#run("UPDATE sessions SET native_id=?, updated_at=? WHERE id=?", native, Date.now(), id); }

  addTask(session: Session, title: string): Task {
    const id = randomUUID();
    this.#run("INSERT INTO tasks(id,device_id,session_id,agent_id,project_id,title,status,started_at) VALUES(?,?,?,?,?,?,'queued',?)", id, session.device_id, session.id, session.agent_id, session.project_id, title, Date.now());
    return this.task(id, session.device_id)!;
  }
  task(id: string, device: string): Task | undefined { return this.#get("SELECT * FROM tasks WHERE id=? AND device_id=?", id, device); }
  tasks(device: string): Task[] { return this.#all("SELECT * FROM tasks WHERE device_id=? ORDER BY started_at DESC LIMIT 12", device); }
  lastFinished(device: string): Task | undefined { return this.#get("SELECT * FROM tasks WHERE device_id=? AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1", device); }
  startTask(id: string): void { this.#run("UPDATE tasks SET status='running' WHERE id=?", id); }
  endTask(id: string, status: string, text: string): void { this.#run("UPDATE tasks SET status=?, text=?, ended_at=? WHERE id=?", status, text, Date.now(), id); }
  /** The agent has the request, so its answer can be fetched after a restart without sending it again. */
  sentTask(id: string): void { this.#run("UPDATE tasks SET sent=1 WHERE id=?", id); }
  sentTasks(): Task[] { return this.#all("SELECT * FROM tasks WHERE status='running' AND sent=1 ORDER BY started_at"); }
  /** Turns that were running when the gateway stopped. They are never run again automatically. */
  interruptTasks(except: string[] = []): void { this.#run("UPDATE tasks SET status='interrupted', text='The gateway restarted before this finished.', ended_at=? WHERE status IN ('queued','running') AND id NOT IN (SELECT value FROM json_each(?))", Date.now(), JSON.stringify(except)); }
  undelivered(device: string): Task[] { return this.#all("SELECT * FROM tasks WHERE device_id=? AND delivered=0 AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 12", device); }
  delivered(id: string, device: string): void { this.#run("UPDATE tasks SET delivered=1 WHERE id=? AND device_id=?", id, device); }

  logDecision(id: string, task: string, title: string, detail: string, result: string): void { this.#run("INSERT INTO decisions VALUES(?,?,?,?,?,?)", id, task, title, detail, result, Date.now()); }
}
