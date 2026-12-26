# Progress

Last updated 2026-12-26.

## State by phase

| Phase | State |
| --- | --- |
| 1. Discovery | Done. The connected board is an ESP32-D0WDQ6-V3 (rev 3.1) with 16 MB flash; its factory image was backed up to `local/` |
| 2. Gateway and protocol | Working: TLS WebSocket, pairing, signed reconnect, tasks, approvals |
| 3. Speech | Working: whisper.cpp `small.en-q5_1` in, macOS `say` out |
| 4. Agent adapters | Claude Code, Codex, T3 Code, and Hermes are used by the gateway; the others are written but not connected to it |
| 5. Sessions and background tasks | Working for Claude Code and Codex. T3 threads are followed again after a gateway restart, tested with a stand-in for `t3` |
| 6. Firmware | Working on the Core2: an animated robot as the home screen, hold to talk, spoken replies with lip movement, menu, approvals, USB setup. OTA is not built |
| 7. Dashboard | Not started; `npm run pocket` covers setup and revoking |
| 8. Cloudflare | Not started; the pocket works only on the gateway's own network |
| 9. Hardening | Tool approval policy, optional auto mode, pinned TLS, signed approvals. Flash encryption is off, so someone holding the device can read its Wi-Fi password and key |
| 10-12. End-to-end tests, services, deployment | launchd service works; the rest is not started |

## Tested on the Core2

Passed on 2026-12-25: pairing over Wi-Fi, a typed request, a spoken request through the device microphone, receiving and finishing playback of a spoken reply, Claude Code, Codex, opening the menu and agent list, showing an approval, cancelling it, and reconnecting after a gateway restart.

Passed on 2026-12-26 with firmware 0.2.0: the robot idle, listening, speaking, working, and happy; a spoken question heard by the device microphone and answered aloud; changing project by swipe and by voice; work with auto mode in Claude Code (a shell command ran without a tap, and a protected file still asked) and Codex (a read-only command); a T3 Code thread started and its answer spoken; text shown only on request. A frame takes about 80 ms, or 10 to 14 ms when only the face changes.

Not tested: a real finger on the screen (hold to talk, swipes, scrolling, Approve and Deny), how well the lips match by ear and eye, how the speaker sounds, battery life, and weak Wi-Fi. Swipes were sent over USB. Menu taps were sent over USB, which cannot answer approvals by design. Approve and deny passed only with a simulated device.

## Adapters

| Agent | Live result |
| --- | --- |
| Claude Code (Agent SDK) | Passed: turn, resume, and a denied command |
| Codex (`codex app-server`) | Passed: the same three checks |
| T3 Code (`t3 thread`) | Passed: starting a thread and following it to its answer. Tested only with a stand-in: continuing a thread, speaking its question, answering it by voice, and following it after a restart. It cannot be stopped from here |
| OpenClaw | Untested: its gateway is not configured on the test machine |
| Ollama, OpenAI API | Untested: no server or key present. The OpenAI adapter is off by default because it bills per use |
| Grok Bot | No adapter. No official messaging API was found; a community CLI reuses the app's saved session, which this project will not do |
| Hermes (`hermes chat --format stream-json`) | Runs and reports errors, but no turn has succeeded: the test machine's Hermes lacks its `anthropic` package. Tested with a stand-in program |

Approving an action, cancelling a turn, and listing earlier sessions are implemented for Claude Code and Codex but were not tested live.

## Findings that shaped the code

- Claude Code runs with `settingSources: []`. Otherwise an allowlist or hook in a repository or in user settings could approve a voice-triggered action.
- Codex loads plugins and MCP servers, including computer use, that act outside its sandbox. The adapter turns them off. Plugin features must be disabled first: setting `mcp_servers.<plugin server>.enabled` alone makes Codex reject its config.
- User-level Codex rules in `~/.codex/rules` still apply and can approve matching commands.
- The T3 CLI cannot answer approval prompts, stop a run, or set the runtime mode. The gateway asks once before each T3 turn, unless auto mode is on. A message sent to a thread with an open question is its answer, so the gateway ends its own turn when T3 asks and sends the person's next words. The CLI does not say whether a thread waits for an answer or a permission.
- Stopping a T3 run needs something other than the CLI. T3 also has an MCP server for outside agents (`t3 mcp url`), but its sign-in and what it allows have not been checked.
- The Claude login may exist only as an environment variable set by the shell profile. The launchd job has to start the gateway through `zsh`, or Claude Code will be signed out.
- The macOS firewall approves each `node` binary separately. With one it does not know, connections open but never answer, and the device waits up to two minutes in the TLS handshake. Test with the binary the service uses.
- The T3 CLI cannot list projects, so the gateway finds repositories in folders instead. A T3 project without a default model gets the model of its latest thread.
- The mouth shape comes from the sound itself, on the device (`firmware/src/mouth.h`). `firmware/tools/mouth.cpp` prints the shapes for a recording.
- The Core2 microphone and speaker share an I2S port: end one before starting the other.
- npm installs need `--omit=optional` to skip the SDK's bundled Claude binary.

- lwIP's own `.local` lookup failed on the first network tried, so the firmware uses ESPmDNS and falls back to the last address that worked.
- A guest Wi-Fi network blocks the pocket from the gateway; both must be on the same LAN.
- Uploading at 921600 baud failed on this board's CH9102; 1500000 works.

## Design

Dashboard, tunnel, OTA, model routing, and workspaces below are decisions, not finished code.

- **Gateway:** one Node process with `node:sqlite` and two listeners. The device port is on loopback unless `init --lan` opens it to the local network, always with TLS and a paired key. The tunnel will reach only the device port. The dashboard port needs an admin token and checks the Host header.
- **Pairing:** the device makes a P-256 key pair and sends its public key with an 8-digit, single-use code that expires in 5 minutes. Afterwards it signs a fresh nonce on each connection. The gateway stores only public keys, so each device can be revoked alone.
- **Approvals:** the device signs the approval id, a one-time nonce, and the decision. If the action was too long to send in full (`truncated`), only the dashboard can approve it. Unanswered approvals expire as denied.
- **Tasks:** a task never depends on the device connection. After a gateway restart, T3 threads are followed again; Claude Code and Codex turns are marked interrupted and never rerun automatically.
- **Routing:** rules first; an inexpensive model only for requests the rules cannot place, choosing from a fixed list.
- **Projects:** an explicit allowlist of folders and roots, each tagged with a workspace. A device sees only the workspaces it was granted.
- **Audio:** 16 kHz mono PCM, half duplex, 60 seconds at most. Recordings are deleted after transcription.
- **OTA:** images signed with P-256, pulled in chunks over the existing connection, checked before the boot partition changes, with no downgrades.

## Next steps

1. Test touch, sound, and approvals by hand on the device.
2. Decide requests that name no agent with an inexpensive model, so the robot can choose who does the work.
3. Write the dashboard. Until then an action too long for the device can only be denied.
4. Create a dedicated tunnel for use away from home. The DNS record and Access policy are added in the Cloudflare dashboard.
5. OTA updates.
