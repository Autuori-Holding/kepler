# Ablation 0003: the team is the unit, and there are two backends

Date: 2026-12-12. Base: `main` at `59ad2a6`; the diagram branch is at `51944b2`. Reviewed against the
code and the archify diagram. The desktop app was not opened in this pass, so UI rows are reading
verdicts unless marked. The Postgres container was not running, so no row counts were taken.

Method as in `0001-two-repositories.md` and `0002-orchestrator-first.md`: remove one component at a
time and ask what breaks. A **reading verdict** (A) is an argument from the code; a **measurement**
(B) is a run of the product. **C** means not verified.

## 1. The model under test

The owner's words: the Orchestrator works inside the chat, like a CEO. It manages **several teams and
several projects**. The sidebar is where agents are created and verticalised. What is managed is the
**team of a project**, not the single agent, and each team has its **project brain**.

## 2. Where each piece lives today

Two products share the repository and they do not talk to each other.

| Piece | Desktop app (what runs) | Rust control plane |
|---|---|---|
| First screen | `mission_control`, the conversation (`CommandCenterApp.tsx:119`) | none |
| Orchestrator entry | `NAV_ITEMS` row redirects to `plugins/orchestrator` + `verticals` (`:223`) | `POST /api/v1/runs/{id}/orders` |
| Agents UI | `AgentsHubView`, tabs `agents/studio/verticals/runs/herdr/grid` (`:42`), **not in `NAV_ITEMS`** (`:79-88`) | CRUD `/api/v1/agents` |
| Agent model | rich: verticals, skills, MCP, permissions, budget (`shared/commandCenter.ts:276-296`) | flat: runtime, command, args, env, tools, model (`agents/models.rs:12-29`) |
| Agent ↔ project | per-request `agentId`, no durable link (`herdrRouter.ts:831`) | `project_id: Option<Uuid>` (`models.rs:17`) |
| Team | `Team` is org-level **humans** (`shared/commandCenter.ts:37-46`), one seeded (`store.ts:321`), never rendered | absent: no table, no struct, no route |
| Project → team | only a test fixture (`workspaceLayout.test.ts:91`) | absent (`domain.rs:7-12`) |
| Project memory | `memoryEntries` scoped by project + verticals (`intelligence/router.ts:451-455`), plus `BrainSession` | `decisions`/`lessons` (project), `organization_brain_entries` (org, optional project), `memories` (project + agent) |
| Dispatch | `herdrRouter` (`server/autonomous/herdrRouter.ts:831`) | `dispatch_run` (`dispatch.rs:172`) |
| Dispatch reads the agent registry | yes, by `agentId` (`herdrRouter.ts:832`) | **no**: `launch_for_order` parses `runtime/model` (`dispatch.rs:64`) |
| Reviewer | a vertical or the grid | `KEPLER_REVIEW_MODEL` env var (`dispatch.rs:224`) |
| Roles | 12 verticals (`brain/verticals.ts:10`) | run-scoped roster `Coordinator/Worker/Narrator/Monitor` (`swarm-board/src/roster.rs:12-19`) |
| Backend | Express + `data/autcir-state.json` (`store.ts:516`), started in the Electron main (`commandCenterWorker.ts:42-43`) | Axum + Postgres (`state.rs:35`) |
| Does the app call the control plane? | no route in `desktop/src/server` fetches it | the web client and CI do |

Two facts stand out.

1. **The Rust dispatcher never reads the agent registry.** An `Order` carries `model`, `kind`, `files`,
   `read`, `goal`, `steps`, `check`, `verify` (`orders.rs:29-40`). `launch_for_order` turns the
   `runtime/model` string into a process (`dispatch.rs:64`). The `AgentRegistration` rows exist for the
   API only; they do not influence who runs the work.
2. **The desktop app is a self-contained backend.** The Electron main builds the Express router from the
   JSON store and listens on `127.0.0.1` (`commandCenterWorker.ts:42-43`); the brain, governor,
   autonomous, herdr and swarm-board routers are mounted locally (`server/api.ts:2870-2898`). No route
   proxies to Rust. The `api-compatibility-matrix.md` calls this the "Express BFF fallback during
   migration", and today the fallback is the product.

## 3. Ablations

### A1. Remove the Orchestrator chat

The owner names the team and the agent for every order. Nothing validates the order, nothing reviews
the change, nothing meters the cost in one place, and the reasoning behind a choice is not recorded.
Verdict: **keep**. On the Rust path it is the only entry that has the gates (`orders.rs`, `review.rs`,
`cost.rs`); on the desktop path those gates do not exist yet.

### A2. Remove the agents hub from the sidebar

Agent lifecycle means runtime, command, args, env, allowed and disallowed tools, model, verticals,
skills, MCP servers, budget. A form of that size inside a conversation is worse than a page. Verdict:
**keep the hub, expose it**: add `Agents` to `NAV_ITEMS`. Today the hub exists and is unreachable.

### A3. Remove the team (today's state)

This is not a hypothetical: it is the current code. There are zero occurrences of `team` in `crates/`
and in `migrations/`. With no team, every order is ad hoc, the roster is rebuilt from memory, the
reviewer is a global environment variable, and a project cannot say who is accountable for it. The
only durable grouping is the project itself. Verdict: **this is the missing piece**; add the team.

### A4. Collapse the project brain into the organization brain

`Decision` and `Lesson` require a `project_id` (`brain/models.rs:8-9`, not nullable) and are read per
project (`brain/api.rs:22-33`). `organization_brain_entries` already supports an optional `project_id`
and lists both scoped and shared entries (`brain/store.rs:400`, `:516`). The two levels exist and have
different jobs: project history and organization policy. Collapsing them loses the distinction between
"what happened here" and "how we work everywhere". Verdict: **keep both**. Do not add a third "team
brain": with one owning team per project, the project brain *is* the team's brain.

### A5. Remove the desktop backend and keep only Rust

The desktop UI loses every route it uses: projects, agents, runs, brain sessions, governor, autonomous,
herdr, swarm board are all Express handlers over a JSON file (`server/api.ts:2870-2898`). Verdict:
**this is the real migration**, and it is larger than adding a team. Until it happens, the diagram's
"chat → control plane" is the target, not the running path.

### A6. Bind every agent to one project (no pool)

The same specialist would be duplicated per project, and a change to its tools or model would have to
be repeated. The Rust model already allows a nullable `project_id`, but the list query is
`project_id = $2` (`agents/store.rs:80-95`), so an organization-wide agent disappears when the caller
filters by project. Verdict: **keep a shared pool and let the roster bind agents to a project**; fix
the query to include `project_id IS NULL`.

### A7. Keep the reviewer as an environment variable

`KEPLER_REVIEW_MODEL` is one value for the whole process (`dispatch.rs:224`). Two projects cannot have
different reviewers, and the review row names a model, not a member of the team. Verdict: the reviewer
becomes a **roster role**, with the env var as a fallback.

### A8. Keep the roster only inside the run

The swarm board already models a roster: `Role::{Coordinator, Worker, Narrator, Monitor, Other}`,
`Member` with model, wake mode, channels and read cursor, persisted as `members.json`
(`swarm-board/src/roster.rs:12-142`), living inside the coordinator's conversation
(`docs/architecture/antigravity-swarm-plugin.md:68`). It is the best role model in the repository and it
dies with the run. Verdict: **promote it**: the durable team is the roster; a run instantiates a copy.

| # | Removed | What breaks | Verdict |
|---|---|---|---|
| A1 | Orchestrator chat | no single entry with validation, review and cost | keep |
| A2 | Agents hub | agent lifecycle moves into the chat | keep and expose |
| A3 | Team | every order ad hoc, no accountability | add |
| A4 | Project scope in memory | project history mixed with policy | keep two levels |
| A5 | Desktop BFF | the app has no backend | migrate |
| A6 | Agent pool | duplication, no reuse | keep pool |
| A7 | Reviewer as env | one reviewer for every project | make it a role |
| A8 | Run-scoped roster | the team dies with the run | promote |

## 4. The memory question, in numbers

| Store | Key | Written by | Read by | Scope |
|---|---|---|---|---|
| `memories` | project + agent | `swarm/store.rs:248`, `POST /projects/{id}/memories` | `search_memories` (`:285`); **not by dispatch** | project |
| `decisions` | project (required) | `brain/api.rs:111` | `:150`, search `:308` | project |
| `lessons` | project (required) | `:209` | `:247`, search | project |
| `organization_brain_entries` | org + optional project | `:338` | `:389`, `:425`; list includes project `NULL` | organization |
| desktop `memoryEntries` | project + vertical + query | desktop scheduler | `retrieveScopedMemory` (`intelligence/router.ts:451`) | desktop JSON |
| desktop `BrainSession` | conversation | `brain/router.ts:370` | `BrainView` | desktop JSON |

Six stores, four of them able to hold a "project memory". The desktop already scopes memory by project
and vertical, which is the owner's idea implemented locally. The Rust `memories` table has the right
shape (project + agent + kind) and no reader on the work path. Verdict: three levels are enough
(organization, project, agent observation); the desktop stores converge on them.

## 5. Research

| Source | What it says | What it implies here |
|---|---|---|
| [Linear: Teams](https://linear.app/docs/teams) | A workspace has teams; teams contain issues; "projects can belong to a single team or be shared across many teams"; team settings include agents, skills and connectors | The team is the durable unit, the project is work. Do not create a new team per project |
| [GitHub: About teams](https://docs.github.com/en/organizations/organizing-members-into-teams/about-teams) | Teams are organization-level groups for access and notifications, nested, with repo permissions | A team is not a per-repository object. Access and management are different axes |
| [Team Topologies: key concepts](https://teamtopologies.com/key-concepts) | "Keep teams together"; stable teams build shared context; respect cognitive load; the team is the unit of delivery | A team that is recreated for every project loses exactly what makes it a team |
| [Anthropic: multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system) | Orchestrator-worker: a lead agent decomposes, subagents get explicit briefs, separate contexts, and write artifacts; multi-agent uses ~15x tokens; most coding tasks parallelise less than research | The orchestrator is a lead, not a dispatcher of vague tasks. The team is for roles and memory, not for throughput |
| Antigravity 2.39 reverse (`~/Work/reverse/antigravity/README.md:318,339-353`) | `agentmanager` and `native_swarm`; a swarm is a board with a roster, channels and mentions, stored in the coordinator's conversation | Antigravity manages agents and run-scoped swarms; **it has no team entity**. The team is Kepler's differentiator |

Two corrections the research forces on the first diagram.

- "One team per project" read literally creates a new team for every project. Linear and Team
  Topologies both point the other way: a durable team, which may own several projects. A project has
  one **owning** team; contributing teams can come later.
- The orchestrator-worker result is about *parallel research*, not about coding. The team must earn its
  keep through memory and accountability, not through an expected speed-up.

## 6. Verdict

What is organized:

- the product direction: decisions `0012` and `0013` say the chat is the home and the Brain is memory;
- the Rust domain: tenancy and project access guards (`guards.rs:16-37`), brain endpoints, order
  validation, worktrees, review, cost meter, forward-only migrations;
- the swarm board roster: roles, wake modes, channels, read cursor, tolerant JSON round-trip;
- the CI: four green checks on the diagram branch.

What is not organized:

1. **The team does not exist** in the domain, in the database, or in the desktop `Project` type.
2. **The agent registry does not drive dispatch** on the Rust path: the order names a model string.
3. **The reviewer is an environment variable**, not a member.
4. **There are two backends and two brains**, and the app the owner runs is the one without the gates.
5. **The sidebar cannot reach the agents hub**, and `Orchestrator` is a redirect to a plugins sub-view.
6. **Memory has six stores**, four of them able to answer "what does this project know".

The smallest correct model, and the recommendation:

1. A project owns one team (`project_teams`), created with the project. `team_versions` is immutable,
   and `team_members` belongs to a version with a process role (coordinator, worker, reviewer,
   monitor), a vertical and a budget in cents.
2. `runs.team_version_id` is pinned at dispatch. A run never reads a later roster.
3. The project brain is the team's working memory: `decisions`, `lessons`, `memories` stay
   project-scoped. No fourth table.
4. The organization brain keeps policy and standards, with optional project scope, as it does today.
5. Dispatch takes `team_version_id` + role, or an `agent_id`, and resolves runtime, model and tools
   from the registry; the `runtime/model` string remains the fallback for an unregistered agent.
6. The reviewer is a member with the `reviewer` role; `KEPLER_REVIEW_MODEL` is the fallback.
7. Agents are a shared pool. Membership binds them; the agent row does not name a project.
8. One backend: the desktop domain routes converge on the Rust control plane. Until then, every
   diagram shows both paths.

The first pass recommended an organization-level team that owns several projects, following Linear and
Team Topologies. The owner's target document says the opposite: a team per project, with a version per
run. The version pin removes the risk of that shape, because a roster that changes between runs cannot
rewrite a finished run. A team across projects would change the key on `project_teams`, not the
version mechanism, so the choice is reversible.

## 7. Plan to 26 December

| By | Work | Gate |
|---|---|---|
| 13 Dec | Decision `0015` written from the target document | Accepted; supersedes the first recommendation |
| 15 Dec | Migration `0017`: `project_teams`, `team_versions`, `team_members`, `runs.team_version_id` | up and down on a copy; three tests |
| 17 Dec | Teams API and roster CRUD; project creation sets the owning team | OpenAPI + tests |
| 19 Dec | Dispatch resolves `agent_id`/team; model string fallback | E10 rerun with a team member |
| 21 Dec | Reviewer as a roster role; env fallback | review row names the member |
| 23 Dec | Desktop: `Agents` and `Teams` in the sidebar; project shows its team; project brain reads Rust | browser pass, desktop and mobile |
| 25 Dec | One backend: proxy the domain routes or retire them | no route served twice |
| 26 Dec | Ablation `0004` with measurements | E10 with a team; no regression |

If a step slips, cut scope, not the gate. The 26 December gate is: one team row, one project bound to
it, one order dispatched to a named member, one review by a named member, and the desktop reading that
project's brain from Rust.

## 8. The 26 December target, reviewed

The owner's target document (`docs/architecture/orchestrator-target.md`) has the right skeleton: the
Orchestrator decides, Rust authorizes, the queue schedules, workers execute, the verifier verifies, the
Brain learns from approved evidence. Six things must change before the migration is written, because
three of them change the schema.

| # | Finding | Severity | Fix | Esito |
|---|---|---|---|---|
| T1 | The ERD creates `ORGANIZATION_BRAIN` and `PROJECT_BRAIN` as new tables | error | Use the existing three stores: `organization_brain_entries`, `decisions`/`lessons`, `memories`. Add `status`, `version`, `reviewer` to `memories` | resolved in `main` (PR #63): migration `0019`, approved-only search, no new brain table |
| T2 | `budget_limit` and `budget_reserved` are floats | error | Integer cents or `NUMERIC`. The existing `cost_usd: Option<f64>` is an estimate, not a gate | resolved in `main` (PR #63): `budget_limit_cents` in the roster, `budget_reserved_cents` on the run |
| T3 | The target has no path from the Electron chat to Rust | gap | Add `POST /api/v1/desktop/session` and the loopback credential; today the app is Express and never calls Rust | resolved in `main` (PR #63): session plus `GET /api/v1/projects/{id}/brain/search`, `501` when unconfigured |
| T4 | The ERD let a project exist without a team (`PROJECT_TEAM` optional) | error | Required at creation; dispatch has no roster without it | resolved in `main` (PR #63): migration `0017`, team created with the project |
| T5 | The durable queue is drawn as greenfield | nuance | `workflow_executions` already has `attempt`, `max_attempts`, `idempotency_key`, `next_run_at`, `approval_required`. The missing piece is task-level `task_attempts` with lease and heartbeat | resolved in `main` (PR #63): migration `0018`, `task_attempts` |
| T6 | "LLM Providers" is drawn as a dependency of the control plane | error | The CLI runtime calls the provider; the control plane does not. Remove the node or put it behind the runtime | resolved by removing the node from the target, in `main` (PR #63); no client was written |
| T7 | `TEAM_VERSION` pinned by the run | keep | Adopted in decision `0015`; it is the strongest part of the document | adopted, and `main` implements the pin with `runs.team_version_id` |

T1 is the one that would quietly create a fourth memory system. T3 is the one that would make the
target look reachable when it is not. T4 is the one that would let a project run without a team, which
is exactly the state the document wants to end.

On 12 December the six fixes entered `main` with PR `#63` (merge `c146cdc`). T6 needed no code: the
node leaves the target. The schema changes are `0017` and `0018` (teams, attempts) and `0019`
(memory governance). The `Esito` column names the PR, not the branch, because the branches are gone.

## 9. What was not verified

- The Postgres container was not running, so the number of teams, projects and agents was not measured.
- The desktop app was not opened in this pass; every UI verdict is from the code.
- The two dispatchers were not run side by side.
- Antigravity's internals come from the local dossier, not from a new read of the package today.
- The web client routes come from `the former web/ client documentation (removed with the client)`, not from a run.
- The target document's claims were reviewed against the code, not executed.
- The five diagrams of the target were not generated with `archify` yet; the original Mermaid blocks
  are source, not delivered diagrams.

Still open after the merge:

- The desktop app was not run in this round, so `Agents` in the sidebar, the `Teams` tab and the brain
  search from Rust are supported by tests and typecheck, not by a session on screen.
- Migrations `0017`, `0018` and `0019` were applied on a throwaway Postgres by the builders, not to the
  kepler database, and never rolled back.
- No row counts: teams, team versions, members, task attempts and approved memories are unmeasured.
- No order was dispatched to a team member and no review was written by a named member.
