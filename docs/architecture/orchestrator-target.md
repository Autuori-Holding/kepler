# Kepler Orchestrator: target architecture, December 2026

- **Status:** target, not implementation. No line here certifies that the component exists.
- **Source:** the owner's model (12/12), the reverse of Antigravity 2.39, and the code at `59ad2a6`.
- **Corrections:** six, applied on 12/12 on working branches and summarized in the table after the principle.
- **Gate:** December 26, 2026, listed at the bottom.
- **Diagrams:** the five Mermaid blocks of the original document are source, not delivery. Delivered diagrams are generated with `archify` (12/12 rule); no hand-written Mermaid in docs.

## Principle

The Orchestrator decides, Rust authorizes, the scheduler coordinates, workers execute, the verifier verifies, and the Brain learns only from approved evidence.

## Corrections applied (December 12)

The 12/12 review (`docs/ablations/0003-team-and-two-backends.md` §8) found six things to change. They are on `main` since 12/12 with PR `#63` (merge `c146cdc`). The table says what changed and where the fix lives.

| # | What this document said | What changes | Where |
|---|---|---|---|
| T1 | The ERD created `ORGANIZATION_BRAIN` and `PROJECT_BRAIN` as new tables | The three existing stores remain. `memories` gets `status`, `version`, and `reviewer`, and search reads only approved memories by default. No new brain tables | `main`, `migrations/0019` |
| T2 | `budget_limit` and `budget_reserved` were `float` | Integer cents: `budget_limit_cents` on the roster and `budget_reserved_cents` on the run. A budget that blocks dispatch cannot be a `float` | `main`, `migrations/0017` |
| T3 | The target had no path from the Electron chat to Rust | `POST /api/v1/desktop/session` opens the local session and `GET /api/v1/projects/{id}/brain/search` reads the project brain from the control plane. Without a configured control plane the response is `501` | `main`, `desktop/src/server` |
| T4 | The ERD left a project without a team (`PROJECT_TEAM` optional) | The project is born with its team and the constraint is mandatory: without a roster dispatch has no one to nominate | `main`, `migrations/0017` |
| T5 | The durable queue was drawn as if nothing existed | `workflow_executions` already has attempt, idempotency, and approval. The task level is missing: `task_attempts` with lease and heartbeat | `main`, `migrations/0018` |
| T6 | "LLM Providers" was a control plane dependency | The node exits the target. The provider is called by the CLI runtime, not the control plane. There is no client to write | this document |

The UI is also on `main`: the `Agents` entry is in `NAV_ITEMS`, `Orchestrator` leads to the chat, and the `Teams` tab shows the project roster with amounts in cents.

## 1. What exists, what is partial, what is missing

| Component | Status today | Where |
|---|---|---|
| Orchestrator in chat | done: the sidebar entry leads to the chat, where the composer lives | `CommandCenterApp.tsx:233` |
| Sidebar with agents | done: `Agents` is in `NAV_ITEMS` and opens the agents view | `CommandCenterApp.tsx:84`, `AgentsHubView.tsx:42` |
| Agent pool | done: dispatch resolves the version member and from there runtime, model, and tool | `dispatch.rs`, `teams/store.rs` |
| Project team | exists: `project_teams`, `team_versions`, and `team_members`; the project is born with its team | `migrations/0017` |
| Team version per run | exists: `runs.team_version_id` fixed at dispatch, the run does not read a later version | `migrations/0017` |
| Project brain | partial: `decisions`/`lessons` and `memories` with status, version, and reviewer; the Brain view still reads local JSON | `migrations/0019`, `desktop/src/server/brain` |
| Organization brain | exists, with optional project | `migrations/0006` |
| Durable queue | partial: `workflow_executions` has attempt, idempotency, and approval; tasks have `task_attempts`, without lease renewal | `migrations/0018` |
| Attempt and lease for task | exists: `task_attempts` with one-hour lease and heartbeat; `expired()` does not yet have a loop that calls it | `migrations/0018`, `swarm/attempts.rs` |
| Policy engine | missing | absent |
| Tool gateway | missing: only allow/deny on the agent, not enforced by the control plane | `agents/models.rs` |
| Sandbox | partial: CLI flag (`--sandbox workspace-write`), no gVisor | `agent-adapters/src/lib.rs:311` |
| Independent review | exists: the reviewer is a role of the version, `task_reviews.reviewer_member_id`; the env remains the fallback | `task_reviews`, `dispatch.rs` |
| Costs | partial: `cost.rs` exists, `config/prices.yaml` is empty | `swarm-engine/src/cost.rs` |
| Telemetry | partial: `tracing`, not OpenTelemetry | `bin/kepler-api.rs:5` |
| Audit | partial: `events` append-only, without hash chain | `migrations/0002:35` |
| Desktop → Rust | partial: project brain and team pass through the control plane; projects, runs, and agents remain on the Express BFF | `commandCenterWorker.ts:42`, `desktop/src/server/controlPlane.ts` |

## 2. Data Model

The pool belongs to the organization. The team belongs to the project and each run pins a version.

- `agent_registrations`: the pool. Runtime, command, arguments, tools, model, enabled. No
  `project_id` used by dispatch.
- `project_teams`: one per project, created with the project. `current_version`.
- `team_versions`: immutable. A roster change creates the next version.
- `team_members`: version rows. `agent_id`, `role` (`coordinator`, `worker`, `reviewer`,
  `monitor`), `vertical`, `budget_limit_cents`.
- `runs.team_version_id`: pinned at dispatch. A run never sees a roster change.
- `tasks` + `task_attempts`: attempt, worker, lease, heartbeat, outcome. The lease expires and the
  task becomes available again.
- `task_reviews.reviewer_member_id`: the member who reviewed; textual `reviewer` remains as
  fallback for an unregistered agent.
- Memory: `decisions` and `lessons` per project, `memories` per project and agent,
  `organization_brain_entries` per organization with optional project. **No new tables.**
- Money: `budget_limit_cents` and `budget_reserved_cents` are integers. A budget that blocks
  dispatch cannot be a `float`.

## 3. Order Flow

1. The desktop opens a local session with the control plane (`POST /api/v1/desktop/session`).
2. Chat sends the order to Rust. Single dispatcher: the desktop BFF does not have its own.
3. Rust validates the order and reads the project's team version.
4. Reads context from the project brain and policies from the organization brain.
5. Policy engine authorizes; budget is reserved atomically.
6. Scheduler enqueues tasks; a worker takes the lease and starts the runtime.
7. Worker produces output, commit, and evidence.
8. Verifier runs tests; the reviewer from the version gives the verdict.
9. Only with approved evidence does Rust write the lesson to the project brain and reply in the same
   thread.

## 4. Security

- No agent accesses a project or organization it does not belong to.
- Every tool call goes through the tool gateway.
- Secrets never enter prompts or logs.
- Workers run in an isolated environment.
- Critical operations require human approval.
- Only the Rust control plane dispatches.
- Every relevant operation produces a verifiable event.

Today the first, the sixth only on the Rust path, and the last partially are true. The others are
targets.

## 5. Reliability: the ten tests

| Test | Today |
|---|---|
| API crash during a run | not covered |
| Duplicate dispatch | idempotency only in workflows, not in tasks |
| Concurrent workers | exclusive lease missing |
| Worker timeout | silence watchdog present |
| Provider rate limit | backoff not verified |
| Event overflow | `events` durable, stream no |
| Database unavailable | no test |
| Cross-project access | guard present, test present |
| Unauthorized tool | not enforced by control plane |
| Budget exhausted | floor does not block unknown price |

## 6. Gate

### P0, before Dec 26

- [x] `0017_create_project_teams.sql`: `project_teams`, `team_versions`,
  `team_members`, `runs.team_version_id`, `budget_reserved_cents`.
- [x] `0018_create_task_attempts.sql`: `task_attempts` with lease and heartbeat and
  `task_reviews.reviewer_member_id`.
- [x] Team and roster API; project is born with its team.
- [x] Dispatch resolves member; `runtime/model` remains fallback.
- [x] Reviewer is a role of the version; `KEPLER_REVIEW_MODEL` remains fallback.
- [ ] Desktop goes through control plane for all domains: brain and team already do; BFF
  no longer dispatches and other domains remain open.
- [ ] Single dispatcher: `herdrRouter` retires or becomes a client.

### P1, after Dec 26

- [x] Attempt for tasks with lease and heartbeat; lease renewal during worker is a TODO.
- [ ] Policy engine and tool gateway.
- [ ] Worker sandbox.
- [ ] Atomic budget; fields already in cents.
- [ ] OpenTelemetry and audit with hash chain.
- [x] `memories` with state, version and reviewer: `0019`, search approved only.

### P2

- [ ] Complete UI, accessibility, responsive.
- [ ] Export archify diagrams.

## 7. What This Document Does Not Cover

- The desktop → Rust transport exists for the project brain and the team. It remains to be decided
  who holds the token and to bring the other domains: projects, runs, and agents still talk to the BFF.
- The gVisor sandbox is not sized: cost and CLI compatibility must be measured.
- LLM providers are not called by the control plane: the CLI calls them. The "LLM Providers" node from
  the original document has been removed (T6), and there is no client to write.
- Multi-project teams are out of scope: here a project has a team. If a team owning multiple projects
  is needed, the `project_teams` key changes.

## References

- `docs/decisions/0013-orchestrator-chat-is-the-home.md`
- `docs/decisions/0015-project-team-and-run-pinning.md`
- `docs/ablations/0003-team-and-two-backends.md`
- `docs/architecture/antigravity-2.39-desktop.md`, `antigravity-swarm-plugin.md`
- `ARCHITECTURE.md`
