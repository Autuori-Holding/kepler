# The Orchestrator run, followed in its own thread (E9, #58)

Date: 2026-12-14. Base: `main` at `677c3d4`.

Issue #58 asked for four things: the Orchestrator as a row of the control plane, a message that
reaches it and streams back, a plan the swarm engine accepts whose worker, review and evidence
events appear in the same thread, and one measured run on the real app. The first three were
delivered by #78, #80, #81 and #82. This change closes the last gap between them: until now the
thread showed a task count and a status, and the evidence and the review lived only in the
database.

## What was missing

- The control plane wrote `task_dispatched` and `run_finished` into the run's event stream, and the
  swarm engine wrote its own `swarm_event` rows, but nothing wrote the **evidence** or the
  **review**. A thread following the run could not show what the check said or how the review went.
- The desktop had no way to read a run's events: the only reader was inside the control plane, and
  the renderer holds no control plane token.
- The plan card showed `running` and `done`, never the facts behind them.
- A fresh install could not form a team at all: `POST /api/v1/auth/claim` creates the organization
  while the server is running, and the 12 vertical agents were only seeded at boot, so the roster
  the team dialog reads was empty and its button stayed disabled.

## What changed

- `crates/control-plane/src/orchestrator/dispatch.rs`: `finalize_task` appends an `evidence` row
  (`task_id`, `passed`, `commit_sha`, `commands`, `exit_codes`) and a `review` row (`task_id`,
  `reviewer`, `passed`, `verdict`, `notes`) to the run's event stream, next to the rows it already
  wrote. The events table is the thread's record; a failure to append is logged and does not stop
  the run.
- `crates/control-plane/src/agents/api.rs`: `GET /api/v1/agents` seeds the vertical roster for the
  caller's organization when it lists org-wide agents. `ensure_vertical_agents` is idempotent, and
  a brand-new organization now has a roster without waiting for a restart.
- `desktop/src/server/api.ts` + `controlPlaneClient.openRunEvents`: `GET /api/v1/runs/:runId/events`
  forwards the control plane's Server-Sent Events unchanged, with the same permission as
  `/plan/tasks`, cancelling the upstream body when the page closes.
- `desktop/src/server/brain/orchestratorStream.ts`: the plan artifact now carries the run id it was
  dispatched into, so a card reopened later still knows what to follow.
- `desktop/src/shared/runActivity.ts`: one pure function turns an event row into one readable line
  or into nothing. It is where the wording lives, so the card and any future surface cannot
  disagree, and an unknown event cannot break the thread.
- `desktop/src/renderer/src/command-center/components/RunActivityPanel.tsx`: follows the run while
  the card is mounted, prints each fact once, and says `Live` until `run_finished`. The control plane
  keeps its stream open after the last event, so the panel closes it there, and on unmount, without
  reporting the abort as an error.
- `PlanDecisionCard` renders that panel under the plan; `ArtifactCard` knows the run from the
  artifact (dispatched during the turn) or from the task list the launch stored.

## What was measured, on the real app

An isolated instance, nothing of the owner's running stack touched: the Rust control plane with its
own PostgreSQL database, the desktop server on its own ports, a headless browser, a disposable git
repository, the real model endpoint the machine uses and the real worker and reviewer CLIs.

1. The first-run screen created the owner; the team dialog listed the 12 verticals; a project was
   created on the disposable repository with one worker and `Review` autonomy.
2. The owner asked the Orchestrator for one change. The Orchestrator answered with one order
   (12.3 s) and the thread drew the plan card: who does it, the file, the check, one button.
3. `Launch workers` started the run. The same card then printed, in order: the worker started, the
   branches were integrated, `Evidence passed` with the exact command, `exit 0` and the commit,
   `Review approved` naming the reviewer model, the worker's files and model, and `Run finished` —
   six lines, and the badge stopped saying `Live`.
4. The run row in PostgreSQL: status `done`; the events of that run: one `evidence`, one `review`,
   one `task_dispatched`, five `swarm_event`, one `run_finished`.
5. Reopening the conversation, after that run and after two more, replayed the same six lines from
   the stored events, without starting anything and without a `Live` badge.
6. At phone width the panel is inside the card, the page does not scroll sideways, and the six
   lines are all there.
7. No uncaught error and no unhandled rejection for the whole run, including closing the card while
   its stream was open. An earlier run on the same instance (`hello.txt`, 10.5 s) had the same six
   lines; its screenshot is the reason the worker line names the file, the model and the commit
   instead of repeating the raw task summary.

Screenshots in `docs/audit/orchestrator-e9/`: `e9-plan-card.png`, `e9-run-live.png`,
`e9-run-done.png`, `e9-run-390.png`.

The roster fix was checked by deleting the 12 vertical rows of that organization and listing the
agents again: the same request that returned one agent returns 13 after the change.

## Tests

- `desktop/src/shared/runActivity.test.ts`: the evidence line carries command, exit code and commit;
  the review line names the reviewer and its notes; the engine events that repeat are dropped; an
  unknown event is dropped; a row without id, payload or kind does not throw; a replayed stream
  prints each fact once.
- `desktop/src/renderer/src/command-center/components/RunActivityPanel.test.ts`: the panel draws
  nothing without a run, follows the stream and prints each fact once, and when the run reports its
  end it stops saying `Live` and closes the stream.
- `desktop/src/server/controlPlaneRoute.test.ts`: the new route forwards the control plane's frames
  unchanged, refuses an id that is not a run, and answers 501 without a control plane.
- Every one of them fails without the change: the mapping, the panel and the route did not exist.

## Checks

- `cargo fmt --all --check`, `cargo clippy -p kepler-control-plane --all-targets -- -D warnings`.
- `pnpm typecheck`, `pnpm exec vitest run` (353 files, 3418 passed, 4 skipped), `pnpm build`,
  `node scripts/check-budgets.mjs`, `node scripts/check-repo.mjs`.

## What this does not claim

The cost of the run is not in the events: both model calls reported no price, so the line ends at
`Run finished` with no amount, which is what the control plane knew. The run was not merged into
the project's branch: the card keeps saying the work sits on its own branch, as before.
