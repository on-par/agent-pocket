import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CancelledError, HermesAdapter, T3Adapter, UnsupportedAdapter, type AgentAdapter } from "@agentpocket/agent-adapters";
import { FrameKind, decodeFrame, encodeFrame, signing } from "@agentpocket/protocol";
import { WebSocket } from "ws";
import { addRepositories, loadTls } from "../../apps/gateway/src/config.ts";
import { Gateway } from "../../apps/gateway/src/gateway.ts";
import { route } from "../../apps/gateway/src/router.ts";
import { cleanTranscript, spoken } from "../../apps/gateway/src/speech.ts";
import { Store } from "../../apps/gateway/src/store.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "agentpocket-gw-")));
const tls = loadTls("localhost", home);
const store = new Store(join(home, "db.sqlite"));
let release = () => {};

/** Echoes; "approve: X" asks first, "wait" blocks until released or cancelled. */
const fake = (id: string, name: string): AgentAdapter => ({
  id, name, aliases: [name.toLowerCase()], kind: "coding", cost: "local",
  capabilities: { sessions: true, streaming: false, cancel: true, approvals: "per-action", nativeSessions: false, reattach: false },
  probe: async () => ({ available: true, detail: "" }),
  run: async (req, host) => {
    host.onSession(req.nativeSessionId ?? `native-${req.taskId}`);
    if (req.prompt.startsWith("approve:")) {
      const ok = await host.requestApproval({ title: "Run a command", detail: req.prompt.slice(8) });
      if (req.signal.aborted) throw new CancelledError();
      return { text: `approved=${ok}` };
    }
    if (req.prompt === "fail") throw new Error("It broke. Stack: a, b, c");
    if (req.prompt === "wait") await new Promise<void>((ok, no) => { release = ok; req.signal.addEventListener("abort", () => no(new CancelledError())); });
    return { text: `${id} heard ${req.prompt} resumed=${req.nativeSessionId !== null}` };
  },
});

const said: string[] = [];
const gateway = new Gateway({
  config: { listen: "127.0.0.1", port: 0, host: "localhost", model: "", projects: [{ id: "one", name: "One", path: home }, { id: "two", name: "Two", path: home }], roots: [], auto: false },
  store, tls, agents: [fake("claude", "Claude"), fake("codex", "Codex")],
  missing: [{ agent: new UnsupportedAdapter("grok", "Grok Bot", ["grok bot"], ""), reason: "No way in" }],
  speech: { transcribe: async (pcm) => `audio ${pcm.length}`, synthesize: async (text) => { said.push(text); return Buffer.alloc(3200, 1); } },
});
let port = 0;
before(async () => { port = await gateway.listen(); });
after(async () => { await gateway.close(); store.close(); });

const keys = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const j = publicKey.export({ format: "jwk" });
  return { privateKey, publicKey: `04${Buffer.from(j.x!, "base64url").toString("hex")}${Buffer.from(j.y!, "base64url").toString("hex")}` };
};
const sign = (key: KeyObject, text: string) => createSign("sha256").update(text).sign(key, "base64");

class Device {
  readonly ws: WebSocket;
  readonly inbox: any[] = [];
  readonly frames: Buffer[] = [];
  closed = false;
  constructor(at = port) {
    this.ws = new WebSocket(`wss://localhost:${at}/device`, { ca: tls.cert });
    this.ws.on("message", (d, bin) => { if (bin) this.frames.push(d as Buffer); else this.inbox.push(JSON.parse(String(d))); });
    this.ws.on("close", () => { this.closed = true; });
  }
  send(m: object) { this.ws.send(JSON.stringify(m)); }
  /** Removes and returns the first message that matches. */
  async next(type: string, match: (m: any) => boolean = () => true): Promise<any> {
    for (const end = Date.now() + 3000; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) {
      const i = this.inbox.findIndex((m) => m.type === type && match(m));
      if (i >= 0) return this.inbox.splice(i, 1)[0];
    }
    throw new Error(`No ${type}; have ${JSON.stringify(this.inbox)}`);
  }
}

async function paired() {
  const k = keys(), d = new Device(), code = store.createCode();
  const { nonce } = await d.next("challenge");
  d.send({ type: "pair", v: 1, code, publicKey: k.publicKey, sig: sign(k.privateKey, signing.pair(code, nonce, k.publicKey)), name: "Test", hw: "sim" });
  const { deviceId } = await d.next("paired");
  await d.next("welcome");
  return { d, k, deviceId, code };
}
async function reconnect(k: ReturnType<typeof keys>, deviceId: string) {
  const d = new Device();
  const { nonce } = await d.next("challenge");
  d.send({ type: "auth", v: 1, deviceId, sig: sign(k.privateKey, signing.auth(deviceId, nonce)) });
  return d;
}

test("pairing codes work once, and wrong guesses burn them", async () => {
  const { code } = await paired();
  assert.equal(store.useCode(code), false);
  const next = store.createCode();
  for (let i = 0; i < 5; i++) store.useCode("x");
  assert.equal(store.useCode(next), false);
});

test("a paired key reconnects; another key and unauthenticated messages do not", async () => {
  const { k, deviceId } = await paired();
  await (await reconnect(k, deviceId)).next("welcome");
  assert.equal((await (await reconnect(keys(), deviceId)).next("error")).code, "unauthorized");
  const d = new Device();
  await d.next("challenge");
  d.send({ type: "text", text: "hello" });
  assert.equal((await d.next("error")).code, "unauthorized");
});

test("speech becomes a task, resumes its session, and is spoken", async () => {
  const { d } = await paired();
  d.send({ type: "audio.start", stream: 5 });
  for (let i = 0; i < 10; i++) d.ws.send(encodeFrame(FrameKind.MIC, 5, i, Buffer.alloc(2048)));
  d.send({ type: "audio.end", stream: 5 });
  assert.equal((await d.next("transcript")).text, "audio 20480");
  assert.equal((await d.next("reply")).text, "claude heard audio 20480 resumed=false");
  // The acknowledgement, then the result.
  await d.next("tts.end");
  await d.next("tts.end");
  assert.equal(d.frames.reduce((n, f) => n + decodeFrame(f)!.payload.length, 0), 6400);
  assert.equal(said.at(-1), "claude heard audio 20480 resumed=false");
  d.send({ type: "text", text: "again" });
  assert.match((await d.next("reply")).text, /resumed=true/);
});

test("voice routing switches agent, project and session", async () => {
  const { d } = await paired();
  d.send({ type: "text", text: "Ask Codex to say hi" });
  assert.equal((await d.next("reply")).text, "codex heard say hi resumed=false");
  d.send({ type: "text", text: "Switch to project two." });
  assert.equal((await d.next("selection", (m) => m.selection.projectId === "two")).selection.agentId, "codex");
});

test("an approval needs a valid signature, and denial or a long action is never approved", async () => {
  const { d, k, deviceId } = await paired();
  const decide = (a: any, decision: "approve" | "deny", key = k.privateKey) => d.send({ type: "approval.decide", id: a.id, decision, sig: sign(key, signing.approval(deviceId, a.id, a.nonce, decision)) });
  d.send({ type: "text", text: "approve: rm \u202e x" });
  let { approval } = await d.next("approval");
  assert.equal(approval.detail.trim(), "rm \\u{202e} x");
  decide(approval, "approve", keys().privateKey);
  assert.equal((await d.next("error")).code, "bad_signature");
  decide(approval, "approve");
  assert.equal((await d.next("reply")).text, "approved=true");
  d.send({ type: "text", text: "approve: no" });
  ({ approval } = await d.next("approval"));
  decide(approval, "deny");
  assert.equal((await d.next("reply")).text, "approved=false");
  d.send({ type: "text", text: `approve:${"\u4e2d".repeat(1000)}` });
  ({ approval } = await d.next("approval"));
  assert.equal(approval.truncated, true);
  decide(approval, "approve");
  assert.equal((await d.next("error")).code, "truncated");
  d.send({ type: "text", text: "cancel" });
  assert.equal((await d.next("reply")).text, "Cancelled.");
});

test("work finishes while the device is away and is reported until acknowledged", async () => {
  const { d, k, deviceId } = await paired();
  d.send({ type: "text", text: "wait" });
  await d.next("state", (m) => m.state === "processing");
  d.ws.close();
  while (!d.closed) await new Promise((r) => setTimeout(r, 5));
  release();
  const back = await reconnect(k, deviceId);
  const n = await back.next("notification");
  assert.equal(n.kind, "task.completed");
  back.send({ type: "notification.ack", ids: [n.id] });
  assert.equal((await back.next("counts")).counts.unread, 0);
});

test("nothing is spoken while the person is talking, and nothing is lost", async () => {
  const { d } = await paired();
  d.send({ type: "text", text: "wait" });
  await d.next("tts.start");
  await d.next("tts.end");
  d.send({ type: "audio.start", stream: 9 });
  await d.next("state", (m) => m.state === "listening");
  release();
  await d.next("reply");
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!d.inbox.some((m) => m.type === "tts.start"));
  d.send({ type: "audio.cancel", stream: 9 });
  await d.next("tts.start");
  assert.equal(said.at(-1), "claude heard wait resumed=false");
});

test("work continues in one project while another is in front, and its result names the project", async () => {
  const { d } = await paired();
  d.send({ type: "text", text: "wait" });
  await d.next("state", (m) => m.state === "processing");
  d.send({ type: "select", step: 1 });
  assert.equal((await d.next("selection", (m) => m.selection.projectId === "two")).selection.projectName, "Two");
  d.send({ type: "text", text: "cancel" });
  await d.next("state", (m) => m.detail?.startsWith("Nothing is running in Two."));
  release();
  await d.next("reply");
  for (let i = 0; i < 300 && !said.includes("From One: claude heard wait resumed=false"); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(said.includes("From One: claude heard wait resumed=false"));
  // Going back continues the session that was left.
  d.send({ type: "text", text: "Switch to One and say more" });
  assert.equal((await d.next("reply")).text, "claude heard say more resumed=true");
});

test("text appears only when asked for", async () => {
  const { d } = await paired();
  d.send({ type: "text", text: "hello" });
  await d.next("reply");
  assert.ok(!d.inbox.some((m) => m.type === "show"));
  d.send({ type: "text", text: "Show me that." });
  assert.equal((await d.next("show")).text, "claude heard hello resumed=false");
  d.send({ type: "text", text: "Ask Grok Bot to say hi" });
  await d.next("state", (m) => m.detail === "I can't reach Grok Bot. No way in.");
});

test("a failure is spoken briefly", async () => {
  const { d } = await paired();
  d.send({ type: "text", text: "fail" });
  assert.match((await d.next("reply")).text, /Stack/);
  for (let i = 0; i < 200 && !said.includes("Something went wrong. It broke."); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(said.includes("Something went wrong. It broke."));
});

test("Hermes output becomes a result, and a failed run an error", async () => {
  const bin = join(home, "hermes");
  writeFileSync(bin, `#!/bin/sh
cat > "${home}/hermes-input"
echo "$@" > "${home}/hermes-args"
echo '{"type":"tool_use","name":"terminal"}'
echo '{"type":"result","session_id":"s1","exit_code":'$(grep -c fail "${home}/hermes-input")',"text":"All good."}'
`);
  chmodSync(bin, 0o755);
  const seen: string[] = [];
  const host = { onSession: (s: string) => { seen.push(s); }, onText: () => {}, onProgress: (p: string) => { seen.push(p); }, requestApproval: async () => false };
  const run = (prompt: string) => new HermesAdapter({ bin }).run({ taskId: "t", prompt, cwd: home, nativeSessionId: "s0", history: [], signal: new AbortController().signal, auto: true }, host);
  assert.equal((await run("hi")).text, "All good.");
  assert.deepEqual(seen, ["Using terminal", "s1"]);
  await assert.rejects(run("fail"), /Hermes could not finish/);
});

/** A stand-in for the t3 command: `state` is what `thread show` reports, and every call is logged. */
function fakeT3(name: string) {
  const bin = join(home, name), state = join(home, `${name}.json`), log = join(home, `${name}.log`);
  writeFileSync(bin, `#!/bin/sh\necho "$2" >> "${log}"\ncase "$2" in show) cat "${state}";; send) cat >> "${log}"; echo >> "${log}"; echo '{}';; start) cat > /dev/null; echo '{"threadId":"th"}';; esac\n`);
  chmodSync(bin, 0o755); writeFileSync(log, "");
  const set = (status: string, runCount: number, pendingRequestCount: number, text: string) => {
    writeFileSync(`${state}.new`, JSON.stringify({ thread: { threadId: "th", status, runCount, pendingRequestCount, activeRunId: status === "running" ? "r" : null }, messages: [{ role: "assistant", text }], error: null }));
    renameSync(`${state}.new`, state);
  };
  return { adapter: () => new T3Adapter({ bin, pollMs: 10 }), set, log: () => readFileSync(log, "utf8") };
}

test("a question from T3 Code comes to the person, and their next words answer it", async () => {
  const t3 = fakeT3("t3-ask"), a = t3.adapter();
  const host = { onSession: () => {}, onText: () => {}, onProgress: () => {}, requestApproval: async () => false };
  const run = (prompt: string, nativeSessionId: string | null) => a.run({ taskId: "t", prompt, cwd: home, nativeSessionId, history: [], signal: AbortSignal.timeout(5000), auto: true }, host);
  t3.set("running", 1, 1, "Red or blue?");
  assert.match((await run("paint it", null)).text, /^T3 Code asks: Red or blue\?$/);
  const answered = run("blue", "th");
  while (!t3.log().includes("blue")) await new Promise((r) => setTimeout(r, 5));
  // The same run continues: its count does not change.
  t3.set("completed", 1, 0, "Painted it blue.");
  assert.equal((await answered).text, "Painted it blue.");
  // A permission is not settled by a message, and is never reported as if it were.
  t3.set("running", 2, 1, "");
  assert.match((await run("yes", "th")).text, /still waiting.*permission/);
});

test("work in T3 Code is followed after a gateway restart and never sent twice", async () => {
  const t3 = fakeT3("t3-restart"), file = join(home, "restart.sqlite");
  const open = () => {
    const db = new Store(file);
    return { db, gw: new Gateway({ config: { listen: "127.0.0.1", port: 0, host: "localhost", model: "", projects: [{ id: "one", name: "One", path: home }], roots: [], auto: true }, store: db, tls, agents: [t3.adapter(), fake("claude", "Claude")], speech: { transcribe: async () => "", synthesize: async () => Buffer.alloc(320) } }) };
  };
  t3.set("running", 1, 0, "");
  const first = open(), k = keys(), code = first.db.createCode();
  const d = new Device(await first.gw.listen());
  const { nonce } = await d.next("challenge");
  d.send({ type: "pair", v: 1, code, publicKey: k.publicKey, sig: sign(k.privateKey, signing.pair(code, nonce, k.publicKey)), name: "Test", hw: "sim" });
  const { deviceId } = await d.next("paired");
  d.send({ type: "text", text: "build it" });
  while (!t3.log().includes("show")) await new Promise((r) => setTimeout(r, 5));
  d.send({ type: "text", text: "Ask Claude to wait" });
  await d.next("selection", (m) => m.selection.agentId === "claude" && m.selection.sessionId);
  await first.gw.close(); first.db.close();

  const second = open();
  try {
    assert.deepEqual(second.db.tasks(deviceId).map((t) => [t.agent_id, t.status]).filter(([a]) => a === "t3"), [["t3", "running"]]);
    assert.ok(second.db.tasks(deviceId).filter((t) => t.agent_id === "claude").every((t) => t.status !== "running"));
    t3.set("completed", 1, 0, "Built it.");
    const task = () => second.db.tasks(deviceId).find((t) => t.agent_id === "t3")!;
    for (let i = 0; i < 300 && task().status === "running"; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([task().status, task().text], ["completed", "Built it."]);
    assert.equal(t3.log().split("\n").filter((l) => l === "start" || l === "send").length, 1);
  } finally { await second.gw.close(); second.db.close(); }
});

test("repositories in a root become projects; worktrees and plain folders do not", () => {
  const root = join(home, "code");
  for (const p of ["app/.git", "plain", "tree", "one/.git"]) mkdirSync(join(root, p), { recursive: true });
  writeFileSync(join(root, "tree/.git"), "gitdir: elsewhere");
  const config = { projects: [{ id: "one", name: "One", path: home }], roots: [root, join(home, "gone")] };
  addRepositories(config);
  assert.deepEqual(config.projects.map((p) => p.id).sort(), ["app", "one", "one-2"]);
});

test("a revoked device is cut off", async () => {
  const { d, deviceId } = await paired();
  store.removeDevice(deviceId);
  d.send({ type: "ping" });
  for (let i = 0; i < 200 && !d.closed; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(d.closed);
});

test("routing leaves ordinary requests alone", () => {
  const a = [{ id: "claude", names: ["claude code", "claude"] }], p = [{ id: "ap", names: ["agent-pocket"] }];
  assert.deepEqual(route("Fix the login test", a, p), { kind: "prompt", text: "Fix the login test" });
  assert.deepEqual(route("Stop the server from logging twice", a, p), { kind: "prompt", text: "Stop the server from logging twice" });
  assert.deepEqual(route("Hey, tell Claude Code, run the tests", a, p), { kind: "prompt", agentId: "claude", text: "run the tests" });
  assert.deepEqual(route("Switch to Agent Pocket.", a, p), { kind: "prompt", projectId: "ap", text: "" });
  assert.deepEqual(route("New session.", a, p), { kind: "new" });
  assert.deepEqual(route("Show the user a warning", a, p), { kind: "prompt", text: "Show the user a warning" });
});

test("projects are found the way people say them", () => {
  const a = [{ id: "codex", names: ["codex"] }];
  const p = ["paint-box", "paint-box-releases", "moonbeam", "garden-planner"].map((id) => ({ id, names: [id] }));
  const to = (projectId: string, text = "") => ({ kind: "prompt", projectId, text });
  assert.deepEqual(route("Switch to paint box releases.", a, p), to("paint-box-releases"));
  assert.deepEqual(route("Go to the Paint Box project and run the tests.", a, p), to("paint-box", "run the tests."));
  assert.deepEqual(route("In Garden Planner, ask Codex to fix the login", a, p), { ...to("garden-planner", "fix the login"), agentId: "codex" });
  assert.deepEqual(route("Switch to Moon Beams", a, p), to("moonbeam"));
  assert.deepEqual(route("Switch to garden planners", a, p), to("garden-planner"));
  assert.deepEqual(route("Switch to the banana project", a, p), { kind: "unknown-project", name: "banana" });
  assert.deepEqual(route("Switch to strict mode", a, p), { kind: "prompt", text: "Switch to strict mode" });
  assert.deepEqual(route("What are you working on?", a, p), { kind: "status" });
  assert.deepEqual(route("Stop everything.", a, p), { kind: "cancel", all: true });
});

test("only the plain opening of a reply is spoken", () => {
  assert.equal(spoken("**Done.** See `a.ts`.\n\n- detail"), "Done. See a.ts.");
  assert.equal(cleanTranscript(" [BLANK_AUDIO] \n"), "");
});
