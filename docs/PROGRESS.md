# Progress

Last updated 2026-12-25.

## State by phase

| Phase | State |
| --- | --- |
| 1. Discovery | Done, except the Core2 itself: it has not been connected to the gateway Mac, so its board revision is unverified |
| 2. Gateway and protocol | Protocol package written; gateway not started |
| 3. Speech | whisper.cpp and two models (`base.en`, `small.en-q5_1`) installed on the gateway Mac; nothing transcribed yet |
| 4. Agent adapters | Written; see below for what was tested |
| 5. Sessions and background tasks | Not started |
| 6. Firmware | Build setup compiles for `m5stack-core2`; `main.cpp` is a stub with no features |
| 7. Dashboard | Not started |
| 8. Cloudflare | Not started; no tunnel, DNS record, or Access policy was created |
| 9. Hardening | Tool approval policy only |
| 10–12. End-to-end tests, services, deployment | Not started |

## Adapters

| Agent | Live result |
| --- | --- |
| Claude Code (Agent SDK) | Passed: turn, resume, and a denied command |
| Codex (`codex app-server`) | Passed: the same three checks |
| T3 Code (`t3 thread`) | Probe passed; starting, sending, and following threads is untested |
| OpenClaw | Untested: its gateway is not configured on the test machine |
| Ollama, OpenAI API | Untested: no server or key present. The OpenAI adapter is off by default because it bills per use |
| Grok Bot | No adapter. No official messaging API was found; a community CLI reuses the app's saved session, which this project will not do |
| Hermes | No adapter. Not installed on the test machine |

Approving an action, cancelling a turn, and listing earlier sessions are implemented for Claude Code and Codex but were not tested live.

## Findings that shaped the code

- Claude Code runs with `settingSources: []`. Otherwise an allowlist or hook in a repository or in user settings could approve a voice-triggered action.
- Codex loads plugins and MCP servers, including computer use, that act outside its sandbox. The adapter turns them off. Plugin features must be disabled first: setting `mcp_servers.<plugin server>.enabled` alone makes Codex reject its config.
- User-level Codex rules in `~/.codex/rules` still apply and can approve matching commands.
- The T3 CLI cannot answer approval prompts, stop a run, or set the runtime mode. The gateway must ask once before each T3 turn.
- The Claude login may exist only as an environment variable set by the shell profile. The launchd job has to start the gateway through `zsh`, or Claude Code will be signed out.
- The Core2 microphone and speaker share an I2S port: end one before starting the other.
- npm installs need `--omit=optional` to skip the SDK's bundled Claude binary.

## Design for the remaining work

These are decisions, not finished code.

- **Gateway:** one Node process with `node:sqlite` and two listeners, both on loopback. The tunnel reaches only the device port. The dashboard port needs an admin token and checks the Host header.
- **Pairing:** the device makes a P-256 key pair and sends its public key with an 8-digit, single-use code that expires in 5 minutes. Afterwards it signs a fresh nonce on each connection. The gateway stores only public keys, so each device can be revoked alone.
- **Approvals:** the device signs the approval id, a one-time nonce, and the decision. If the action was too long to send in full (`truncated`), only the dashboard can approve it. Unanswered approvals expire as denied.
- **Tasks:** a task never depends on the device connection. After a gateway restart, T3 threads are followed again; Claude Code and Codex turns are marked interrupted and never rerun automatically.
- **Routing:** rules first; an inexpensive model only for requests the rules cannot place, choosing from a fixed list.
- **Projects:** an explicit allowlist, each tagged with a workspace. A device sees only the workspaces it was granted.
- **Audio:** 16 kHz mono PCM, half duplex, 60 seconds at most. Recordings are deleted after transcription.
- **OTA:** images signed with P-256, pulled in chunks over the existing connection, checked before the boot partition changes, with no downgrades.

## Next steps

1. Write the gateway: storage, pairing, tasks, router, speech, and the device WebSocket.
2. Write a simulated device and test the whole protocol against the gateway.
3. Write the firmware. Back up the factory image before the first flash: `esptool read_flash 0 0x1000000 core2-backup.bin`.
4. Write the dashboard, then the launchd services.
5. Create a dedicated tunnel. The DNS record and Access policy are added in the Cloudflare dashboard.
