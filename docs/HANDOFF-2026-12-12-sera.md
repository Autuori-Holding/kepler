# Handoff 2026-12-12, evening

The release is out and #58 has started. This file says what shipped, what was proved, and what the
next person needs before touching the chat.

## Shipped tonight

- **v0.1.2 is public.** `https://github.com/autcir/kepler/releases/tag/v0.1.2`, AppImage and deb
  built from tag `v0.1.2` on the self-hosted runner. The draft `v0.1.1` is gone.
- **The artifact was proved, not assumed.** `scripts/prova-appimage.mjs` opened the downloaded
  `Kepler-0.1.2-linux-x86_64.AppImage` on an Xvnc display, typed in the composer, pressed Ctrl+Enter,
  and read the assistant turn from the app's own SQLite: `17 per 3 fa 51.`. No debugger: a packaged
  build refuses one, by design.
- **The repository has one picture.** `docs/architecture/kepler-overview-light.svg` and `-dark.svg`,
  authored with archify in English, checked against `8ab9e05` at showcase quality, embedded in
  `ARCHITECTURE.md` with `<picture>`. The first embed pointed at the root; #77 fixed it to
  `docs/architecture/`.
- **The local package is 0.1.2.** `scripts/installa-kepler-locale.sh` put the current build in
  `~/.local/opt/kepler`; `kepler-desktop` reads the key from the vault at launch.
- **The mandate carries the lessons.** #76 added the constant-time credential rule, the packaged
  build that refuses a debugger, version checks that do not launch the app, and `ENOSPC` as the
  machine before the code.

## #58, part 1 (merged as 79b7cf8)

The Orchestrator is a row in `agent_registrations` with slug `orchestrator`, a system prompt that
names its job, runtime `orchestrator` (a control-plane role, not a CLI), and one id per organization.
It is seeded on boot and on read; `GET /api/v1/agents/orchestrator` returns it; PATCH edits the model;
DELETE answers 403. `cargo test --workspace` with a real PostgreSQL, clippy and fmt are green, and
`scripts/smoke-api.sh` now checks the row end to end.

## #58, part 2 (this pull request)

`docs/decisions/0021-orchestrator-model-endpoint.md` is Accepted: the maintainer approved `reqwest`
for `kepler-control-plane` on 2026-12-12 (same version as `crates/runner`, no new crate, no spend).

- **The conversation is the control plane's.** `0025_orchestrator_messages.sql` adds
  `orchestrator_turns` (one row per user or assistant message, scoped to organization, agent and
  project) and `orchestrator_events` (`token`, `plan`, `dispatch`, `worker`, `review`, `evidence`,
  `cost`, `done`, `error`). `GET /api/v1/agents/{agent_id}/messages` returns the thread oldest first.
- **`POST /api/v1/agents/{agent_id}/messages`** writes the owner's turn, asks the configured model and
  streams SSE: live `token`s, then `plan` (each fenced order through `validate_order`, with the
  violations), then `dispatch` when the request names a `run_id` and every order is valid, then
  `done`. An error is an `error` event, never a silent success. Without `KEPLER_MODEL_BASE_URL` and
  `KEPLER_MODEL` it answers 501 and keeps the message.
- **The plan uses the existing path.** The order text goes through `validate_order` and
  `POST /runs/{run_id}/dispatch`'s own function; there is no second dispatcher. Workers, reviews,
  evidence and cost stay on the run stream, joined by `run_id`.
- **What is proved.** `orchestrator::chat` unit tests for the SSE parser and the order extractor, a
  PostgreSQL case for the thread and its events, and `scripts/smoke-api.sh` end to end against
  `scripts/fake-model-server.py`: streamed tokens, a valid plan, an order without CHECK refused as
  `valid:false`, and the 501 path with the message persisted.

Still open: the **planner** (turning an answer into orders is one step; deciding the work from the
goal is part 3) and **E9** on the real desktop at 1440x900 and 390x844 with the run id and
screenshots, where the composer resolves the Orchestrator id instead of the local BFF session.

## Operational note

The self-hosted runner can look `busy=true` with no `Runner.Worker` alive: `systemd-oomd` killed the
worker when RAM and swap passed 90%. Read `journalctl -u systemd-oomd`, free memory (server MCP
processes with a `(deleted)` cwd are the usual orphans), then `sudo systemctl restart` the runner
unit. Long waits belong in `systemd-run --user`, not in a herdr tab.
