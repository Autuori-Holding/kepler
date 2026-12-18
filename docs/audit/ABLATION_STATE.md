# Kepler ablation state

- Date: 2026-12-18. Worked from: `main` at `b5c135686336a096e3bbff26f3fe5920ea0e9433` (merge of PR #239,
  decision `0025` Cloud section). Gates below ran on that revision in `~/.cache/wt/kepler-ablation-state`
  (state branch head `9b9de8e2f56646e9af891b78f6e4988b582c9888` at gate run; the correction commits
  on top add documentation only). While this session ran, `main` was fast-forwarded by another session
  to `ed32754` (PR #241, cloud store: migrations/0074_cloud_resources.sql, CloudView, decision `0026`);
  that commit is observed, not integrated here.
- Owner pull request 240 (canonical repository, branch `lavoro/togli-legacy`, head `f81bac853b902b8c5d8c80e6c685e264ef2a77e8`, base `b5c1356`, 2 commits, no review, open) deletes `desktop/convex` and its consumers, rewrites Electron main/preload around the Command Center bridge, deletes `web/`, the export pipeline (`oss*`, `leakcheck*`, `releaseAuto`, `releaseVersion`), duplicate desktop policy/readme docs and `desktop/.github`. C01, C02, C03, C04, C16 are set `DEFER`: superseded by owner pull request 240, re-evaluate after its merge. The C04 and C16 KEEP findings stay in the journal as evidence for the review, not as decisions.
- BASELINE_TOOL_BROKEN: `scripts/bench.mjs:64` — `if (child.exitCode !== null) throw new Error(\`${command} exited with ${child.exitCode}\`);` — bench's "Interface server (Node, development mode)" row spawns `desktop/server.ts`, deleted in R8.2, so `bench.mjs` exits 1 after printing the control-plane row. `NOT_RUN`: bench interface-server row only. Do not fix in this loop; listed under Noticed.
- NOT_RUN gate classes: bench.mjs interface-server row (tool broken). Every other gate class ran on `b5c1356`: check-repo, fmt, clippy, cargo test plain, cargo test with PostgreSQL 16 (`scripts/test-db.sh`, `KEPLER_TEST_DATABASE_URL` set — 70 `tests/guards.rs` tests ran), contract-check identical, desktop typecheck, vitest, desktop build, check-budgets.
- State branch: `ablation-state`, worktree outside the main checkout, files committed here in their own commits. Candidate work uses one branch and one worktree per candidate (`ablate/<id>-<slug>`).
- Build cache: `CARGO_TARGET_DIR=$HOME/.cache/kepler-ablation/target` (seeded from the previous session's `~/.cache/kepler-ablativo/target`), `CARGO_BUILD_JOBS=2`.
- Toolchains present: rustc/cargo 1.99.1, node 26.15.1, pnpm 12.26.0, docker with `postgres:16-alpine`, gitleaks.

## Baseline on `b5c135686336a096e3bbff26f3fe5920ea0e9433` (run 2026-12-18, local)

Full outputs saved under `~/.cache/kepler-ablation/report2.*.log`. A first run on `e8be252` was
repeated on `b5c1356` after `main` moved (PR #239).

| Gate | Command | Exit | Duration | Last 5 lines of output |
|---|---|---:|---:|---|
| check-repo | `node scripts/check-repo.mjs` | 0 | 0.45 s | `repository hygiene: 1595 tracked files, no problem` |
| fmt | `cargo fmt --all --check` | 0 | 1.03 s | `(no output; empty log)` |
| clippy | `cargo clippy --workspace --all-targets -- -D warnings` | 0 | 33.09 s | `Checking kepler-mcp v0.2.0 ...<br>Checking kepler-control-plane v0.2.0 ...<br>Finished dev profile [unoptimized + debuginfo] target(s) in 33.04s` |
| test plain | `cargo test --workspace` | 0 | 286.96 s | `running 0 tests<br><br>test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s` (54 test-result groups in the log, all `ok`; database-backed tests skipped without a database URL) |
| test PostgreSQL 16 | `cargo test --workspace` with `KEPLER_TEST_DATABASE_URL` from `scripts/test-db.sh start ablation-report2` | 0 | 89.35 s | `test result: ok. 70 passed ... finished in 17.88s ...<br><br>test result: ok. 0 passed ... finished in 0.00s` (54 groups, all `ok`; `tests/guards.rs` = 70 tests; initial parallel pass exited 101 with 2 transient FK-violation failures under load — both pass in isolation, 0.93 s / 0.17 s) |
| contract | `make contract-check` | 0 | 83.96 s | `(no output; empty log; contract identical)` |
| desktop typecheck | `cd desktop && pnpm typecheck` | 0 | 1.41 s | `Done in 275ms using pnpm v12.26.0<br>$ tsc --noEmit -p tsconfig.node.json && tsc --noEmit -p tsconfig.web.json` |
| desktop vitest | `cd desktop && pnpm exec vitest run` | 0 | 18.81 s | `Test Files 310 passed (310)<br>Tests 3126 passed | 1 skipped (3127)<br>  Transform  transforming modules took 94.60s · 28% ...<br>             persist transforms across runs with fsModuleCache: true<br>             learn more: https://vitest.dev/guide/improving-performance#caching-between-reruns` (initial full pass exited 1 with 2 timeouts under load — both files pass in isolation) |
| desktop build | `cd desktop && pnpm build` | 0 | 5.98 s | `(!) Some chunks are larger than 500 kB ...<br>- Use build.rollupOptions.output.manualChunks ...<br>- Adjust chunk size limit ... build.chunkSizeWarningLimit.<br>✓ built in 5.66s` |
| desktop budgets | `node scripts/check-budgets.mjs` | 0 | 0.34 s | `ok   all_js_kib         1510.1 KiB  budget 1516<br>ok   all_css_kib          72.8 KiB  budget 76<br>ok   largest_js_kib      820.7 KiB  budget 824` |

### Measurements against the README table

- `kepler-api` release binary: 35.2 MiB (README says 18 MiB, measured 2026-12-14). Command:
  `cargo build --release -p kepler-control-plane --bin kepler-api` (exit 0, release build finished in
  0.15 s, `~/.cache/kepler-ablation/base2.release.log`) then
  `stat -c '%s' target/release/kepler-api` -> 36,887,168 bytes = 35.2 MiB; `scripts/bench.mjs:89`
  prints `kepler-api binary: 35.2 MiB` from `statSync(api).size / 2 ** 20`.
- Control plane readiness: 0.07 s, memory after 2 s: 29 MiB (README: 0.02 s, 16 MiB; 34 MiB on the
  `e8be252` baseline — run-to-run variance, not an ablation). Command:
  `eval "$(scripts/test-db.sh start ablation-bench2)" && export KEPLER_API_BIN=$HOME/.cache/kepler-ablation/target/release/kepler-api DATABASE_URL=$KEPLER_TEST_DATABASE_URL && node scripts/bench.mjs`
  (median of 5 runs: `| Control plane (kepler-api, release) | 0.07 s | 29 MiB |`).
- Node interface server row: `NOT_RUN` — `BASELINE_TOOL_BROKEN` above (`scripts/bench.mjs:64`,
  `if (child.exitCode !== null) throw new Error(\`${command} exited with ${child.exitCode}\`);`);
  command `node scripts/bench.mjs`; its "Interface server (Node, development mode)" row (line 94)
  spawns `node_modules/tsx/dist/cli.mjs server.ts` in `desktop/`, i.e. the deleted `desktop/server.ts`,
  so Node exits 1 (`base2.bench.log` shows the full backtrace). Do not fix in this loop; listed under
  Noticed.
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
| C01 | `desktop/convex/` and its importers | REMOVE | 144 files, 29,022 lines; 80 files in `desktop/src` mention it | 0006 item 8 (Convex is not part of Kepler), 0007 step 4, 0022, RUST-ONLY-PLAN L3 | E0: importers counted; no run | Removing breaks the desktop data layer until the Rust contract replaces every call. Q1: yes (desktop state). Q2: unknown until the desktop talks only to Rust. Q3: yes in principle, it is what 0006/0022 ask, but it is the L3 family | not removed: RUST-ONLY-PLAN marks L3 "needs owner" | NOT_RUN | - | DEFER | superseded by owner pull request 240, re-evaluate after its merge |
| C02 | Electron shell, tray and quick window (`desktop/src/main`, `preload`, packaging) | REMOVE | main+preload+shared tree; exact slice with C01 | 0022, RUST-ONLY-PLAN L3 | E0: read tree and decisions | Removing leaves the interface reachable only through the Rust-served web build until U1/U2; Q1: no domain state; Q2: the interface stops being a desktop app; Q3: yes (U1 spike service) | not removed: L3 needs owner | NOT_RUN | - | DEFER | superseded by owner pull request 240, re-evaluate after its merge |
| C03 | `web/` second web client | REMOVE (choose one client) | 58 files, 5,208 lines | 0007 step 4 (one client), 0022, RUST-ONLY-PLAN L4 | E0: tree and decisions | Keeping `web/` or the Command Center; removing the other loses no domain state (both call `/api/v1`). Q1: no. Q2: the vertical survives through the other client. Q3: n/a | not removed: L4 needs owner | NOT_RUN | - | DEFER | superseded by owner pull request 240, re-evaluate after its merge |
| C04 | `desktop/` docs `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `SECURITY.md` (and orphan `AGENTS.md`) | KEEP | 4 files; desktop copies 123 lines vs root copies 330 lines | none | E1: `desktop/scripts/ossPaths.mjs:9-26` PUBLISHED lists `CODE_OF_CONDUCT.md` (line 13), `CONTRIBUTING.md` (line 14), `SECURITY.md` (line 18); `desktop/scripts/ossPaths.mjs:94` REQUIRED lists CI/CODEOWNERS/Dependabot and the export fails without them; line 101 MAC_ONLY_DOCS includes `CONTRIBUTING.md`, lines 104-111 `macOnlyProblems` fail the export when `CONTRIBUTING.md` misses the desktop release scope; `desktop/README.md:7,83` and root `README.md:166,172` link their own copies | Diffs disprove duplication: desktop copies describe the desktop app (`pnpm dev:electron`, Arch/Omarchy scope, line 100), root copies describe the Rust control plane (`make api`, contract workflow); keeping both breaks no gate, removing breaks export docs and links | not removed: kept, duplication disproved | NOT_RUN (no change made) | - | DEFER | superseded by owner pull request 240, re-evaluate after its merge |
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
| C16 | `desktop/scripts/oss*`, `leakcheck*` export tooling | KEEP | 22 files (scripts + tests) | none | E1: re-evaluated against C04 evidence — `desktop/package.json:36-41` exposes `leakcheck` and `oss:export|first-import|history|import|sync`; `desktop/scripts/ossPaths.mjs:9-26` is the export path list that publishes `desktop/` as `firecrawl/yoji`; `docs/releasing.md:5-12` documents the two pipelines and says `desktop/.github/*` CI is not dead (guarded by `desktop/scripts/release.test.ts`, `desktop/src/main/acknowledgements.test.ts`) | Removing breaks the documented export pipeline and its tests; the hypothesis "nothing calls them" is disproven | not removed | NOT_RUN | - | DEFER | superseded by owner pull request 240, re-evaluate after its merge |

Verified not candidates (recorded so the next session does not retry blindly):

- Second package manager: `desktop/bun.lock` no longer exists (dropped in `e7f9b76`); root and
  `desktop/` both use pnpm and both CI jobs run `pnpm install --frozen-lockfile` (`ci.yml` root job
  and desktop job). The two workspace files are both live (`pnpm-workspace.yaml` at root packages
  `web`; `desktop/pnpm-workspace.yaml` holds desktop build policies and overrides).
- `desktop/src/server` and `desktop/server.ts` / `daemon.ts` are already deleted (R8.2/R8.4);
  `desktop/convex` is the remaining Node-family code.

Noticed (not ablation, left untouched; not fixed in this loop):

- `scripts/bench.mjs` is broken on its second row: line 64 throws
  `new Error(\`${command} exited with ${child.exitCode}\`)` because line 94 spawns the deleted
  `desktop/server.ts`; `node scripts/bench.mjs` exits 1 after printing the control-plane row.
  Recorded as `BASELINE_TOOL_BROKEN` in the header.
- README measurements are stale: 18 MiB binary, 0.02 s ready, 16 MiB vs 35.2 MiB, 0.07 s, 29 MiB.
- `desktop/.github/workflows/ci.yml` comment names `.github/workflows/kepler.yml`, which does not
  exist in this repository.
- `desktop/AGENTS.md` is tracked but appears in neither `PUBLISHED` nor `EXCLUDED` in
  `desktop/scripts/ossPaths.mjs`; `published('AGENTS.md')` is false and `unlisted(['AGENTS.md'])` is
  `['AGENTS.md']`. The export scripts skip in this checkout without `desktop/private/`, so no gate
  here fails. The file is the active nested desktop agent instruction (touched in `e7f9b76`); decide
  publish-or-exclude with the owner (owner question 4).
- Flaky PostgreSQL tests (first parallel DB run rc=101 with two FK violations; both pass in isolation;
  do not retry-until-green, do not fix in this loop):
  - `orchestrator::chat::store::tests::a_thread_is_persisted_in_order` — `eval "$(scripts/test-db.sh start <name>)" && export KEPLER_TEST_DATABASE_URL && cargo test -p kepler-control-plane --lib orchestrator::chat::store::tests::a_thread_is_persisted_in_order; scripts/test-db.sh stop <name>` → rc=0, 0.93 s.
  - `teams::store::tests::concurrent_backfill_seeds_only_one_roster_version` — `eval "$(scripts/test-db.sh start <name>)" && export KEPLER_TEST_DATABASE_URL && cargo test -p kepler-control-plane --lib teams::store::tests::concurrent_backfill; scripts/test-db.sh stop <name>` → rc=0, 0.17 s.

## Ranking (cost / value to the protected vertical)

- No open actionable candidate without an owner decision.
- Closed `KEEP`: C05–C12, C14 (panic audit found nothing reachable-unsafe). C04 and C16 keep their
  KEEP findings in the journal as evidence for the review, not as decisions.
- DEFER: C01, C02, C03, C04, C16 — superseded by owner pull request 240, re-evaluate after its merge.
- DEFER: C13 large-file splits (no measured reduction, pure reshuffle).
- Owner-gated and skipped: C15.

## Owner questions (one word each)

1. `web/` or Command Center: which client stays? (L4)
2. May the Electron/Convex family be removed (L3: Electron shell, tray, quick window, Convex)?
3. Is `StudioCentOS/kepler` the canonical repository (metadata) even though `origin` is
   `autcir/kepler`?
4. Should `desktop/AGENTS.md` be published (`PUBLISHED`) or excluded (`EXCLUDED`) in
   `desktop/scripts/ossPaths.mjs`? (answer: publish or exclude)
