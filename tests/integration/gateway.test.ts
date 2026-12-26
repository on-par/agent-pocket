import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { CancelledError, type AgentAdapter } from "@agentpocket/agent-adapters";
import { FrameKind, decodeFrame, encodeFrame, signing } from "@agentpocket/protocol";
import { WebSocket } from "ws";
import { loadTls } from "../../apps/gateway/src/config.ts";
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
    if (req.prompt === "wait") await new Promise<void>((ok, no) => { release = ok; req.signal.addEventListener("abort", () => no(new CancelledError())); });
    return { text: `${id} heard ${req.prompt} resumed=${req.nativeSessionId !== null}` };
  },
});

const gateway = new Gateway({
  config: { listen: "127.0.0.1", port: 0, host: "localhost", model: "", projects: [{ id: "one", name: "One", path: home }, { id: "two", name: "Two", path: home }] },
  store, tls, agents: [fake("claude", "Claude"), fake("codex", "Codex")],
  speech: { transcribe: async (pcm) => `audio ${pcm.length}`, synthesize: async () => Buffer.alloc(10_000, 1) },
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
  readonly ws = new WebSocket(`wss://localhost:${port}/device`, { ca: tls.cert });
  readonly inbox: any[] = [];
  readonly frames: Buffer[] = [];
  closed = false;
  constructor() {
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
  await d.next("tts.end");
  assert.equal(d.frames.reduce((n, f) => n + decodeFrame(f)!.payload.length, 0), 10_000);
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
});

test("only the plain opening of a reply is spoken", () => {
  assert.equal(spoken("**Done.** See `a.ts`.\n\n- detail"), "Done. See a.ts.");
  assert.equal(cleanTranscript(" [BLANK_AUDIO] \n"), "");
});
