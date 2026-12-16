# Ablative engineering program: loop state

One state file for the program. The backlog of record for the Rust-only move stays in
[RUST-ONLY-PLAN.md](RUST-ONLY-PLAN.md) and architecture decisions stay in
[../decisions/README.md](../decisions/README.md), so this file links instead of duplicating them.

## Current state

- Date: 2026-12-15. Base: `main` at `899039166e550b1867bb9187e122370325236bd9`, clean tree.
- Program branch: `lavoro/ablativo`, worktree outside the main checkout, target directory under
  `~/.cache/kepler-ablativo/`.
- Phase: L2 and R1 done, F1-F6 fixed, R2 complete, R3 done, R4a inbox done, R5.1 documents
  done, R4b governance core done, R5.2 human memory done, R5.3 brain-stream checkpoints
  done, R4c task cards and routines done, R5.5 plans core and launch done, R6 verticals,
  market and boards done, R7 audit done. Next action: brain-notes adapter, model-routes,
  then store core. Still open: PTY WebSocket transport
  (needs the axum ws feature, owner-approved dependency).
  Still open inside R2: deleting the Node
  auth handlers lands with R8 (the desktop suite boots Node alone, so its login helpers need
  Node auth until the harness gains a Rust side), and the live-instance cutover on a
  supervised restart. L3, L4 and U1 stay blocked on the owner (shell removal, client choice,
  new-dependency spike).
  F7 stays as designed: the viewer middleware is the single control, documented in
  ARCHITECTURE.md, and the guards HTTP test proves viewers change nothing. Of the 41 traced routes with no screen caller, 32 are removed and 9 stay on purpose:
  the 3 PTY fallback routes (the WebSocket fallback reaches them from inside the client), the
  4 external-by-design routes (health, both webhooks, workflow inbound), and `GET /runs/:id`
  plus `GET /tasks/:id` (documented Rust-contract paths; their Node copies wait for R1).
- Blockers: none. Items marked "needs owner" in RUST-ONLY-PLAN (L3, L4, U1) stay untouched.

## Baseline on 8990391 (all run locally, exact revision above)

| Check | Result |
|---|---|
| `node scripts/check-repo.mjs` | pass, 1,550 tracked files |
| `cargo fmt --all --check` | pass |
| `cargo clippy --workspace --all-targets -- -D warnings` | pass |
| `cargo test --workspace` | pass, 35 test binaries, exit 0 |
| Contract: generated OpenAPI diffed against `contracts/openapi.json` | identical |
| Web (root): `pnpm install --frozen-lockfile`, `typecheck`, `build` | pass |
| Desktop: `pnpm install --frozen-lockfile`, `typecheck` | pass |
| Desktop: `pnpm exec vitest run` | pass, 354 files, 3,425 passed, 4 skipped |
| Desktop: `pnpm build`, `node ../scripts/check-budgets.mjs` | pass |

Not run locally: the PostgreSQL gates (`scripts/verify-m3.sh`, `scripts/verify-k12-k20.sh`, the
`guards` HTTP tests). They need Docker PostgreSQL 16 and `KEPLER_TEST_DATABASE_URL`; without it
the Rust tests skip database work. CI runs them in the `postgres` job. Treat DB-backed behavior
as unverified until that job or a local run covers it.

Environment note: in this shell the default `pnpm` shim errors (the active Node 26.15 toolchain
ships no pnpm). The runs above used the existing Node 26.14.0 `bin` directory first in `PATH`
(pnpm 12.26.0, the version CI pins). Nothing was installed.

## Inventory (tracked files, code lines excluding tests)

| Area | Files | Code lines |
|---|---:|---:|
| `desktop/src/renderer` | 336 | 83,907 |
| `desktop/src/server` (Node interface server) | 164 | 41,909 |
| `desktop/src/main` + `preload` + `shared` | 386 | 39,259 |
| `crates/control-plane` | 63 | 20,123 |
| `desktop/convex` | 144 | 15,286 |
| other `crates/` (12 crates) | 53 | 12,802 |
| `web/` (second client) | 58 | 5,208 |
| `migrations/` | 29 | 776 |

Findings from the crate trace: no crate is dead (every crate has a dependent or a binary), and the
control plane registers 110 method routes over 109 documented paths. One drift: the module table
in `ARCHITECTURE.md` omits seven route families that exist in code (`automations`, `boards`,
`creative`, `knowledge`, `research`, `skills`, `teams`). Doc fix queued, not mixed into code slices.

## Security and tenancy findings (Rust control plane)

Verified directly against the source at the base revision unless marked reported.

| ID | Finding | Evidence | Priority |
|---|---|---|---|
| F1 | ~~Existence oracle~~ Fixed 2026-12-15: all eight cross-organization guard branches now return the same validation "not found" as a missing resource, as ARCHITECTURE promises. The three old 403 expectations in the guards HTTP test became 422 and pass against real PostgreSQL 16 | `api/guards.rs`, `brain/api.rs`, `brain/scoped_api.rs` | done |
| F2 | ~~`spawn_agent_session` passes body `run_id`/`task_id` unchecked~~ Fixed 2026-12-15: run access, run-to-project pairing, task-in-run (or task access without a run) and agent-to-project pairing are all checked before anything spawns; a new guards HTTP test proves mismatched pairs answer 422 against PostgreSQL 16. Still by design, recorded here: a writer role may name a command when no agent is given (that is the agent runtime's purpose), and the process starts before its session row because the row stores the runtime's session id | `agents/api.rs` spawn handler | done (pairing) |
| F3 | ~~Chat send ensures project/run separately~~ Fixed 2026-12-15: the send handler now checks run-to-project pairing and agent-to-project pairing when both ids are present | `orchestrator/chat/api.rs` | done |
| F4 | ~~Org-brain list/search accept an unensured query `project_id`~~ Fixed 2026-12-15: both handlers ensure the project when the parameter is present, so a foreign id answers not-found instead of silently widening | `brain/api.rs` list/search handlers | done |
| F5 | ~~Idempotency keys are a global namespace~~ Fixed 2026-12-15 by migration 0030: uniqueness is now per `(run_id, idempotency_key)`, the store lookup is scoped to the run, and an insert race lost to a concurrent retry returns the winner's row. No existing row can violate the new index (the old one forbade every duplicate). Proven by a guards HTTP test over PostgreSQL 16: same-run retry returns the same workflow, same key in another organization creates its own | migration 0030, `workflow/store.rs` | done |
| F6 | ~~Six handlers stringify any store error into a validation response~~ Fixed 2026-12-15: one `ApiError::from_store_error` helper (sqlx downcast to generic internal, domain messages kept) used by all eight store-error sites, with unit tests proven red against a mutated helper | `error.rs` `from_store_error` | done |
| F7 | Viewer exclusion rests on one middleware list; most mutating handlers do not re-check role (reported) | `api/mod.rs` `viewers_read_only` | P3 hardening |

Positive observations: handler guard coverage is complete today (only health and the
register/login/logout/desktop-session endpoints are unguarded, by design), and no
`unwrap`/`expect` on request data exists in non-test control-plane code.

## Audit log

- 2026-12-15: baseline above run green on `8990391`. RUST-ONLY-PLAN header was stale (base
  `f728d72`, branch `lavoro/pulizia`); that branch is fully merged into `main`, so the next items
  are L2 then R1 as the plan says. No open pull requests at baseline time.
- 2026-12-15: L2 consumer trace complete. Client side confirmed: 17 desktop methods never used
  (plus 2 web methods, `spawnAgentSession` and `interruptAgentSession`); 3 desktop methods are
  internal-only (`writeWebPtyInput`, `resizeWebPtySession`, `connectWebPtyStream`) and stay.
  Node side corrects the plan: 292 distinct routes, 251 with a screen caller, 41 without
  (20 whose client method existed unused, 21 with no client method at all), not 22. Four are
  external by design and stay regardless: `GET /health`, `POST /webhooks/github`,
  `POST /webhooks/eros`, `POST /workflows/:id/inbound`. Ten of the 41 are covered only by
  server tests, which must be removed or rewritten with their routes.
- 2026-12-15: L2a done. Removed the 19 never-used client methods (17 desktop, 2 web) and their
  now-orphaned imports; server routes untouched. Web and desktop typecheck, builds, budgets and
  the full desktop suite (354 files) pass.
- 2026-12-15: L2b done. Removed the 17 group A node routes and everything only they reached:
  the two agent-market project routes (with `suggestTeam` and its helpers), the herdr machine
  registry routes (with `probeHerdrMachine` and `registerHerdrMachineCli`; the persisted
  machine state stays), `POST /brain/plans/:id/execute` (with `selectEligibleSteps`), the
  `GET /brain/project/:id` proxy (with `searchProjectBrain`), `searchBrainConversations`, and
  the shared types only those paths used (`OverviewSummary`, `ProjectBrain*`, `TeamSuggestion`).
  Tests that only exercised those routes were removed; the rest of each file stays. Desktop
  suite: 353 files, 3,413 passed, 4 skipped; web and Electron builds pass. Found debt, left for
  a later slice: nine imports in `brain/router.ts` that no code in the file uses.
- 2026-12-15: L2c done. Removed the 15 group B routes with no client method, plus 3 shadowed
  duplicate registrations in the web parity router (agents PATCH/DELETE, verticals DELETE)
  that the earlier mounts always answered first. Kept on purpose: see the phase note above.
- 2026-12-15: F6 fixed. `ApiError::from_store_error` now owns the sqlx-downcast mapping; the
  four brain sites, two swarm sites and the two pre-existing inline copies all use it. The two
  new unit tests pass, the workspace suite passes, and breaking the mapping on purpose makes
  the database-error test fail (checked, then restored and re-verified green).
- 2026-12-15: F1/F3/F4 fixed. Cross-organization guard answers are uniform not-found in
  `api/guards.rs`, `brain/api.rs` and `brain/scoped_api.rs`; org-brain list/search ensure a
  supplied project; chat send checks run/project and agent/project pairing. Verified against
  an ephemeral PostgreSQL 16: guards HTTP tests (4) and the full workspace suite pass with
  `KEPLER_TEST_DATABASE_URL` set; fmt and clippy clean.
- 2026-12-15: F2 pairing fixed. `spawn_agent_session` ensures the run, the run-to-project pair,
  the task-to-run pair (or the task alone) and the agent-to-project pair before spawning; new
  guards test `spawn_rejects_ids_that_do_not_pair` replays three mismatches over HTTP against
  PostgreSQL 16 (5 guards tests pass, workspace green, fmt/clippy clean).
- 2026-12-15: F5 fixed by migration 0030 (per-run idempotency uniqueness, data-preserving).
  Store lookup scoped to the run; insert race returns the winner. New guards test proves
  same-run retry and cross-organization independence over PostgreSQL 16 (6 guards tests pass).
- 2026-12-15: doc drift corrected. ARCHITECTURE.md module table gained the seven missing route
  families (automations, boards, creative, knowledge, research, skills, teams); ROADMAP.md
  counts and job/port claims updated to the measured state; the nine dead imports in
  `brain/router.ts` noted under L2b are removed (desktop typecheck passes).
- 2026-12-15: R1 done. The control plane serves the built Command Center from
  `KEPLER_WEB_DIR` (SPA fallback, traversal refused) and forwards unmatched `/api/v1` routes
  to `KEPLER_NODE_FALLBACK_URL` with headers and body intact, streaming included; without the
  fallback URL an unowned route answers 501. No new dependency (reqwest was already linked).
  Proven end to end over one origin: static shell, SPA route, proxied GET and POST with body
  and authorization forwarded, an owned Rust route answered by Rust (401), missing asset 404
  and traversal refusal. Contract unchanged (the fallback adds no documented route).
- 2026-12-15: R2 backup taken before any account work: live Node state copied to
  `~/.cache/kepler-ordine-auth/backup-2026-12-15/` (304,525 bytes, sha256 verified against the
  source at copy time, JSON parses, exactly one user account inside).
- 2026-12-15: R2 code complete. Rust now owns the full auth surface in Node shapes: status,
  claim, OIDC start (the callback never existed on Node either), invites and accept-invite
  (migration 0031), plus scrypt verification with transparent upgrade to argon2 on first
  login, so imported Node accounts sign in with their existing passwords. The
  `import-node-users` tool moves accounts idempotently; proven end to end on PostgreSQL 16
  (import, idempotent re-import, scrypt login, hash upgrade, second login). Guards HTTP suite
  grew to 9 tests (claim on a dedicated database, invites lifecycle, scrypt upgrade), all
  green with the full workspace. Node auth handlers stay until the Electron bridge sends
  auth paths to Rust (R2b): deleting them now would break the live login on next restart,
  because the bridge forwards everything to the Node worker today. Client OIDC field fixed
  (`authorizationUrl`, was read as `authorizeUrl` and never worked).
- 2026-12-15: R2b bridge switch done. With a control plane configured, the Electron bridge
  sends auth paths straight to Rust; the Node authenticate gate accepts Rust-minted tokens
  through a `/auth/me` resolver and mirrors the account into the local store on first sight
  (random unusable password, Rust alone verifies credentials). Without a configured control
  plane both sides behave exactly as before. Node auth handlers stay until R8: the desktop
  suite boots Node without Rust, so deleting them now would break its login helpers, and the
  live cutover remains a supervised restart.
- 2026-12-15: R3 projects done (migration 0032). Rust answers the full project surface in both
  client shapes at once: list carries `items` (web) and `projects` (Command Center), create
  carries the flat Rust project plus the nested Command Center record, and update/delete/members
  match Node semantics (owner cannot be removed, unknown users are not found, invalid enum
  values are ignored). Key derivation mirrors Node's (truncate to 12, clean, fall back to the
  name, then `PRJ`). Proven by a new guards HTTP test over PostgreSQL 16 (10 guards tests green,
  workspace green, web typecheck green, contract regenerated). Repositories and workspace remain
  as R3b: they carry git sync, local folder attach, indexing and the shell/PTY surface, which
  need their own careful slice.
- 2026-12-15: R3b repositories done (migration 0033). Rust answers list/create/sync/delete with
  Node shapes, GitHub sync replicating Node's snapshot mapping (token from
  `KEPLER_GITHUB_TOKEN`, absent = public-only), local attach with git metadata read through the
  git CLI, folder listing confined to the home directory, and local indexing through the knowledge
  engine. Remote (GitHub) indexing and the failed-workflow notification are documented gaps, and
  the workspace file/git/PTY surface is R3c. Proven by a new guards HTTP test over PostgreSQL 16
  (11 guards tests green, workspace green, contract regenerated).
- 2026-12-15: R3c files slice done (no migration). Rust answers workspace file list/read/save,
  search, git-diff, live code-intel, the allowlisted shell runner and the five editor plugin
  actions. Security posture is stricter than Node in four documented places: roots come only
  from attached repositories of the caller's organization (no cross-project or server-cwd
  fallback), confinement canonicalises and denies `.git`/`.env*` on read and write alike,
  child processes run env-sanitised (clear env, minimal PATH), and the host surface polarity
  flipped to Node's (opt-in env or loopback bind; `index_repository` gated too, R3b change).
  Plugin actions run without the Node plugin-registry gate (registry arrives with R7).
  Proven by a guards HTTP test over PostgreSQL 16 (12 guards tests green; one pre-existing
  environment-probe lib test flakes under full parallel load and passes isolated). PTY,
  worktrees, attach-current/clone and brain-stream checkpoints are R3c-2/R5.
- 2026-12-15: R4a inbox done (migration 0034). Rust answers notifications (list, patch,
  mark-all-read) and incidents (list, create with timeline seed, patch with status/note
  timeline entries and resolved stamp) in Node shapes, organization-scoped. Incident
  declaration emits the same severity notification Node sends, through the shared
  `add_notification` producer every later family reuses (newest 500 kept, as Node capped).
  Proven by a new guards HTTP test over PostgreSQL 16 (13 guards tests green, workspace
  green, clippy/fmt clean, contract regenerated with the new paths registered this time).
  Approvals, budgets, policies, task cards and routines are R4b.
- 2026-12-15: R3c-2 done (no migration). Rust answers isolated worktrees (list/create/remove/
  diff/merge inside the canonical `.kepler-worktrees` container, slug rules and merge
  dirty-checks mirroring Node, with merge abort-on-conflict and the container's own untracked
  line excluded from the dirty check as documented deviations), attach-current against the
  configured workspace root, HTTPS clone-github with Node's URL validation, and owner-scoped
  PTY sessions (TerminalManager directly: per-user caps with own-LRU eviction, 15-minute idle
  reap, redacted replay buffer, SSE ready/data/exit streams). The PTY WebSocket transport is
  not registered: enabling axum's ws feature is a new transitive dependency for the owner to
  approve, and the client already falls back to SSE. Proven by guards HTTP tests over
  PostgreSQL 16 (15 guards tests green, workspace green, contract regenerated).
- 2026-12-15: R5.1 documents done (migration 0035). Rust answers the full documents CRUD in
  Node shapes (`{documents}`, `{document}`, `{ok}`), organization-scoped, with Node's defaults
  (category `adr`, source `local`), URL sanitisation, 40k content cap, short-title patch
  ignored and author names from the identity row. Proven by a new guards HTTP test over
  PostgreSQL 16 (16 guards tests green, workspace green, contract regenerated, paths
  registered). Memory unification is next in R5 (R5.2): the R5 inventory mapped three
  competing memory models and recommends one canonical store decision before coding.
- 2026-12-15: R4b governance core done (migration 0036). Rust answers approvals (list with
  project-membership visibility, create with the approval notification, decide with Node's
  exact validation order and self-approval rule), budgets (cents inside, USD numbers on the
  wire, status computed at creation) and policies (seeded per organization at migration,
  registration, claim and import; deletable without resurrection). Gates map Node
  permissions onto Rust roles: decide and governance:write are Owner/Admin only. Proven by
  a guards HTTP test over PostgreSQL 16 (17 guards tests green, workspace green, contract
  regenerated with paths registered). Task cards and routines are R4c.

- 2026-12-15: R5.2 human memory done (migration 0037 extends the scoped store). Node-shaped
  `/api/v1/memory` routes now live over `scoped_brain_entries`, the one store agents read in
  prompts: the organization scope joins the exact-one-scope rule, memory columns arrive
  (type, repository, vertical, source, confidence, evidence refs, supersede links,
  `approved_decision`), approved decisions refuse silent overwrites with 409 and supersede
  into a new versioned row, and invalidation maps to the archived status. Swarm memories stay
  worker-internal and organization brain entries stay legacy. Proven by a guards HTTP test
  over PostgreSQL 16 (18 guards tests green, workspace green, contract regenerated, paths
  registered). R4c renumbered its own migration to 0039 when rebasing onto this line.

- 2026-12-15: R4c task cards and routines done (migration 0039 after the rebase renumber).
  Board cards are their own aggregate (`project_task_cards`)
  beside swarm run tasks: `/api/v1/tasks` serves both card-first by id, dispatch records
  launched cards and mirrors terminal worker outcomes onto them, and routines (manual,
  every, daily, card_failed, card_ready) ask the Orchestrator through `ask_for_plan`,
  hold plans for a human unless auto-launch is on, and launch through the existing
  dispatch path. The API binary claims due routines in its recovery loop, and the
  Electron bridge forwards `/tasks` and `/routines` to the control plane when one is
  configured. Proven by a guards HTTP test over PostgreSQL 16 (21 guards tests green
  after the rebase onto the merged R5.2/R5.3 main line, workspace green, contract
  regenerated, paths registered; the bridge predicate test runs in the desktop CI job).

- 2026-12-15: R5.3 brain-stream checkpoints done (migration 0038). The stream thread reads
  (sessions, turns, telemetry) are synthesized from `orchestrator_turns`/`orchestrator_events`
  in Node shapes; meta (title/pin/archive), fork, delete, hunk status, checkpoint list and
  restore live in `brain/stream.rs` over `brain_conversations`/`brain_checkpoints`/
  `brain_hunk_statuses`. The checkpoint engine (`brain/checkpoints.rs`) snapshots the
  previous content before workspace saves and diff applies, and restore validates every
  confined path before writing any (Node restored partially). Node SQLite turns from the
  local tool loop are not migrated; `POST /brain/stream` itself stays Node-side, its
  translator already delegates to Rust chat. Proven by two guards HTTP tests over
  PostgreSQL 16 (20 guards tests green, workspace green, contract regenerated, paths
  registered; one query bug found and fixed: PostgreSQL has no MAX(uuid)).

- 2026-12-15: R5.5 plans core done (migration 0040). Legacy brain sessions, the deterministic
  plan engine (classification, project detection, scoped-memory scoring, parallel DAG,
  route-table annotation), plans list/review-comments/evidence/complete, bench board and
  project context are answered by Rust in Node shapes. Model resolution stays null with
  Node's exact empty-registry reason until a model-routes store exists; verticals are the
  12 core constants; classification and redaction are hand-rolled ports (no regex crate).
  `POST /brain/launch` follows as its own slice. Proven by unit tests plus a guards HTTP
  test over PostgreSQL 16 (22 guards tests green, workspace green, contract regenerated).

- 2026-12-15: R5.5 launch done. `POST /api/v1/brain/launch` shares `launch_plan_core` with
  routine runs (extracted from `launch_plan`): orders validation, project access, monthly
  budget gate, local-folder precheck, then dispatch returning 202 with the task list;
  dispatch failures surface as 502. Proven by a guards HTTP test over PostgreSQL 16 (23
  guards tests green on this stack, workspace green, contract regenerated). The happy-path
  dispatch itself is covered by the routine-launch machinery, not exercised end-to-end here.

- 2026-12-15: R6 verticals done (migration 0041). The engineering verticals registry is
  answered by Rust: per-organization seeding of the 12 core verticals on first list,
  create/patch/delete with Node's validation, limit clamps and core protection. Plan
  classification still reads the compile-time core constants; paused custom verticals do
  not affect it yet. Proven by a guards HTTP test over PostgreSQL 16 (24 guards tests
  green on this stack, workspace green, contract regenerated).

- 2026-12-15: R6 agent market done. The on-disk agent catalog scan (front-matter headers,
  symlink-skipping), kepler.yaml export/import (hand-rolled port of Node's serializer,
  no new dependency), and the team-agents adapter (same-slug upsert) are answered by
  Rust. Imported personas land as `generic_cli` registrations (the runtime check has no
  `herdr` value). Proven by unit tests plus a guards HTTP test over PostgreSQL 16
  (25 guards tests green on this stack, workspace green, contract regenerated).

- 2026-12-15: R7 audit log done (migration 0042). `audit_events` is a per-organization
  SHA-256 hash chain using Node's canonical hash input byte for byte (field order,
  undefined omission, GENESIS seed), appended under an advisory lock via the shared
  `append_audit` helper and redacted like Node. `GET /audit-logs` and `/verify` answer
  in Node shapes; the first producers wired are vertical create/update/delete. Proven
  by a guards HTTP test over PostgreSQL 16 (26 guards tests green on this stack,
  workspace green, contract regenerated), including tamper detection naming the broken id.

- 2026-12-15: R6/R7 quick wins done. Swarm boards are read from `KEPLER_SWARM_ROOT`
  with Node's parsing rules (torn tail lines ignored, corrupt middle lines named),
  `GET /events/stream` is a per-organization SSE broadcast fed by inbox and workspace
  writes (lagging receivers get a resync frame), and `GET /storage/stats` answers from
  PostgreSQL counts. Proven by three new guards HTTP tests plus the full suite over
  PostgreSQL 16 (29 guards tests green after the rebase onto audit, workspace green, contract regenerated).

- 2026-12-15: R7 brain-notes and plan/tasks adapters done. The four scoped Brains of a
  project (owner, team, project, agents) are served directly over the scoped store with
  gateway reachability rules and promote transitions; `GET /plan/tasks` answers card-first
  then swarm task statuses for the thread poller. Proven by a guards HTTP test over
  PostgreSQL 16 (30 guards tests green on this stack, workspace green, contract regenerated).

- 2026-12-15: R7 model-routes done (migration 0043). The registry (seeded from Node's
  default role routes on first list), CRUD with Node validation and clamps, and the
  `selectModelRoute` resolution port are answered by Rust, with audit appends on
  create/update/delete. `POST` configured defaults to false until the integrations
  slice gives it a provider-status source. Proven by unit tests plus a guards HTTP
  test over PostgreSQL 16 (31 guards tests green on this stack, workspace green,
  contract regenerated).

- 2026-12-15: R7 team members done. `GET/POST /api/v1/team/members` and PATCH answer in
  Node shapes over the Rust user store: Node role names map onto the four Rust roles,
  creation validates and hashes like Node, suspension revokes sessions, and changes are
  audit-appended. Proven by a guards HTTP test over PostgreSQL 16 (32 guards tests green
  on this stack, workspace green, contract regenerated).

- 2026-12-15: R7a store core done (migration 0044). MCP servers, plugins and JSON hooks
  are answered by Rust with Node's validation order, command-choice gate, companion
  install/mirror semantics and per-org seeding. Secrets use the Node sealed format
  (AES-256-GCM, AAD-bound) over the already-locked ring/base64 crates promoted to direct
  dependencies — zero new packages in the lockfile. HTTP and stdio probes are ported
  (spawn-per-probe, no pool yet), and the workspace plugin-action gate now consults
  installed plugins with Node's exact 409 strings. Proven by 16 new unit tests
  (including a byte-identical Node interop vector) and 8 guards HTTP tests over
  PostgreSQL 16 (40 guards tests green on this stack, workspace green, contract regenerated).

- 2026-12-15: R7 governor decisions done (migration 0045). The policy engine port,
  decision register (create with gate approval, authorize with self-approval block,
  challenge/resolve), capability registry seeded from Node defaults, tool-policy patch
  and the summary panel are answered by Rust. Skills lifecycle, continuous scan and
  benchmarks follow as their own slice; summary reports those collections as empty
  until then. Proven by a guards HTTP test over PostgreSQL 16 (41 guards tests green
  on this stack, workspace green, contract regenerated).

- 2026-12-15: R7 integrations and backup done (migration 0046). The fixed provider
  catalog (9 integrations seeded per org) answers list/configure/test/disconnect in
  Node shapes: sealed vault secrets with env fallback, SSRF-validated endpoints,
  health checks for GitHub/EROS/OpenHands/MCP (the MCP one reuses the store probe),
  and the redacted `POST /governance/backup` snapshot export. Proven by a guards
  HTTP test over PostgreSQL 16 (42 guards tests green on this stack, workspace green,
  contract regenerated).

- 2026-12-15: R7 governor follow-up done. Skills ingest/review/propose/decide with the
  prompt-injection scan port, capabilities list, model-roles patch, continuous scan
  (CycloneDX SBOM + findings, decision escalation) and the model benchmark harness are
  answered by Rust over new `governor_skills`/`continuous_reports`/`benchmark_runs`
  tables (migration 0047 after the rebase renumber). Summary now reads those
  collections. Proven by unit tests plus guards HTTP tests over PostgreSQL 16
  (44 guards tests green after the rebase onto integrations, workspace green, contract regenerated).

- 2026-12-15: R7 marketplace done. Unified marketplace search (curated-first with live
  registry fetches through the SSRF-validated client), install-skill into the Rust skills
  registry with Node's trusted-origin gate, and the desktop-tools registry proxies are
  answered by Rust. No migration needed. Proven by unit tests plus a guards HTTP test
  over PostgreSQL 16 (42 guards tests green after the rebase onto governor, workspace green, contract regenerated).

- 2026-12-15: R6 herdr fabric A1 done (migration 0049). Status probe, vertical CLI
  bindings, reconcile, CLI registration and route-plan planning are answered by Rust
  over the kepler-runner socket client (added as a path dependency — lockfile package
  count unchanged at 337). Socket-only transport: no CLI fallback or simulated mode,
  documented in the module. Session lifecycle (spawn/send/capture/stop) is A2.
  Proven by unit tests plus a guards HTTP test over PostgreSQL 16 (full file green
  on this base, workspace green, contract regenerated).
- 2026-12-15: R6 autonomous done (migration 0050 after the rebase renumber).
  Overview, capability probe/credentials (sealed), model candidates/compare, mandates
  with closed-loop runs, authorize/retry, and the daemon control/recover surface are
  answered by Rust; the 30s API loop now ticks mandates and recovers interrupted
  workflows. Proven by unit tests plus two guards HTTP tests over PostgreSQL 16
  (48 guards tests green after the rebase onto herdr, workspace green, contract regenerated).

- 2026-12-15: R6 herdr sessions A2/A3 done (migration 0051). Session spawn (mission
  worktree + agent start), send/keys/split/mcp-approval, capture, collect-evidence,
  diff/commit/apply with hash confirmation, open-pr, stop and close-worktree are
  answered by Rust over the runner socket client (new pane methods in kepler-runner).
  Socket-only transport retained from A1; unreachable-socket spawns answer 409 and
  persist nothing. Proven by unit tests plus a dedicated guards binary with a fake
  herdr socket and real temp git repos over PostgreSQL 16 (full guards file green,
  workspace green, contract regenerated).

- 2026-12-15: R7 visual workflows done (migration 0052). Definitions (PUT save,
  publish versioning, schedule), deterministic proposals, validation, and the graph
  execution engine (runs with idempotent client runIds, deliver/cancel/retry) are
  answered by Rust; the shared GET /workflows dispatches on run_id presence so the
  swarm queue keeps its contract. n8n nodes/drafts, mission grants, inbound runs and
  the schedule due-tick remain follow-ups. Proven by unit tests plus two guards HTTP
  tests over PostgreSQL 16 (56 guards tests green after the rebase onto n8n, workspace green, contract regenerated).
  tests over PostgreSQL 16 (55 guards tests green after the rebase onto R8.1, workspace green, contract regenerated).

- 2026-12-15: R7 repo-study, browser verifier and run stop done (migration 0053). The
  deterministic codebase study (languages, stack signals, insights), optional Gemini
  deep pass over REST, insight ingestion into Central Brain Memory, live browser
  inspection with the HTML audit and JSON-hook firing, the verifier subagent record,
  and `POST /runs/{id}/stop` are answered by Rust. Proven by a guards HTTP test over
  PostgreSQL 16 with a real temp git repo and a local stub server (51 guards tests
  green on this stack, workspace green, contract regenerated).

- 2026-12-15: R7 workflows follow-up done (migration 0053 on this branch, renumbered at
  rebase). n8n drafts (editor REST + model blueprint authoring), mission grants with the
  /tmp mailbox poll loop, inbound runs, the wired n8n-workflow node, and mission-session
  runs/deliver over herdr sessions are answered by Rust. Proven by unit tests plus a
  guards HTTP test over PostgreSQL 16 (full file green on this base, workspace green,
  contract regenerated).

- 2026-12-15: R7 phase-9 plans remainder done. Intelligence GET/query over the knowledge
  store, the brain scheduler state, and the plan lifecycle (schedule with the V04 gate,
  pause/resume/cancel, step retry with backoff, workspaces + diff, artifacts, automated
  review and decide, deliver with conflict gates) are answered by Rust over the R5.5 plan
  documents. Proven by unit tests plus three guards HTTP tests over PostgreSQL 16
  (56 guards tests green after the rebase onto n8n, workspace green, contract regenerated).
- 2026-12-15: brain-stream translator done. `POST /api/v1/brain/stream` runs one chat
  turn in-process (chat refactor: `begin_turn` + semantic event channel) and translates
  frames into Node's stream contract (turn_start/delta/artifact/dispatch/done/error),
  including attachment inlining and execute-mode run creation. The local 23-tool loop
  is not ported (Node already delegated to this path whenever a control plane was
  configured). Proven by a guards test against a local model stub over PostgreSQL 16
  (53 guards tests green on this stack, workspace green, contract regenerated).

- 2026-12-15: R8.1 embedded worker removed. The Electron worker thread and its API
  factory are deleted (with the rollup input and the workspace-key helper that only
  it used); the bridge forwards to the configured control plane or serves desktop
  tools locally, and fails loudly without one. Proven by desktop typecheck and the
  bridge predicate tests; the worker-booting test file was deleted with the worker.

- 2026-12-15: R7 webhooks done. `POST /webhooks/github` and `/webhooks/eros` verify
  HMAC-SHA256 over the raw body (fail-closed 503 without a configured secret, Node's
  exact 401 string otherwise) and port the full GitHub handler: index staleness,
  portfolio signals with Node fingerprints, herdr session PR sync, and the merged-PR
  lesson into Central Brain. Eros stays audit-only. Proven by unit vectors plus two
  guards HTTP tests over PostgreSQL 16 (full file green on this base, workspace green,
  contract regenerated).

- 2026-12-15: R8.2 standalone entries removed. `desktop/server.ts` and `daemon.ts` are
  deleted; `start-local.sh ui` now runs the Rust control plane on port 3000 serving
  `desktop/out/web`, the desktop CLI launcher spawns the Rust binary, the npm
  dev/start/daemon scripts are gone, and `scripts/kepler-desktop` fails loudly when
  the control plane is down instead of opening the local Node store.

- 2026-12-15: R8.3 fallback proxy removed. The Rust router no longer forwards unowned
  `/api/v1` paths anywhere: every route has a Rust handler (verified by a fresh
  Node-vs-Rust route diff), unknown API paths answer 404, and static UI serving is
  unchanged. `KEPLER_NODE_FALLBACK_URL` is gone from code, scripts and architecture docs.
  Proven by a guards test for the 404 and the full suite (56 guards tests green).

- 2026-12-15: R8.4 server tree deleted. `desktop/src/server/**` (164 files) and the
  herdr live script are gone; `verticalSkills.json` moved to `desktop/scripts/` for
  er0sSetup, the tsconfig.node include shrank to the shared files it covered before,
  and the server-only dependencies (`@google/genai`, `tsx`) left package.json
  (`express` stays: the main-process tools server uses it). Proven by the release
  and bridge tests, a full electron-vite build (no worker bundle emitted), and
  `check-repo` clean.

- 2026-12-15: R8.5 bridge remnants removed. The per-family forwarding predicates
  (`isAuthPath`, `isTasksOrRoutinesPath`, `isStorePath`) and their tests are deleted:
  with R8.0 they have no callers left. The runtime-credential adoption for local
  launches stays. Proven by the remaining bridge predicate tests (10 passed) and
  `check-repo` clean.

- 2026-12-16: manipulator core landed (Freefall, Dexter-1 and hey-jarvis patterns,
  clean-room). `orchestrator/manipulator.rs` splits the work three ways: the planner
  writes short steps, a manipulator turns one instruction plus fresh frames into the
  next screen action with a done or impossible status, and a decider answers bounded
  questions (for-me, done, risky, stale) with strict yes/no parsing and an `Unknown`
  that escalates to the planner and never widens permissions. The instant command
  grammar runs short phrases with no model call, and every action passes the safety
  gate (dry-run, guide, background, drive) before the executor. A non-streaming
  `model::complete` now backs the model decider. Not in this slice: the Dexter wire
  adapter (WebSocket client, owner-gated with axum `ws`), a desktop or browser
  executor, and voice session routing. Proven by 10 new manipulator tests, the full
  control-plane lib suite (280 passed), clippy `-D warnings`, and `check-repo` clean.

- 2026-12-16: Dexter wire client landed (owner go-ahead for the WebSocket client in
  chat). `orchestrator/dexter.rs` speaks the public Dexter-1 protocol clean-room:
  binary MessagePack over WebSocket, `config` handshake at protocol 106, `view` fixing
  the capture rectangle, `warmup` at exactly that size, then instruction sessions
  streaming `obs` (JPEG plus five-float mouse state, normalised 0..1) and reading
  `actions` rows back into `ScreenAction` coordinates (0..1000) with the step status
  mapped to done, impossible, or in progress. One new dependency,
  `tokio-tungstenite 0.29` (plus its transitive `tungstenite`, `sha1`, `rand` family);
  the MessagePack codec is hand-written for the message subset. `DexterManipulator`
  adapts a session to the manipulator trait; frame bytes now ride on
  `FrameRef::jpeg` (skipped in JSON) and `StepRequest::frame_jpeg`. Not in this
  slice: a capture source that fills those bytes, the live GPU server proof (gated
  test on `KEPLER_DEXTER_LIVE_URL`), and playing rows on a real screen. Proven by
  8 new dexter tests (codec round trips and rejections, handshake shapes, server
  config checks, actions parsing, gesture mapping), the full lib suite (288 passed),
  clippy `-D warnings`, and `check-repo` clean.

- 2026-12-16: browser executor landed. `orchestrator/browser_executor.rs` keeps one
  persistent `chrome-devtools-mcp` stdio session (the seeded store server; the probe
  path's command parsing and sanitised environment are reused) and plays
  `ScreenAction`s on a real Chrome: `Open` navigates, coordinate actions run through
  `evaluate_script` with `elementFromPoint`, `Type` uses `type_text`, `Press` uses
  `press_key`, `Wait` and `Say` never reach the browser. The page tools require a
  numeric `pageId`; the client resolves the selected page from `list_pages` at
  connect and injects it into every call. `BrowserFrameSource` feeds the loop from
  `take_snapshot` text hashes, so a screen that stops changing still stops the task.
  Proven live against the real server on this machine (navigate and scroll on a real
  page, env-gated test `KEPLER_BROWSER_EXECUTOR_LIVE=1`), plus 6 unit tests, the full
  lib suite (294 passed), clippy `-D warnings`, and `check-repo` clean. No new
  dependency: the MCP server is the one already seeded in the store catalog.

- 2026-12-16: CLI picker landed (owner asked why only Claude was offered). Root
  cause: `chat_options` served only the three hardcoded Claude families plus the
  env-configured endpoint, and the turn backend knew only Claude CLI and that
  endpoint; every other CLI lived only in worker dispatch and Herdr terminal
  sessions. Now: the Herdr catalog carries per-CLI efforts (Claude and Codex), the
  options answer adds `clis` (all 24 catalog CLIs with install state, models, and
  efforts), two new chat backends spawn `codex exec --json` (ephemeral, read-only
  sandbox, effort via `model_reasoning_effort`) and `opencode run --format json`
  (archived, effort as `#variant`), both proven live with a one-word prompt before
  writing, and `Backend::choose` accepts `codex:<model>`, `opencode:<provider/model>`,
  or the bare CLI name for its own default. The desktop ModelMenu is now a cascade:
  CLI first (chat-capable ones selectable, the rest shown disabled with the reason),
  then its models, then the effort row when that CLI takes one; the single-agent
  CliMenu gained the same effort step. `brain/stream` encodes a bare model plus
  `cliId` into the same spelling, so saved choices survive reloads. Proven by 301
  lib tests, clippy `-D warnings`, contract check, desktop typecheck, 6 helper
  tests, and a full electron-vite build.

- 2026-12-16: voice session rules landed (Jarvis pattern, clean-room). Dictation
  existed, but the recognizer appended every accumulated final on every event and
  stopped at the first silence. `shared/voiceSession.ts` is now the pure state
  machine behind the composer mic: toggle on listens, each finished phrase submits
  once with its own request id (redeliveries inside two seconds are dropped), the
  follow-up window stays open eight seconds after a phrase or a reply and then
  closes, and talking over a reply interrupts the stream once and listens instead
  of submitting twice. The composer feeds it interim and final results from the
  existing Web Speech path, restarts the recognizer inside the window, and stops
  the current stream on barge-in. Still open: a wake-word engine (needs a new
  dependency decision; the machine already matches a configurable wake phrase in
  partials), spoken replies, and lifting the stream session out of
  MissionControlView so voice can start the turn itself. Proven by 8 machine tests,
  desktop typecheck on both configs, and a full electron-vite build.

- 2026-12-16: hey Kepler locally, and the release on hosted runners. The wake word
  is the principal name: the machine now wakes from standby on "hey kepler" (and
  "ehi kepler"), the composer starts its recognizer in standby on mount so the wake
  phrase works locally without a tap first, and one tap on the mic still silences
  everything, standby included, until the next tap. The release workflow moved from
  the self-hosted soliso runner to `ubuntu-latest` (the repository now lives on the
  StudioCentOS organization, whose hosted runners are not behind the personal
  account's billing lock), with `APPIMAGE_EXTRACT_AND_RUN=1` so AppImage creation
  and verification do not need FUSE. Proven by 9 voice machine tests, desktop
  typecheck, and a full electron-vite build. The live microphone itself is not
  exercised here; the standby path is unit-proven at the machine level only.

- 2026-12-16: version 0.2.0. Every manifest moves together (`scripts/version.mjs
  --set`), and the tag `v0.2.0` on this merge is the first release built end to end
  on the hosted runners since the move to StudioCentOS: the draft with the Linux
  AppImage and deb is the proof. The previous tags (v0.1.0 to v0.1.2) were built on
  the self-hosted soliso runner.

- 2026-12-16: voice rides local voxtype, not the browser speech engine. A full test
  on this machine proved Chromium's speech recognition returns no transcript here
  (synthetic speech in, empty finals out, audio chain verified by RMS), so the
  composer now records 4-second segments, drops silent ones by RMS, encodes WAV
  16 kHz mono, and sends each segment to the main process, which transcribes it
  with the locally installed `voxtype` binary (whisper, GPU, about a second per
  segment, nothing leaves the machine). The wake phrase works on segment text, the
  web speech path stays only as fallback when the desktop bridge is absent. Proven
  by voxtype transcribing the test phrase exactly in 1.3 s, 15 unit tests across
  the machine, audio helpers, and output parsing, desktop typecheck, and a full
  electron-vite build. The live microphone pass through the launched app follows
  in the same session.

- 2026-12-16: simplicity pass from the owner's usability complaints. The composer
  bar now shows the voice state as a live status next to the mic ("Hey Kepler" in
  standby, "Listening", "Speaking"), announced politely to assistive tech. The top
  bar gains a theme button that cycles the workspace themes (thirteen, in catalog
  order) without opening Settings. The new-conversation hero gains a recent
  projects row (most recently updated first, active one marked) between the
  greeting and the composer, reusing the existing selection handler. Proven by
  desktop typecheck, 21 unit tests across the voice and picker helpers, a full
  electron-vite build, and `check-repo` clean; the live pass follows in the same
  session.

- 2026-12-16: official theme pair and the new planet logo. The catalog shrinks
  from thirteen to nine: Catppuccin Mocha and Latte are the official pair (the
  light system preference now resolves to Latte instead of a removed theme), plus
  Tokyo Night, Nord, Gruvbox, Rose Pine, Dracula Pro, One Dark Pro and Everforest
  readapted from Omarchy's own palette files. Kepler Night, VDO Studio, the two
  Antigravity themes and Claude Parchment leave the catalog and the stylesheet,
  and the Theme Studio loses its empty Kepler/Editorial tabs. The app icon is now
  the owner's planet artwork (orbit lattice with the central star) at 512px; the
  small in-app mark already carried the same orbit-and-star motif in the same
  gradient. Proven by the theme registry and contrast suites (AAA body text on
  every kept theme, Everforest included), desktop typecheck, and `check-repo`
  clean.

## Decisions

- One state file instead of four: RUST-ONLY-PLAN already owns the backlog and `docs/decisions/`
  owns decisions, so extra copies would drift. Recorded here per the skill's conflict rule.
- No PostgreSQL gate claimed locally: database behavior stays "not verified here" until run.
