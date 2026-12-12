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

## #58, part 2 (next, blocked on one approval)

`docs/decisions/0021-orchestrator-model-endpoint.md` is Proposed. The decision: the control plane
speaks one configured OpenAI-compatible endpoint (`KEPLER_MODEL_BASE_URL`, `KEPLER_MODEL`, optional
key), and the messages endpoint returns 501 without it. The client is `reqwest`, already in the
workspace lock through `crates/runner`; adding it to `kepler-control-plane` needs the maintainer's
go-ahead, per the house rule on new dependencies.

Once approved, the work is: turn and event tables, `POST /api/v1/agents/{id}/messages` in SSE,
persisting prompt/plan/tool calls/evidence, the planner writing `Order` text through
`validate_order` and the existing dispatch, then E9 on the real desktop at 1440x900 and 390x844 with
screenshots and the run id.

## Operational note

The self-hosted runner can look `busy=true` with no `Runner.Worker` alive: `systemd-oomd` killed the
worker when RAM and swap passed 90%. Read `journalctl -u systemd-oomd`, free memory (server MCP
processes with a `(deleted)` cwd are the usual orphans), then `sudo systemctl restart` the runner
unit. Long waits belong in `systemd-run --user`, not in a herdr tab.
