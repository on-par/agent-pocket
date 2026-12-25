# AgentPocket

Talk to your coding agents from an M5Stack Core2. The device records and plays audio; a gateway on your Mac does speech, routing, and agent sessions, reached through a Cloudflare Tunnel.

**Status: early build, not usable yet.** The device protocol and the agent adapters exist. The gateway, dashboard, device firmware, and remote access do not. [docs/PROGRESS.md](docs/PROGRESS.md) lists what is done, what was tested, and what comes next.

## Try what exists

Needs Node 24 or later, and a signed-in `claude` or `codex` for the smoke test.

```sh
npm ci --omit=optional   # skips the 320 MB Claude binary bundled with the SDK; the installed one is used
npm run verify           # typecheck and unit tests
npm run smoke            # real turns through Claude Code and Codex, using your subscriptions
```

Set `CLAUDE_BIN`, `CODEX_BIN`, `T3_BIN` or `OPENCLAW_BIN` if a tool is not in `~/.local/bin` (`openclaw` is looked up on `PATH`).

Compile the firmware stub (about 1.5 GB of toolchain on first run):

```sh
uv tool install platformio
cd firmware && pio run
```

## Layout

| Path | Contents |
| --- | --- |
| `packages/protocol` | Versioned device protocol: message schemas, binary frames, signing strings |
| `packages/agent-adapters` | Adapter contract, tool approval policy, and one adapter per agent |
| `firmware` | PlatformIO project for the Core2 (stub) |
| `scripts/smoke-adapters.ts` | Live check of the adapters |
