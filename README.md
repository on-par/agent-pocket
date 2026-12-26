# AgentPocket

Talk to your coding agents from an M5Stack Core2. The device records and plays audio; a gateway on your Mac does speech, routing, and agent sessions, reached through a Cloudflare Tunnel.

![The robot listening, speaking, and working at its desk](docs/robot.png)

The screen is a robot, not a page of text. It listens, moves its mouth with the words, and sits down at a desk while agents work. Its colour is the project you are in.

**Status: works on a home network.** Push to talk, spoken replies, sessions, and on-device approvals work with Claude Code and Codex, and work can be handed to T3 Code. The dashboard and access from outside the network do not exist yet. [docs/PROGRESS.md](docs/PROGRESS.md) lists what was tested.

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

Hold a finger on the robot and speak. Swipe left or right to change project, up to read the last reply, down for the menu. Tap to interrupt it.

| Say | What happens |
| --- | --- |
| "Switch to my app", "In my app, fix the login" | Changes project, and can start work there. Work elsewhere continues, and its result names the project |
| "Ask Codex to...", "Ask T3 to..." | Hands the work to that agent |
| "What are you working on?", "List my projects" | Answers aloud |
| "Show me that", "Say that again" | Opens the text of the last reply, or repeats it |
| The answer, after T3 Code asks a question | Goes back to the same T3 thread, which carries on |
| "New session", "Cancel", "Stop everything" | Starts over, or stops work here or everywhere |

`npm run pocket -- add-root ~/code` makes every Git repository in a folder a project.

Agents may read and edit files in the project without asking; other commands wait for your tap. `npm run pocket -- auto on` lets the agent's own reviewer decide those instead: Claude Code's auto mode, or Codex's auto review. T3 Code and Hermes then start without asking and follow their own rules. In Claude Code, secrets, project controls, and files outside the project still ask. Restart the gateway after changing either setting.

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
