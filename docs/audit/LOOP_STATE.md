# Ablative engineering program: loop state

One state file for the program. The backlog of record for the Rust-only move stays in
[RUST-ONLY-PLAN.md](RUST-ONLY-PLAN.md) and architecture decisions stay in
[../decisions/README.md](../decisions/README.md), so this file links instead of duplicating them.

## Current state

- Date: 2026-12-15. Base: `main` at `899039166e550b1867bb9187e122370325236bd9`, clean tree.
- Program branch: `lavoro/ablativo`, worktree outside the main checkout, target directory under
  `~/.cache/kepler-ablativo/`.
- Phase: forensic baseline done. Next action: finish the L2 consumer trace (Node routes and client
  methods with no screen caller), then remove them in one slice with tests.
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
| F1 | Existence oracle: a foreign organization's project returns 403 "belongs to another organization" while a missing one returns a validation error, contradicting `ARCHITECTURE.md` ("both reported as unavailable") | `api/guards.rs:60-65`, `135-145` | P2 |
| F2 | `spawn_agent_session` passes body `run_id`/`task_id` to the store unchecked (project and agent are ensured, run/task pairing is not), and spawns the process before the session row exists | `agents/api.rs` spawn handler, `create_session` call | P1, decide intended boundary |
| F3 | Chat send ensures `project_id` and `run_id` separately, never that the run belongs to the project (reported, spot-check pending) | `orchestrator/chat/api.rs` | P3 |
| F4 | Org-brain list/search accept an unensured query `project_id`; a foreign id silently widens to org-wide entries (reported, spot-check pending) | `brain/api.rs`, `brain/store.rs` | P3 |
| F5 | Idempotency keys are a global namespace: another organization's key yields "already in use", an existence oracle and collision denial | `workflow/store.rs` `get_by_idempotency_key`, migration 0002 unique index | P2 |
| F6 | Six handlers stringify any store error into a validation response, so a database failure can leak driver text to the client; the safe pattern (downcast sqlx to internal) exists in `workflow/api.rs` and `api/auth.rs` | `brain/api.rs:194,296,405,550`, `swarm/api.rs:268,559` vs `error.rs` `internal` | P2 |
| F7 | Viewer exclusion rests on one middleware list; most mutating handlers do not re-check role (reported) | `api/mod.rs` `viewers_read_only` | P3 hardening |

Positive observations: handler guard coverage is complete today (only health and the
register/login/logout/desktop-session endpoints are unguarded, by design), and no
`unwrap`/`expect` on request data exists in non-test control-plane code.

## Audit log

- 2026-12-15: baseline above run green on `8990391`. RUST-ONLY-PLAN header was stale (base
  `f728d72`, branch `lavoro/pulizia`); that branch is fully merged into `main`, so the next items
  are L2 then R1 as the plan says. No open pull requests at baseline time.

## Decisions

- One state file instead of four: RUST-ONLY-PLAN already owns the backlog and `docs/decisions/`
  owns decisions, so extra copies would drift. Recorded here per the skill's conflict rule.
- No PostgreSQL gate claimed locally: database behavior stays "not verified here" until run.
