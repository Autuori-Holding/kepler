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

## #58, part 3 (this pull request)

The planner existed, the orders it produced were refused. Three defects, all in the contract between
the model and `validate_order`:

- **The prompt asked for a shape the parser does not read.** It now carries one literal example,
  the four fields the front matter needs (model, kind, files, read, verify), and says that a step in
  a multi-file order names exactly one path of the perimeter.
- **A single-file order was refused for steps that do not repeat the path.** One file is not a
  choice: the perimeter already says where the work goes, so `validate_order` now checks the step
  rule only when the perimeter has more than one file. A new test,
  `accepts_steps_that_leave_a_single_file_implicit`, keeps that door open and the two-file case
  still fails.
- **An old prompt never reached existing rows.** `ensure_orchestrator` now updates `system_prompt`
  when the constant changes, instead of keeping the copy inserted on the first boot.

Proved against the real model (`nvidia/nemotron-3-ultra-550b-a55b` through OpenVidia): the plan
event now arrives with `valid: true` and one order whose `files` names
`crates/control-plane/src/orchestrator/chat/api.rs`. Before the fix the same request produced
`valid: false` and three `step_file` violations.

## #58, part 4 (this pull request)

`desktop/src/server/brain/orchestratorStream.ts` makes the thread the Orchestrator's when a control
plane is configured. It sends the owner's message to `POST /api/v1/agents/{id}/messages`, reads the
SSE stream (`token`, `plan`, `dispatch`, `done`, `error`) and writes the frames the renderer already
understands (`turn_start`, `delta`, `artifact`, `done`, `error`). The plan becomes an artifact of
kind `plan`: an approved step per valid order, a pending step per order with violations, and the
file paths in the step comment. The turn is persisted in the app's SQLite with
`provider: "control-plane"` and the model that answered. Without configuration the local BFF path is
used exactly as before; with configuration and an unreachable control plane the renderer sees an
error, never an invented local answer.

The home follows decision 0013: `Ciao, Ciro.` with the project's name, one Italian line that says
what the Orchestrator does, the composer, and `Progetto, repository e contesto` collapsed.

## E9, on the real app

`scripts/avvia-orchestrator-locale.sh` starts the local stack (PostgreSQL on 55440, `kepler-api` on
127.0.0.1:18080 as the systemd user unit `kepler-orchestrator-local`, OpenVidia as the model server)
and writes `~/.config/KEPLER/control-plane.env` (mode 600, outside the repo). `scripts/kepler-desktop`
reads it and exports the variables only if `/health` answers, so a stopped control plane falls back
to the local path and says so.

On Xvnc at 1440x900 the app opened at 1440x900, the home showed `Ciao, Ciro.`, and a request typed in
the composer produced a turn whose header reads `Orchestrator` with the model pill
`nvidia/nemotron-3-ultra-550b-a55b`, a live token stream, and a `Piano · 1 ordine` card with one
approved step. The same turn is in `~/.config/KEPLER/command-center.sqlite`
(`provider: "control-plane"`) and in Postgres (`orchestrator_turns`, 14 rows at the time of the
check). The plan card's step row put the state badge and the two icon buttons past the card edge on a
long title: they are now one wrapping group, and the buttons are icons with `aria-label`, not text.

A bounds saved below 1180x760 is reopened at 1180x760 inside the work area
(`atLeast` in `windows.ts`), because the old 950x650 window was too narrow for the three columns.

Still open: the **dispatch** path (a plan card naming a `run_id` and a worker actually starting on
swarm-engine) and a 390x844 pass of the thread.

## Operational note

The self-hosted runner can look `busy=true` with no `Runner.Worker` alive: `systemd-oomd` killed the
worker when RAM and swap passed 90%. Read `journalctl -u systemd-oomd`, free memory (server MCP
processes with a `(deleted)` cwd are the usual orphans), then `sudo systemctl restart` the runner
unit. Long waits belong in `systemd-run --user`, not in a herdr tab.
