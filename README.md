# AgentPocket

Talk to your coding agents from an M5Stack Core2. The device records and plays audio; a gateway on your Mac does speech, routing, and agent sessions, reached through a Cloudflare Tunnel.

**Status: works on a home network.** Push to talk, spoken replies, sessions, and on-device approvals work with Claude Code and Codex. The dashboard and access from outside the network do not exist yet. [docs/PROGRESS.md](docs/PROGRESS.md) lists what was tested.

## Set up

Needs a Mac with Node 24, `uv`, a signed-in `claude` or `codex` in `~/.local/bin`, and `brew install whisper.cpp`. Put `ggml-small.en-q5_1.bin` from [ggerganov/whisper.cpp](https://huggingface.co/ggerganov/whisper.cpp) in `~/.agentpocket/models`.

```sh
npm ci --omit=optional                     # skips the bundled Claude binary; the installed one is used
npm run pocket -- init --lan ~/code/my-app # folders agents may work in; --lan lets the pocket connect
npm run pocket -- install-service          # starts the gateway now and at login

uv tool install platformio
(cd firmware && pio run -t upload)         # replaces the factory firmware; back it up first
uv run firmware/scripts/device.py provision # asks for a 2.4 GHz Wi-Fi network and pairs over USB
```

Hold the blue button and speak. "Ask Codex to..." switches agent, "switch to my-app" switches project, "new session" starts over, and "cancel" stops the work. Agents may read and edit files in the project without asking; other commands wait for your tap.

`npm run pocket` lists the owner commands, including `revoke` for a lost device. `npm run verify` runs the checks, `npm run smoke` and `node tests/live/voice.ts` use real agents and your subscriptions.

## Layout

| Path | Contents |
| --- | --- |
| `packages/protocol` | Versioned device protocol: message schemas, binary frames, signing strings |
| `packages/agent-adapters` | Adapter contract, tool approval policy, and one adapter per agent |
| `apps/gateway` | Gateway: device connection, speech, routing, tasks, approvals |
| `firmware` | PlatformIO project for the Core2, and the USB tool `scripts/device.py` |
| `scripts/pocket.ts` | Owner commands |
| `scripts/smoke-adapters.ts` | Live check of the adapters |
