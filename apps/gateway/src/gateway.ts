import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { CancelledError, type AgentAdapter, type ApprovalRequest, type RunHost } from "@agentpocket/agent-adapters";
import {
  AUDIO_RATE, DeviceMessage, FrameKind, MAX_AUDIO_BYTES, MAX_FRAME_BYTES, MAX_JSON_BYTES, PROTOCOL_VERSION, decodeFrame, encodeFrame, signing,
  type ApprovalView, type DeviceState, type GatewayMessage, type ListItem, type Selection, type TaskView,
} from "@agentpocket/protocol";
import { WebSocketServer, type WebSocket } from "ws";
import type { Config } from "./config.ts";
import { route, type Route } from "./router.ts";
import { spoken, type Speech } from "./speech.ts";
import type { Device, Session, Store, Task } from "./store.ts";

const AUTH_MS = 15_000;
const MAX_WAITING = 8;
const APPROVAL_MS = 5 * 60_000;
const REPLY_CHARS = 3500;
const DETAIL_BYTES = 5000;
const TTS_CHUNK = 4096;

interface Conn {
  ws: WebSocket; nonce: string; device: Device | null; audio: { stream: number; next: number; parts: Buffer[]; bytes: number } | null;
  /** From the start of a recording until its request is understood. Nothing is spoken meanwhile. */
  hearing: boolean;
  /** Raised to cut off the current utterance. */
  speech: number;
  say: Utterance[]; saying: Utterance | null;
}
/** A newer utterance with the same topic replaces an older one. */
interface Utterance { text: string; topic?: string }
interface Running { deviceId: string; abort: AbortController; agent: AgentAdapter; project: { id: string; name: string }; title: string }
interface Pending { view: ApprovalView; detail: string; deviceId: string; settle: (ok: boolean, result: string) => void }

export class Gateway {
  readonly #config: Config;
  readonly #store: Store;
  readonly #speech: Speech;
  readonly #agents: AgentAdapter[];
  readonly #server: Server;
  readonly #wss: WebSocketServer;
  readonly #conns = new Map<string, Conn>();
  readonly #waiting = new Set<WebSocket>();
  readonly #approvals = new Map<string, Pending>();
  readonly #running = new Map<string, Running>();
  readonly #missing: { agent: AgentAdapter; reason: string }[];
  /** Turns in one session run in order. */
  readonly #queues = new Map<string, Promise<void>>();
  #stream = 1;
  #closing = false;

  constructor(opts: { config: Config; store: Store; speech: Speech; agents: AgentAdapter[]; missing?: { agent: AgentAdapter; reason: string }[]; tls: { key: string; cert: string } }) {
    if (opts.agents.length === 0) throw new Error("No agent is available. Sign in to `claude` or `codex` first.");
    this.#config = opts.config; this.#store = opts.store; this.#speech = opts.speech; this.#agents = opts.agents; this.#missing = opts.missing ?? [];
    // Work that lives outside this process is followed again; the rest ended with it.
    const alive = this.#store.sentTasks().flatMap((task) => {
      const agent = this.#agents.find((a) => a.id === task.agent_id && a.capabilities.reattach && a.reattach);
      const project = this.#config.projects.find((p) => p.id === task.project_id);
      return agent && project && this.#store.device(task.device_id) && this.#store.session(task.session_id, task.device_id)?.native_id ? [{ task, agent, project }] : [];
    });
    this.#store.interruptTasks(alive.map((a) => a.task.id));
    for (const { task, agent, project } of alive) this.#start(task, agent, project, task.title, true);
    this.#server = createServer({ ...opts.tls, minVersion: "TLSv1.2" }, (_req, res) => { res.writeHead(404).end(); });
    this.#wss = new WebSocketServer({ server: this.#server, path: "/device", maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
    this.#wss.on("connection", (ws) => this.#accept(ws));
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(this.#config.port, this.#config.listen, () => resolve((this.#server.address() as AddressInfo).port));
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    for (const r of this.#running.values()) r.abort.abort();
    for (const p of [...this.#approvals.values()]) p.settle(false, "expired");
    await Promise.allSettled(this.#queues.values());
    for (const ws of this.#wss.clients) ws.terminate();
    this.#wss.close();
    await new Promise((r) => this.#server.close(r));
    for (const a of this.#agents) a.close?.();
  }

  // ---- Connection ----

  #accept(ws: WebSocket): void {
    if (this.#waiting.size >= MAX_WAITING) { ws.close(1013); return; }
    const conn: Conn = { ws, nonce: randomBytes(24).toString("hex"), device: null, audio: null, hearing: false, speech: 0, say: [], saying: null };
    this.#waiting.add(ws);
    const timer = setTimeout(() => ws.close(4001, "Not authenticated in time"), AUTH_MS);
    // A device that vanished without closing (out of range, battery) must stop counting as connected.
    let alive = true;
    const beat = setInterval(() => { if (!alive) { ws.terminate(); return; } alive = false; ws.ping(); }, 20_000);
    ws.on("pong", () => { alive = true; });
    ws.on("error", () => {});
    ws.on("close", () => {
      clearTimeout(timer); clearInterval(beat);
      this.#waiting.delete(ws);
      if (conn.device && this.#conns.get(conn.device.id) === conn) this.#conns.delete(conn.device.id);
    });
    ws.on("message", (data, binary) => {
      alive = true;
      const buf = data as Buffer;
      try {
        if (binary) { this.#onFrame(conn, buf); return; }
        if (buf.length > MAX_JSON_BYTES) { ws.close(1009); return; }
        let raw: unknown;
        try { raw = JSON.parse(buf.toString("utf8")); } catch { raw = null; }
        const parsed = DeviceMessage.safeParse(raw);
        if (!parsed.success) { this.#send(conn, { type: "error", code: "bad_message", message: "Message not understood" }); return; }
        if (conn.device) this.#onMessage(conn, parsed.data);
        else if (this.#authenticate(conn, parsed.data)) { clearTimeout(timer); this.#waiting.delete(ws); this.#welcome(conn); }
      } catch (e) {
        console.error("device message failed:", (e as Error).message);
        this.#send(conn, { type: "error", code: "internal", message: "The gateway could not handle that" });
      }
    });
    this.#send(conn, { type: "challenge", v: PROTOCOL_VERSION, nonce: conn.nonce, time: Date.now() });
  }

  #authenticate(conn: Conn, m: DeviceMessage): boolean {
    const reject = (code: string, message: string) => { this.#send(conn, { type: "error", code, message }); conn.ws.close(4003, code); return false; };
    if (m.type === "pair") {
      if (!checkSignature(m.publicKey, signing.pair(m.code, conn.nonce, m.publicKey), m.sig)) return reject("bad_signature", "Pairing signature is not valid");
      if (!this.#store.useCode(m.code)) return reject("bad_code", "Pairing code is wrong or expired");
      conn.device = this.#store.addDevice(m.name, m.publicKey);
      this.#send(conn, { type: "paired", deviceId: conn.device.id });
      return true;
    }
    if (m.type === "auth") {
      const device = this.#store.device(m.deviceId);
      if (!device || !checkSignature(device.public_key, signing.auth(device.id, conn.nonce), m.sig)) return reject("unauthorized", "This device is not paired");
      conn.device = device;
      return true;
    }
    return reject("unauthorized", "Authenticate first");
  }

  #welcome(conn: Conn): void {
    const d = conn.device!;
    this.#conns.get(d.id)?.ws.close(4002, "Replaced by a newer connection");
    this.#conns.set(d.id, conn);
    this.#send(conn, { type: "welcome", deviceId: d.id, name: d.name, time: Date.now(), selection: this.#selection(d.id), counts: this.#counts(d.id), prefs: { announce: !!d.announce, speak: !!d.speak } });
    for (const p of this.#approvals.values()) if (p.deviceId === d.id) this.#send(conn, { type: "approval", approval: p.view });
    const away = this.#store.undelivered(d.id);
    for (const t of away) this.#notify(t);
    if (away.length) this.#say(d.id, `While you were away: ${away.slice(0, 3).map((t) => this.#outcome(t, true)).join(" ")}`);
  }

  #send(conn: Conn, m: GatewayMessage): void { if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(m)); }
  #tell(deviceId: string, m: GatewayMessage): void { const c = this.#conns.get(deviceId); if (c) this.#send(c, m); }
  #state(deviceId: string, state: DeviceState, detail?: string, taskId?: string): void {
    this.#tell(deviceId, { type: "state", state, ...(detail ? { detail: ascii(detail).slice(0, 120) } : {}), ...(taskId ? { taskId } : {}) });
  }

  // ---- Views ----

  #counts(deviceId: string) {
    const mine = <T extends { deviceId: string }>(m: Map<string, T>) => [...m.values()].filter((x) => x.deviceId === deviceId).length;
    return { running: mine(this.#running), approvals: mine(this.#approvals), unread: this.#store.undelivered(deviceId).length };
  }
  #agent(id: string | null): AgentAdapter { return this.#agents.find((a) => a.id === id) ?? this.#agents[0]!; }
  #project(id: string | null) { return this.#config.projects.find((p) => p.id === id) ?? this.#config.projects[0]!; }

  /** The ones in use first, then the order of the configuration. */
  #projects(deviceId: string) {
    const recent = this.#store.recentProjects(deviceId);
    const rank = (id: string) => { const i = recent.indexOf(id); return i < 0 ? recent.length : i; };
    return [...this.#config.projects].sort((a, b) => rank(a.id) - rank(b.id));
  }

  #selection(deviceId: string): Selection {
    const d = this.#store.device(deviceId)!;
    const agent = this.#agent(d.agent_id), project = this.#project(d.project_id);
    const session = this.#current(d);
    return { mode: "manual", agentId: agent.id, agentName: agent.name, projectId: project.id, projectName: ascii(project.name), sessionId: session?.id ?? null, sessionTitle: ascii(session?.title ?? "New session") };
  }
  #current(d: Device): Session | undefined {
    const s = d.session_id ? this.#store.session(d.session_id, d.id) : undefined;
    return s && s.agent_id === this.#agent(d.agent_id).id && s.project_id === this.#project(d.project_id).id ? s : undefined;
  }
  #taskView(t: Task): TaskView {
    return { id: t.id, title: ascii(t.title), agent: this.#agent(t.agent_id).name, project: ascii(this.#project(t.project_id).name), status: t.status, progress: "", startedAt: t.started_at, endedAt: t.ended_at, text: forDevice(t.text) };
  }

  #list(deviceId: string, what: string): ListItem[] {
    const s = this.#selection(deviceId);
    switch (what) {
      case "agents": return this.#agents.map((a) => ({ id: a.id, title: a.name, selected: a.id === s.agentId }));
      case "projects": return this.#projects(deviceId).slice(0, 40).map((p) => ({ id: p.id, title: ascii(p.name).slice(0, 60), selected: p.id === s.projectId }));
      case "sessions": return this.#store.sessions(deviceId, s.agentId!, s.projectId!).map((x) => ({ id: x.id, title: ascii(x.title).slice(0, 60), selected: x.id === s.sessionId }));
      case "tasks": return this.#store.tasks(deviceId).map((t) => ({ id: t.id, title: ascii(t.title).slice(0, 60), subtitle: `${this.#agent(t.agent_id).name}, ${t.status}` }));
      case "approvals": return [...this.#approvals.values()].filter((p) => p.deviceId === deviceId).map((p) => ({ id: p.view.id, title: p.view.title }));
      default: return [];
    }
  }

  // ---- Messages ----

  #onMessage(conn: Conn, m: DeviceMessage): void {
    const id = conn.device!.id;
    // Revoked while connected.
    if (!this.#store.device(id)) { conn.ws.close(4003, "unauthorized"); return; }
    switch (m.type) {
      case "audio.start": conn.speech++; conn.hearing = true; conn.audio = { stream: m.stream, next: 0, parts: [], bytes: 0 }; this.#send(conn, { type: "state", state: "listening" }); return;
      case "audio.cancel": conn.audio = null; this.#send(conn, { type: "state", state: "ready" }); this.#heard(conn); return;
      case "audio.end": {
        const audio = conn.audio;
        conn.audio = null;
        if (!audio || audio.stream !== m.stream) { this.#heard(conn); return; }
        void this.#onSpeech(id, Buffer.concat(audio.parts)).finally(() => { if (!conn.audio) this.#heard(conn); });
        return;
      }
      case "speech.stop": conn.speech++; conn.say = []; return;
      case "text": this.#request(id, m.text); return;
      case "select": {
        const was = this.#selection(id);
        if (m.step) this.#step(id, m.step); else this.#select(id, m);
        this.#announce(id, was);
        return;
      }
      case "list": this.#send(conn, { type: "list", what: m.what, items: this.#list(id, m.what) }); return;
      case "task.get": {
        const t = this.#store.task(m.id, id);
        if (t) this.#send(conn, { type: "task", task: this.#taskView(t) });
        else this.#send(conn, { type: "error", code: "not_found", message: "That task no longer exists" });
        return;
      }
      case "task.cancel": this.#cancel(id, m.id); return;
      case "approval.decide": {
        const p = this.#approvals.get(m.id);
        if (!p || p.deviceId !== id) { this.#send(conn, { type: "approval.closed", id: m.id, result: "expired" }); return; }
        if (!checkSignature(conn.device!.public_key, signing.approval(id, m.id, p.view.nonce, m.decision), m.sig)) { this.#send(conn, { type: "error", code: "bad_signature", message: "Decision signature is not valid" }); return; }
        if (m.decision === "approve" && p.view.truncated) { this.#send(conn, { type: "error", code: "truncated", message: "Too long to review here, so it can only be denied" }); return; }
        p.settle(m.decision === "approve", m.decision === "approve" ? "approved" : "denied");
        return;
      }
      case "notification.ack": for (const n of m.ids) this.#store.delivered(n, id); this.#tell(id, { type: "counts", counts: this.#counts(id) }); return;
      case "prefs": { const d = this.#store.device(id)!; this.#store.setPrefs(id, m.announce ?? !!d.announce, m.speak ?? !!d.speak); return; }
      case "status": return;
      case "ping": this.#send(conn, { type: "pong", time: Date.now() }); return;
      case "ota.check": this.#send(conn, { type: "ota", version: null }); return;
      default: this.#send(conn, { type: "error", code: "unsupported", message: "Not supported by this gateway" });
    }
  }

  #onFrame(conn: Conn, data: Buffer): void {
    const f = decodeFrame(data);
    if (!conn.device || !f) { conn.ws.close(1008); return; }
    const a = conn.audio;
    if (f.kind !== FrameKind.MIC || !a || a.stream !== f.stream) return;
    if (f.arg !== a.next || f.payload.length % 2 !== 0) { conn.audio = null; this.#send(conn, { type: "error", code: "audio_gap", message: "Audio was interrupted. Try again." }); this.#say(conn.device.id, "Sorry, the sound broke up. Try again."); this.#heard(conn); return; }
    a.next++;
    // Past the limit the rest is dropped; the device stops recording at the same length.
    if (a.bytes + f.payload.length > MAX_AUDIO_BYTES) return;
    a.parts.push(Buffer.from(f.payload));
    a.bytes += f.payload.length;
  }

  async #onSpeech(deviceId: string, pcm: Buffer): Promise<void> {
    if (pcm.length < AUDIO_RATE * 2 * 0.3) { this.#state(deviceId, "ready", "Hold the button while you speak"); return; }
    this.#state(deviceId, "transcribing");
    try {
      const text = await this.#speech.transcribe(pcm);
      if (!text) { this.#state(deviceId, "ready", "I did not catch that"); this.#say(deviceId, "Sorry, I didn't catch that.", "hint"); return; }
      this.#request(deviceId, text);
    } catch (e) {
      console.error((e as Error).message);
      this.#state(deviceId, "error", "Speech recognition failed");
      this.#say(deviceId, "Speech recognition failed on the Mac.", "hint");
    }
  }

  #select(deviceId: string, m: { agentId?: string | null | undefined; projectId?: string | null | undefined; sessionId?: string | null | undefined; newSession?: boolean | undefined }): void {
    const d = this.#store.device(deviceId)!;
    let agent = this.#agent(d.agent_id).id, project = this.#project(d.project_id).id, session = d.session_id, moved = false;
    if (m.agentId && this.#agents.some((a) => a.id === m.agentId) && m.agentId !== agent) { agent = m.agentId; moved = true; }
    if (m.projectId && this.#config.projects.some((p) => p.id === m.projectId) && m.projectId !== project) { project = m.projectId; moved = true; }
    // Coming back to a project continues where it was left.
    if (moved) session = this.#store.sessions(deviceId, agent, project)[0]?.id ?? null;
    if (m.sessionId && this.#store.sessions(deviceId, agent, project).some((s) => s.id === m.sessionId)) session = m.sessionId;
    if (m.newSession) session = null;
    this.#store.select(deviceId, agent, project, session);
    this.#tell(deviceId, { type: "selection", selection: this.#selection(deviceId) });
  }

  #step(deviceId: string, step: 1 | -1): void {
    const all = this.#projects(deviceId), at = all.findIndex((p) => p.id === this.#selection(deviceId).projectId);
    this.#select(deviceId, { projectId: all[(at + step + all.length) % all.length]!.id });
  }

  /** Says what changed, since the screen shows it only as a colour. */
  #announce(deviceId: string, was: Selection): void {
    const now = this.#selection(deviceId), moved = now.projectId !== was.projectId, other = now.agentId !== was.agentId;
    const text = moved && other ? `${now.agentName}, in ${aloud(now.projectName)}.` : moved ? `${aloud(now.projectName)}.` : other ? `Using ${now.agentName}.` : now.sessionId === was.sessionId ? "" : now.sessionId ? "Continuing that session." : "Starting fresh.";
    if (text) this.#say(deviceId, text, "selection");
  }

  #cancel(deviceId: string, taskId?: string): boolean {
    let found = false;
    for (const [id, r] of this.#running) if (r.deviceId === deviceId && (!taskId || id === taskId)) { found = true; r.abort.abort(); }
    return found;
  }

  // ---- Tasks ----

  #request(deviceId: string, text: string): void {
    this.#tell(deviceId, { type: "transcript", text: ascii(text).slice(0, 1000) });
    const r = route(text, this.#agents.map((a) => ({ id: a.id, names: a.aliases })), this.#config.projects.map((p) => ({ id: p.id, names: [p.name, p.id] })));
    if (r.kind !== "prompt") { this.#command(deviceId, r); return; }
    const absent = this.#missing.find((m) => { const x = route(text, [{ id: m.agent.id, names: m.agent.aliases }], []); return x.kind === "prompt" && x.agentId; });
    if (absent && !r.agentId) { this.#answer(deviceId, `I can't reach ${absent.agent.name}. ${absent.reason}.`); return; }
    const was = this.#selection(deviceId);
    if (r.agentId || r.projectId) this.#select(deviceId, r);
    if (!r.text) {
      const s = this.#selection(deviceId);
      this.#state(deviceId, "ready", `Using ${s.agentName} in ${s.projectName}`);
      if (s.agentId === was.agentId && s.projectId === was.projectId) this.#say(deviceId, `Already using ${s.agentName} in ${aloud(s.projectName)}.`, "selection");
      else this.#announce(deviceId, was);
      return;
    }

    const d = this.#store.device(deviceId)!;
    const agent = this.#agent(d.agent_id), project = this.#project(d.project_id);
    let session = this.#current(d);
    if (!session) {
      session = this.#store.addSession(deviceId, agent.id, project.id, r.text.slice(0, 60));
      this.#select(deviceId, { sessionId: session.id });
    }
    const task = this.#store.addTask(session, r.text.slice(0, 80));
    this.#start(task, agent, project, r.text);
    this.#state(deviceId, "processing", `${agent.name} is working`, task.id);
    this.#tell(deviceId, { type: "counts", counts: this.#counts(deviceId) });
    const moved = project.id !== was.projectId ? ` in ${aloud(project.name)}` : "";
    this.#say(deviceId, agent.id !== was.agentId ? `Handing that to ${agent.name}${moved}.` : moved ? `On it${moved}.` : ACKS[this.#stream % ACKS.length]!, "ack");
  }

  /** Queues a turn behind the others of its session. With `follow` it is already under way elsewhere. */
  #start(task: Task, agent: AgentAdapter, project: { id: string; name: string; path: string }, prompt: string, follow = false): void {
    const abort = new AbortController(), sessionId = task.session_id;
    this.#running.set(task.id, { deviceId: task.device_id, abort, agent, project, title: prompt });
    const turn = (this.#queues.get(sessionId) ?? Promise.resolve()).then(() => this.#run(task, agent, project, prompt, abort.signal, follow));
    this.#queues.set(sessionId, turn);
    void turn.finally(() => { if (this.#queues.get(sessionId) === turn) this.#queues.delete(sessionId); });
  }

  async #run(task: Task, agent: AgentAdapter, project: { name: string; path: string }, prompt: string, signal: AbortSignal, follow: boolean): Promise<void> {
    const deviceId = task.device_id;
    let status = "completed", text = "";
    try {
      if (signal.aborted) throw new CancelledError();
      this.#store.startTask(task.id);
      const ask = (q: ApprovalRequest) => this.#ask(task, agent.name, project.name, q, signal);
      if (!follow && agent.capabilities.approvals === "none" && !this.#config.auto && !(await ask({ title: `Start ${agent.name}`, detail: `${agent.name} will use its own permission rules and will not ask again.\n\n${prompt}` }))) throw new CancelledError("Not approved");
      const native = this.#store.session(task.session_id, deviceId)?.native_id ?? null;
      const host: RunHost = {
        onSession: (n) => { this.#store.setNative(task.session_id, n); this.#store.sentTask(task.id); },
        onText: () => {},
        onProgress: (label) => this.#tell(deviceId, { type: "progress", taskId: task.id, text: ascii(label).slice(0, 80) }),
        requestApproval: ask,
      };
      const base = { taskId: task.id, cwd: project.path, signal, auto: this.#config.auto };
      const result = follow ? await agent.reattach!(native!, base, host) : await agent.run({ ...base, prompt, nativeSessionId: native, history: [] }, host);
      text = result.text.trim() || "Done.";
    } catch (e) {
      // Left as running, to be followed after the restart.
      if (this.#closing && agent.capabilities.reattach && this.#store.task(task.id, deviceId)?.sent) { this.#running.delete(task.id); return; }
      status = e instanceof CancelledError || signal.aborted ? "cancelled" : "failed";
      text = status === "cancelled" ? (agent.capabilities.cancel || !this.#store.session(task.session_id, deviceId)?.native_id ? "Cancelled." : `Stopped following. ${agent.name} may still be working on it.`) : (e as Error).message;
    }
    this.#store.endTask(task.id, status, text);
    this.#running.delete(task.id);
    this.#tell(deviceId, { type: "counts", counts: this.#counts(deviceId) });
    this.#notify(this.#store.task(task.id, deviceId)!);
    if (this.#conns.has(deviceId)) {
      this.#say(deviceId, this.#outcome(this.#store.task(task.id, deviceId)!));
      this.#tell(deviceId, { type: "reply", text: forDevice(text), taskId: task.id, final: true });
      this.#state(deviceId, status === "failed" ? "error" : "completed", undefined, task.id);
    }
  }

  /** Kept until the device acknowledges it, so work that ends while the device is away is not lost. */
  #notify(t: Task): void {
    this.#tell(t.device_id, { type: "notification", id: t.id, kind: `task.${t.status}`, title: ascii(t.title), body: ascii(t.text).slice(0, 200), taskId: t.id });
  }

  #ask(task: Task, agent: string, project: string, q: ApprovalRequest, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    const id = randomUUID(), full = visible(q.detail), truncated = full.length > DETAIL_BYTES;
    const view: ApprovalView = { id, taskId: task.id, agent, project: ascii(project), title: ascii(q.title), detail: full.slice(0, DETAIL_BYTES), truncated, nonce: randomBytes(24).toString("hex"), expiresAt: Date.now() + APPROVAL_MS };
    return new Promise((resolve) => {
      const settle = (ok: boolean, result: string) => {
        if (!this.#approvals.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.#store.logDecision(id, task.id, q.title, q.detail, result);
        const conn = this.#conns.get(task.device_id);
        if (conn) conn.say = conn.say.filter((u) => u.topic !== "approval");
        this.#tell(task.device_id, { type: "approval.closed", id, result });
        this.#tell(task.device_id, { type: "counts", counts: this.#counts(task.device_id) });
        if (!signal.aborted) this.#state(task.device_id, "processing", `${agent} is working`, task.id);
        resolve(ok);
      };
      const onAbort = () => settle(false, "cancelled");
      const timer = setTimeout(() => settle(false, "expired"), APPROVAL_MS);
      signal.addEventListener("abort", onAbort, { once: true });
      this.#approvals.set(id, { view, detail: q.detail, deviceId: task.device_id, settle });
      this.#tell(task.device_id, { type: "approval", approval: view });
      this.#state(task.device_id, "awaiting_approval", q.title, task.id);
      this.#say(task.device_id, `${agent} needs your okay in ${aloud(project)}. ${q.title}. It's on the screen.`, "approval");
      this.#tell(task.device_id, { type: "counts", counts: this.#counts(task.device_id) });
    });
  }

  // ---- Voice ----

  /** What a person wants to hear about a finished task. Names the project unless it is the one in front of them. */
  #outcome(t: Task, always = false): string {
    const where = always || t.project_id !== this.#selection(t.device_id).projectId ? aloud(this.#project(t.project_id).name) : "";
    const said = spoken(t.text);
    if (t.status === "completed") return where ? `From ${where}: ${said}` : said;
    if (t.status === "cancelled") return where ? `${where}: ${said}` : said;
    // Errors can be long and technical: the first sentence is spoken, the rest is there to read.
    return `Something went wrong${where ? ` in ${where}` : ""}. ${spoken(said.split(/(?<=[.!?:]) /)[0]!, 160)}`;
  }

  #command(deviceId: string, r: Exclude<Route, { kind: "prompt" }>): void {
    const s = this.#selection(deviceId), here = aloud(s.projectName);
    const running = [...this.#running].filter(([, x]) => x.deviceId === deviceId);
    switch (r.kind) {
      case "cancel": {
        const mine = running.filter(([, x]) => r.all || x.project.id === s.projectId);
        for (const [id] of mine) this.#cancel(deviceId, id);
        if (mine.length) this.#state(deviceId, "ready", "Cancelling");
        else this.#answer(deviceId, running.length ? `Nothing is running in ${here}. Say stop everything to stop the rest.` : "Nothing is running.");
        return;
      }
      case "new": this.#select(deviceId, { newSession: true }); this.#answer(deviceId, "Starting fresh."); return;
      case "step": this.#step(deviceId, r.step); this.#announce(deviceId, s); this.#state(deviceId, "ready"); return;
      case "unknown-project": this.#answer(deviceId, `I don't have a project called ${r.name}.`); return;
      case "projects": {
        const all = this.#projects(deviceId).map((p) => aloud(p.name)), first = all.slice(0, 8);
        this.#answer(deviceId, all.length > first.length ? `You have ${all.length} projects. The latest are ${first.join(", ")}.` : `Your projects are ${first.join(", ")}.`);
        return;
      }
      case "status": {
        const work = running.map(([, x]) => `${x.agent.name} in ${aloud(x.project.name)}, on: ${x.title.slice(0, 80)}.`).join(" ");
        this.#answer(deviceId, `You're in ${here} with ${s.agentName}. ${work ? `Working now: ${work}` : "Nothing is running."} Auto mode is ${this.#config.auto ? "on" : "off"}.`);
        return;
      }
      case "repeat": { const t = this.#store.lastFinished(deviceId); this.#answer(deviceId, t ? this.#outcome(t) : "I haven't said anything yet."); return; }
      case "show": {
        const t = this.#store.lastFinished(deviceId);
        this.#state(deviceId, "ready");
        if (t) this.#tell(deviceId, { type: "show", text: forDevice(t.text) }); else this.#say(deviceId, "There is nothing to show yet.");
        return;
      }
      case "hide": this.#tell(deviceId, { type: "hide" }); this.#state(deviceId, "ready"); return;
    }
  }

  /** An answer from the gateway itself, without an agent. */
  #answer(deviceId: string, text: string): void { this.#state(deviceId, "ready", text); this.#say(deviceId, text, "answer"); }

  /** Utterances wait for each other, and for the person to finish speaking. */
  #say(deviceId: string, text: string, topic?: string): void {
    const conn = this.#conns.get(deviceId);
    if (!conn || !text || !this.#store.device(deviceId)?.speak) return;
    if (topic) {
      conn.say = conn.say.filter((u) => u.topic !== topic);
      if (conn.saying?.topic === topic) conn.speech++;
    }
    conn.say.push({ text, ...(topic ? { topic } : {}) });
    void this.#talk(conn);
  }
  #heard(conn: Conn): void { conn.hearing = false; void this.#talk(conn); }

  async #talk(conn: Conn): Promise<void> {
    if (conn.saying) return;
    while (conn.say.length && !conn.hearing && conn.ws.readyState === conn.ws.OPEN) {
      const next = conn.say.shift()!, mine = ++conn.speech;
      conn.saying = next;
      try { await this.#speak(conn, next.text, () => conn.speech === mine && conn.ws.readyState === conn.ws.OPEN); }
      catch (e) { console.error((e as Error).message); }
      conn.saying = null;
    }
  }

  /** Resolves when the device has had time to play it, or it was cut off. */
  async #speak(conn: Conn, text: string, live: () => boolean): Promise<void> {
    const pcm = (await this.#speech.synthesize(text)).subarray(0, MAX_AUDIO_BYTES);
    if (!live()) return;
    const stream = this.#stream++, until = Date.now() + (pcm.length / (AUDIO_RATE * 2)) * 1000 + 350;
    this.#send(conn, { type: "state", state: "speaking" });
    this.#send(conn, { type: "tts.start", stream, rate: AUDIO_RATE, bytes: pcm.length });
    for (let at = 0, seq = 0; at < pcm.length && live(); at += TTS_CHUNK) {
      conn.ws.send(encodeFrame(FrameKind.TTS, stream, seq++, pcm.subarray(at, at + TTS_CHUNK)));
      while (live() && conn.ws.bufferedAmount > 32 * 1024) await new Promise((r) => setTimeout(r, 10));
    }
    this.#send(conn, { type: "tts.end", stream });
    while (live() && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  }
}

const ACKS = ["On it.", "Okay, working on it.", "Got it.", "Sure, give me a moment."];
/** Folder names as a voice should read them. */
const aloud = (name: string) => name.replace(/[-_.]+/g, " ").trim();

function checkSignature(publicKeyHex: string, message: string, sig: string): boolean {
  try {
    const point = Buffer.from(publicKeyHex, "hex");
    const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
    return verify("sha256", Buffer.from(message), key, Buffer.from(sig, "base64"));
  } catch { return false; }
}

/** The device font covers ASCII only. */
export function ascii(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2010-\u2015]/g, "-").replace(/\u2026/g, "...").replace(/[\u2022\u00b7]/g, "-")
    .replace(/\u2192/g, "->").replace(/\u00a0/g, " ").normalize("NFKD").replace(/[^\n\x20-\x7e]/g, "");
}

/** For approvals nothing may disappear: characters the device cannot draw are written as escapes. */
export function visible(text: string): string {
  return text.replace(/\t/g, "  ").replace(/[^\n\x20-\x7e]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
}

function forDevice(text: string): string {
  const t = ascii(text).replace(/\*\*|`/g, "");
  return t.length > REPLY_CHARS ? `${t.slice(0, REPLY_CHARS)}\n[Shortened]` : t;
}
