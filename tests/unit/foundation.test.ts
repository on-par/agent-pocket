import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyClaudeTool, needsPerson, isReadOnlyCommand, unwrapShell } from "@agentpocket/agent-adapters";
import { DeviceMessage, FrameKind, decodeFrame, encodeFrame } from "@agentpocket/protocol";

const root = mkdtempSync(join(tmpdir(), "agentpocket-"));
mkdirSync(join(root, "src"));
symlinkSync("/etc", join(root, "escape"));

test("frames survive a round trip and malformed frames are rejected", () => {
  const frame = decodeFrame(encodeFrame(FrameKind.MIC, 7, 0xfffffffe, Buffer.from([1, 2, 3])));
  assert.deepEqual(frame, { kind: 1, stream: 7, arg: 0xfffffffe, payload: Buffer.from([1, 2, 3]) });
  assert.equal(decodeFrame(Buffer.from("AP")), null);
  assert.equal(decodeFrame(Buffer.alloc(20)), null);
});

test("device messages are validated", () => {
  assert.ok(DeviceMessage.safeParse({ type: "ping" }).success);
  assert.ok(!DeviceMessage.safeParse({ type: "text", text: "" }).success);
  assert.ok(!DeviceMessage.safeParse({ type: "approval.decide", id: "a", decision: "maybe", sig: "x".repeat(20) }).success);
});

test("only plain read-only commands inside the project skip approval", () => {
  for (const ok of ["git status", "git diff src", "ls src", "pwd"]) assert.ok(isReadOnlyCommand(ok, root), ok);
  for (const bad of [
    "npm test", "rm -rf src", "git push", "git status; rm x", "git log && id", "ls $(id)", "ls `id`", "ls /etc", "ls ..", "ls escape",
    "git diff --output=x", "git -c core.pager=x log", "git diff --ext-diff", "cat .env", "git show HEAD:.env", "ls ~", "ls\nid",
  ]) assert.ok(!isReadOnlyCommand(bad, root), bad);
});

test("file tools ask outside the project and for secret or control files", () => {
  const verdict = (tool: string, file_path: string) => classifyClaudeTool(tool, { file_path }, root);
  assert.equal(verdict("Read", join(root, "src/a.ts")), "allow");
  assert.equal(verdict("Edit", join(root, "src/a.ts")), "allow");
  for (const p of ["/etc/hosts", join(root, "../x"), join(root, "escape/hosts"), join(root, ".env"), join(root, "deploy.pem")]) assert.equal(verdict("Read", p), "ask", p);
  for (const p of [join(root, ".git/config"), join(root, ".github/workflows/ci.yml"), join(root, "wrangler.toml")]) assert.equal(verdict("Write", p), "ask", p);
  assert.equal(classifyClaudeTool("SomethingNew", {}, root), "ask");
  // Auto mode leaves commands to the harness's reviewer, but never these.
  assert.ok(needsPerson("Read", { file_path: join(root, ".env") }, root));
  assert.ok(needsPerson("Write", { file_path: join(root, ".git/config") }, root));
  assert.ok(!needsPerson("Bash", { command: "npm test" }, root));
});

test("only trivially quoted shell wrappers are unwrapped", () => {
  assert.equal(unwrapShell("/bin/zsh -lc 'git status'"), "git status");
  assert.equal(unwrapShell("/bin/zsh -lc \"echo $HOME\""), "/bin/zsh -lc \"echo $HOME\"");
});
