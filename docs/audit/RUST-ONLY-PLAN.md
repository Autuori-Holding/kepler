# Rust only: state and backlog

The decision is [0022](../decisions/0022-rust-only.md). This file says where the work is.

## State on 2026-12-15

- Base: `main` at `8990391` (`lavoro/pulizia` is merged). Working branch: `lavoro/ablativo`.
  Program state and the local baseline live in [LOOP_STATE.md](LOOP_STATE.md).
- Next action: L2, then R1.

## Backlog

Status: done, ready, needs owner, blocked.

| ID | Work | Size | Done when | Status |
|---|---|---|---|---|
| L1 | Remove screens no entry point reaches, their tests, `post/` | 32,000 lines | typecheck, tests, web and Electron builds, screens opened | done |
| L2 | Remove client methods never used (19) and Node routes no screen calls (32 of 41 traced removed; 9 stay on purpose, see LOOP_STATE.md) | small | consumers checked one by one, tests | done |
| L3 | Remove the Electron shell, tray and quick window, `convex/`, release and open-source export scripts | about 65,000 lines | CI without the desktop job, web unchanged | needs owner |
| L4 | Choose one web client: `web/` or the Command Center | 3,400 lines | one client left | needs owner |
| R1 | Control plane serves the built interface and forwards unported routes to Node | one origin | the Command Center works through Rust only | done |
| R2 | One user store: sign-in, sessions, roles (`auth`) | 10 routes | one set of accounts, backup taken | blocked by R1 |
| R3 | `projects`, repositories, workspace files, PTY and worktrees (done); brain-stream checkpoints ride with R5 | 44 routes | one project list | done |
| R4 | notifications and incidents (done); approvals, budgets, policies, task cards, routines next | about 30 routes | board and routines answered by Rust | ready |
| R5 | documents (done); memory, stream turni/checkpoint, piani next | 48 routes | brain answered by Rust | ready |
| R6 | `autonomous` (herdr), `verticals`, `agents`, `agent-catalog` | about 50 routes | terminal panes driven by Rust | blocked by R3 |
| R7 | `workflows`, `governor`, `store`, the rest | about 60 routes | no route left in Node | blocked by R3 |
| R8 | Delete the Node server | 41,000 lines | `desktop/src/server` is gone | blocked by R2-R7 |
| U1 | Spike: one real screen in Dioxus, web and desktop, measured | one screen | numbers for memory, load time, size | needs owner (new dependency) |
| U2 | Move screens one by one | about 98,000 lines including CSS | no React | blocked by U1, R8 |

Route counts per family come from the routes the interface names, so they are a floor.

## How L1 was checked

Import trace from every entry point: `entry.tsx`, `webMain.tsx`, `server.ts`, `daemon.ts`, Electron
`main`, `commandCenterWorker`, preload, and every `convex/` module. After deleting: typecheck with no
errors, 3,359 tests passed and 4 skipped, web and Electron builds on a fresh install, and every main
screen opened on a test instance with no console errors.

## Open product requests

Tracked here until each has an issue: computer control with levels, a sandbox for agent scripts, signed
pairing for remote access, new projects getting the chosen team instead of thirteen fixed agents, a
tidier Agents page, an explanation for each answer, a brain health check, and undo for a whole task.
