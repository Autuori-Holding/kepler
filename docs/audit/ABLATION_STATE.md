# Kepler ablation state

- Date: 2026-12-18. Base: `main` at `b5c1356` (merge of PR #239, decision `0025` Cloud section).
- Baseline was first taken on `e8be252` and re-run on `b5c1356` after `main` moved under this
  session (`git pull` brought PR #239 in: Cloud sidebar section, decision `0025`, regenerated
  contract, updated `bench/budgets.json`). The earlier program state
  [LOOP_STATE.md](LOOP_STATE.md) describes the Rust-only loop and its baseline on `8990391`; this
  ledger does not edit `LOOP_STATE.md`; it links to it.
- State branch: `ablation-state`, worktree outside the main checkout, files committed here in their
  own commits. Candidate work uses one branch and one worktree per candidate (`ablate/<id>-<slug>`).
- Build cache: `CARGO_TARGET_DIR` under `~/.cache/kepler-ablation/target` (seeded from the previous
  session's `~/.cache/kepler-ablativo/target`), `CARGO_BUILD_JOBS=2`.
- Toolchains present: rustc/cargo 1.99.1, node 26.15.1, pnpm 12.26.0, docker with
  `postgres:16-alpine`, gitleaks. No gate class is `NOT_RUN` for a missing toolchain.
- PostgreSQL 16 is available through `scripts/test-db.sh`; the workspace suite was run with
  `KEPLER_TEST_DATABASE_URL` set (70 guards tests ran) as well as without it.

## Baseline on e8be252 (run 2026-12-18, local)

| Check | Exit | Duration | Result |
|---|---:|---:|---|
| `node scripts/check-repo.mjs` | 0 | <1 s | 1,593 tracked files, no problem |
| `cargo fmt --all --check` | 0 | <1 s | pass |
| `cargo clippy --workspace --all-targets -- -D warnings` | 0 | 87 s | pass |
| `cargo test --workspace` | 0 | 16 s | pass (database-backed tests skipped without a database URL) |
| `cargo test --workspace` with `KEPLER_TEST_DATABASE_URL` | 0 | 203 s | pass, includes 70 `tests/guards.rs` tests |
| `make contract-check` | 0 | <1 s | contract identical |
| `cd desktop && pnpm typecheck` | 0 | 1 s | pass |
| `cd desktop && pnpm exec vitest run` | 0 | 12 s | 310 files, 3,126 passed, 1 skipped |
| `cd desktop && pnpm build` | 0 | 6 s | pass |
| `node scripts/check-budgets.mjs` | 0 | <1 s | JS 1,510.1/1,516 KiB, CSS 72.8/76, largest JS 820.7/824 |

### Measurements against the README table

- `kepler-api` release binary: 35.2 MiB (README says 18 MiB, measured 2026-12-14).
- Control plane readiness: 0.07 s, memory after 2 s: 29 MiB (README: 0.02 s, 16 MiB; 34 MiB on the
  `e8be252` baseline — the difference is run-to-run variance, not an ablation).
- Node interface server row: `NOT_RUN` — `desktop/server.ts` was deleted in R8.2, so
  `scripts/bench.mjs` fails on its second row after measuring the control plane (`rc=1`). Noticed,
  not fixed here.
- Web build gzip: see budgets row above.

### Counts at e8be252

- Rust: 192 tracked `.rs` files, 157,433 lines, 704 `#[test]`/`#[tokio::test]` attributes.
  `crates/control-plane` crate: 145 files, 139,650 lines, 530 test attributes (`crates/control-plane/src`
  alone: 130 files, 116,222 lines, 431 test attributes).
- `crates/control-plane/src` modules (lines, largest first): `brain` 33,401; `orchestrator` 8,817;
  `herdr` 7,847; `store_core` 7,429; `visual_workflows` 7,205; `autonomous.rs` 6,049;
  `workspace.rs` 4,435; `agents` 3,969; `swarm` 3,303; `api` 3,011; `github_connector.rs` 2,131;
  `teams` 1,536; `repositories.rs` 1,533; `worktree_jobs.rs` 1,509; `routines.rs` 1,497;
  `project_cards.rs` 1,342; `webhooks.rs` 1,336; `billing.rs` 1,243; `auth.rs` 1,175;
  `automations` 1,151; `push.rs` 1,093; `workflow` 1,093; `integrations.rs` 1,092;
  `governance.rs` 1,056; the rest below 1,000.
- Rust crate dependencies: workspace 17; `control-plane` 16; `runner` 9; `knowledge-engine` 6;
  `cli` 4; `swarm-engine` 4; `agent-runtime` 3; `mcp-server` 2; `agent-adapters` 1;
  `terminal-engine` 1; `agent-discovery`, `creative-engine`, `research-engine`, `skills-engine`,
  `swarm-board` 0 direct dependencies (all path/workspace crates).
- `package.json` dependencies: root 0 (+0 dev); `desktop` 34 (+21 dev); `web` 2 (+5 dev);
  `landing` 1 (+1 dev).
- OpenAPI: 335 paths, 408 operations.
- Desktop Convex tree: 144 files, 29,022 lines; 80 files under `desktop/src` mention `convex`.

## Inventory: ledger

Fields: `id`, `candidate`, `kind`, `size`, `adr`, `evidence`, `predicted_breakage`,
`observed_breakage`, `gates`, `delta`, `status`, `pr`. Three questions for every candidate:
(Q1) does it own domain state? (Q2) does the product still have a working vertical if removed?
(Q3) can it be rebuilt against the Rust contract without losing user-visible behavior?

| id | candidate | kind | size | adr | evidence | predicted | observed | gates | delta | status | pr |
|---|---|---|---|---|---|---|---|---|---|---|---|
| C01 | `desktop/convex/` and its importers | REMOVE | 144 files, 29,022 lines; 80 files in `desktop/src` mention it | 0006 item 8 (Convex is not part of Kepler), 0007 step 4, 0022, RUST-ONLY-PLAN L3 | E0: importers counted; no run | Removing breaks the desktop data layer until the Rust contract replaces every call. Q1: yes (desktop state). Q2: unknown until the desktop talks only to Rust. Q3: yes in principle, it is what 0006/0022 ask, but it is the L3 family | not removed: RUST-ONLY-PLAN marks L3 "needs owner" | NOT_RUN | - | ASK_OWNER | none |
| C02 | Electron shell, tray and quick window (`desktop/src/main`, `preload`, packaging) | REMOVE | main+preload+shared tree; exact slice with C01 | 0022, RUST-ONLY-PLAN L3 | E0: read tree and decisions | Removing leaves the interface reachable only through the Rust-served web build until U1/U2; Q1: no domain state; Q2: the interface stops being a desktop app; Q3: yes (U1 spike service) | not removed: L3 needs owner | NOT_RUN | - | ASK_OWNER | none |
| C03 | `web/` second web client | REMOVE (choose one client) | 58 files, 5,208 lines | 0007 step 4 (one client), 0022, RUST-ONLY-PLAN L4 | E0: tree and decisions | Keeping `web/` or the Command Center; removing the other loses no domain state (both call `/api/v1`). Q1: no. Q2: the vertical survives through the other client. Q3: n/a | not removed: L4 needs owner | NOT_RUN | - | ASK_OWNER | none |
| C04 | `desktop/` docs `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `SECURITY.md`, `AGENTS.md` | KEEP | 4 files; desktop copies 123 lines vs root copies 330 lines | none | E1 | Publish gates require them: `desktop/scripts/ossPaths.mjs` PUBLISHED lists `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `SECURITY.md`; `CONTRIBUTING.md` is in REQUIRED and must state the desktop release scope (`macOnlyProblems`). `desktop/README.md` links them, root `README.md` links the root copies; `desktop/src/main/acknowledgements.test.ts` and export tests cover the tree | Diffs disprove duplication: desktop copies describe the desktop app (`pnpm dev:electron`, Arch/Omarchy release scope), root copies describe the Rust control plane (`make api`, contract workflow); keeping both breaks no gate, removing breaks export docs and links | not removed: kept, disproved duplication | COMPILE_OK / export-gate logic | - | KEEP | none |
| C05 | `crates/creative-engine` | KEEP | 1 file, 139 lines; 1 dependency (`control-plane`) | 0006 (Creative Studio) | E1: used by `crates/control-plane/src/creative/mod.rs` (`create_design_brief`, `record_visual_qa`, `VisualQaReport`); `/api/v1/creative/briefs` routes registered | Would break control-plane compile and creative routes | none | COMPILE_OK (baseline) | - | KEEP | none |
| C06 | `crates/mcp-server` (`kepler-mcp`) | KEEP | 6 files, 1,657 lines | 0009 (swarm MCP), ARCHITECTURE binary list | E1: workspace member, binary `kepler-mcp`, `mcp_stdio` test; desktop uses MCP references (`workspaceBrowser`, `workspaceTools`, marketplace views) | Would break the documented MCP binary and its test | none | COMPILE_OK (baseline) | - | KEEP | none |
| C07 | `crates/swarm-board` | KEEP | 10 files, 2,728 lines | 0009 accepted (owns the board) | E1: `swarm-engine` depends on it; desktop `SwarmBoardView`, `apiClient`, `shared/swarmBoard` import the shape | Would break swarm engine and the board view | none | COMPILE_OK (baseline) | - | KEEP | none |
| C08 | `crates/control-plane/src/billing.rs` | KEEP | 1,243 lines, 3 `/api/v1/billing*` routes | 0025 (Cloud section follows; billing is nearer to the first commercial path), revenue path | E1: compiled; routes in contract | Nearest to the first commercial path; revenue comes first, not removed | none | COMPILE_OK (baseline) | - | KEEP | none |
| C09 | `visual_workflows` n8n integration | KEEP | part of `visual_workflows` (7,205 lines); `/api/v1/workflows/n8n/*` routes | 0022, R7 done | E1: compiled; routes in contract | Owns workflow state; removing loses workflow definitions/runs endpoints | none | COMPILE_OK (baseline) | - | KEEP | none |
| C10 | `teams` module | KEEP | 1,536 lines; `/api/v1/team/members` routes | 0015 accepted | E1: compiled; routes in contract; desktop Teams/Agents views use them | Owns project team roster/versions | none | COMPILE_OK (baseline) | - | KEEP | none |
| C11 | `creative` module and marketplace (`store_core/marketplace.rs`) | KEEP | creative 281 lines; marketplace inside `store_core` (7,429) | 0006 | E1: compiled; `/api/v1/creative/*` routes in contract; marketplace search/install in store core | Owns briefs, QA reports and skill installs | none | COMPILE_OK (baseline) | - | KEEP | none |
| C12 | `brain` family including `brain/phase9.rs` | KEEP | 33,401 lines | 0023, 0024 accepted; 0013 | E1: compiled; canonical scoped entries; plans routes in contract | Owns the Brain (memory, decisions, lessons, plans); removing breaks the protected vertical's memory step | none | COMPILE_OK (baseline) | - | KEEP | none |
| C13 | Large files: `autonomous.rs` 6,049; `herdr/sessions.rs` 4,866; `workspace.rs` 4,435; `brain/governor.rs` 4,325; `visual_workflows/mod.rs` 4,017 | SHRINK | 23,692 lines across 5 files | 0022 | E0: line counts | Splitting by responsibility preserves behavior and tests; no line reduction | not started: no measured size or build gain, and candidate work should remove weight before reshuffling it | NOT_RUN | - | DEFER | none |
| C14 | Panics on request paths (`crates/control-plane/src`) | REMOVE (rejected) | 71 `.unwrap()`/`.expect(` outside `#[cfg(test)]` blocks | none | E1/E0 audit: matches are startup-only (`bin/kepler-api.rs`, `export-openapi`), static/infallible (regex, poisoned locks, "checked above") or key derivation; none found reachable-unsafe on request data (agrees with LOOP_STATE positive observation) | None found to remove | audited, no unsafe panic found | AUDIT_DONE | - | KEEP | none |
| C15 | Metadata drift: origin remote `autcir/kepler` vs `StudioCentOS/kepler` in `Cargo.toml`, `README.md`, `desktop/package.json` | REMOVE (fix) | 1 remote, metadata fields/links | 0004 | E0: `git remote -v` vs metadata | Editing either side rewrites repository identity links; owner must say which account is canonical (PR #236 moved metadata to StudioCentOS, origin stayed autcir) | not changed | NOT_RUN | - | ASK_OWNER | none |
| C16 | `desktop/scripts/oss*`, `leakcheck*` export tooling | KEEP | 22 files (scripts + tests) | none | E0: invoked by `desktop/package.json` scripts (`oss:export`, `oss:first-import`, `oss:history`, `oss:import`, `oss:sync`, `leakcheck`); `docs/releasing.md` documents the export pipeline; tests cover them | Removing breaks the documented export pipeline and its tests; the hypothesis "nothing calls them" is disproven | not removed | NOT_RUN | - | KEEP | none |

Verified not candidates (recorded so the next session does not retry blindly):

- Second package manager: `desktop/bun.lock` no longer exists (dropped in `e7f9b76`); root and
  `desktop/` both use pnpm and both CI jobs run `pnpm install --frozen-lockfile` (`ci.yml` root job
  and desktop job). The two workspace files are both live (`pnpm-workspace.yaml` at root packages
  `web`; `desktop/pnpm-workspace.yaml` holds desktop build policies and overrides).
- `desktop/src/server` and `desktop/server.ts` / `daemon.ts` are already deleted (R8.2/R8.4);
  `desktop/convex` is the remaining Node-family code.

Noticed anomaly (not ablation, left untouched): `desktop/AGENTS.md` is tracked but appears in
neither `PUBLISHED` nor `EXCLUDED` in `desktop/scripts/ossPaths.mjs`; `published('AGENTS.md')` is
false and `unlisted(['AGENTS.md'])` is `['AGENTS.md']`. The export scripts skip in this checkout
without `desktop/private/`, so no gate here fails. The file is the active nested desktop agent
instruction (touched in `e7f9b76`); decide publish-or-exclude with the owner.

## Ranking (cost / value to the protected vertical)

- No open actionable candidate without an owner decision.
- Closed `KEEP`: C04 (desktop docs are the public export's docs, not duplicates), C05–C12, C14
  (panic audit found nothing reachable-unsafe), C16 (export tooling is live).
- Owner-gated and skipped: C01, C02, C03, C15.
- DEFER: C13 large-file splits (no measured reduction, pure reshuffle).

## Owner questions (one word each)

1. `web/` or Command Center: which client stays? (L4)
2. May the Electron/Convex family be removed (L3: Electron shell, tray, quick window, Convex)?
3. Is `StudioCentOS/kepler` the canonical repository (metadata) even though `origin` is
   `autcir/kepler`?
