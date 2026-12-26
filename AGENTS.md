# Working in this repository

- Read `docs/PROGRESS.md` first and update it when the state changes. Record a test as passed only if it ran; hardware and outside-network tests need the real thing.
- This repository is public. Keep out hostnames, account IDs, project names from the owner's machine, keys, and tokens. Machine-specific notes go in `local/`, which is ignored.
- Node runs the TypeScript directly: use erasable syntax only (no enums or parameter properties) and `.ts` import extensions.
- Run `npm run verify` before committing.
- Adapters declare only what the harness supports. Never scrape an app or reuse its private session.
- Anything the tool policy does not recognise as harmless must ask. Never answer an approval without a person's decision. The one exception is auto mode, which only the owner can turn on: the harness's own reviewer then decides routine actions, and AgentPocket still never answers for it. Protected files always ask.
- Start programs with an argument array, never through a shell string.
