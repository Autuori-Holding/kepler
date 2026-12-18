# Kepler ablation journal

Append-only. Newest last. Each entry names the iteration, what was asked, and the numbers.

## 2026-12-18: iteration 0, baseline on `e8be252`

Read `LOOP_STATE.md` (previous Rust-only loop, baseline on `8990391`), all 24 decision records,
`RUST-ONLY-PLAN.md` and the three earlier ablation records. `main` moved from `8990391` to
`e8be252`, so the baseline was re-run against `e8be252` before any ablation.

Baseline is green on every check: `check-repo` (1,589 tracked files), `fmt`, `clippy`, `test`
(plain and with a throwaway PostgreSQL 16: 70 guards tests ran), contract check identical, desktop
typecheck, vitest (310 files, 3,126 passed, 1 skipped), web build, budgets (JS 1,510.1/1,516 KiB,
CSS 72.8/76, largest JS 820.7/824). Release binary 35.2 MiB; benchmark control plane 0.07 s ready,
34 MiB after 2 s. The Node row of the benchmark cannot run because `desktop/server.ts` was deleted
in R8.2.

Inventory created in `ABLATION_STATE.md`. Findings that changed the section 6 hypotheses:

- `desktop/bun.lock` is already gone (`e7f9b76`); both root and `desktop/` use pnpm and both CI
  jobs install with it. Not a candidate.
- `desktop/scripts/oss*` and `leakcheck*` are exposed by `desktop/package.json` scripts and
  documented in `docs/releasing.md` as the export pipeline for `desktop/` as the public
  `firecrawl/yoji` repository. Tests cover them. Not dead; `KEEP`.
- `desktop/convex` is far from dead: 144 files, 29,022 lines, mentioned by 80 files under
  `desktop/src`. Decision 0006 item 8 says Convex is not part of Kepler, but RUST-ONLY-PLAN marks
  L3 (Electron shell + Convex) "needs owner": `ASK_OWNER`.
- `web/` second client is L4 "needs owner": `ASK_OWNER`.
- Metadata: PR #236 moved `Cargo.toml`/README/desktop homepage to `StudioCentOS/kepler` but
  `origin` is still `autcir/kepler`. Owner must say which account is canonical: `ASK_OWNER`.
- Panic scan: 71 `.unwrap()`/`.expect(` outside `#[cfg(test)]` blocks in `control-plane/src`; all
  startup-only, static/infallible, or guarded by a preceding check. Nothing reachable-unsafe found;
  `KEEP`.
- `crates/creative-engine` is used by `control-plane/src/creative/mod.rs`; `mcp-server` and
  `swarm-board` are used by desktop/swarm code; `billing`, `teams`, `brain`, `visual_workflows`
  (n8n), `creative`, marketplace are live Rust domain with contract routes. `KEEP`.

Ranking: first open actionable candidate is C04 (duplicate docs in `desktop/`).

Noticed (not fixed in an ablation PR):

- `scripts/bench.mjs` still spawns the deleted `desktop/server.ts` for its interface-server row and
  exits 1 after printing the control-plane row.
- `desktop/.github/workflows/ci.yml` comment names `.github/workflows/kepler.yml`, which does not
  exist in this repository.
- README measurements (18 MiB binary, 0.02 s, 16 MiB) are stale against today's 35.2 MiB, 0.07 s,
  34 MiB.

### Re-baseline on `b5c1356` (same day, `main` advanced during the session)

PR #239 landed (`main` `e8be252` -> `b5c1356`, Cloud sidebar section, decision `0025`, contract and
budgets regenerated, 17 files changed). All gates re-run green on `b5c1356`: `check-repo` 1,593
tracked files, fmt, clippy 87 s, test 16 s plain and 203 s with PostgreSQL 16 (70 guards tests),
contract identical, desktop typecheck, vitest 310 files / 3,126 passed / 1 skipped, build, budgets
(JS 1,510.1/1,516 KiB, CSS 72.8/76, largest JS 820.7/824). Release binary 35.2 MiB; benchmark
control plane 0.07 s ready, 29 MiB after 2 s. Counts unchanged: 192 Rust files, 157,433 lines, 704
test attributes; `control-plane/src` 130 files, 116,222 lines, 431 tests; OpenAPI 335 paths, 408
operations. `scripts/bench.mjs` still fails on its deleted `desktop/server.ts` row (pre-existing).

## 2026-12-18: iteration 1, C04 desktop docs -> KEEP (hypothesis disproved)

Question: do `desktop/CODE_OF_CONDUCT.md`, `desktop/CONTRIBUTING.md`, `desktop/SECURITY.md`,
`desktop/AGENTS.md` duplicate the root docs and can be merged/removed?

Read `desktop/scripts/ossPaths.mjs` and `docs/releasing.md`: `desktop/` is published as the root
of `firecrawl/yoji`. `PUBLISHED` lists `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `SECURITY.md`;
`REQUIRED` and `macOnlyProblems` require `CONTRIBUTING.md` to be present and to state the desktop
release scope (`KEPLER_RELEASE_SCOPE`). The diffs are substantive, not duplication: desktop
copies describe the desktop app (`pnpm dev:electron`, Arch/Omarchy scope), root copies describe
the Rust control plane (`make api`, contract workflow). Both READMEs link their own copies.
Decision: KEEP. No edit, so no gate run.

Noticed: `desktop/AGENTS.md` is tracked but in neither `PUBLISHED` nor `EXCLUDED`; `published`
returns false and `unlisted` returns it. The export skips in this checkout without
`desktop/private/`, so no gate here fails, and the file is the active nested desktop agent
instruction (touched in `e7f9b76`). Left untouched; owner should choose publish or exclude.
Also `desktop/scripts/ossPublic.test.ts`'s tracked-files test is `skipIf(!privateCheckout)`, so it
does not run here.

Blocked: no open actionable candidate remains without an owner decision. C01, C02, C03 and C15
are `ASK_OWNER`; C13 is `DEFER`. Owner questions are in `ABLATION_STATE.md`.

## 2026-12-18: baseline evidence re-established on `b5c1356`; C04 and C16 re-evaluated

- Worked from `main` at `b5c135686336a096e3bbff26f3fe5920ea0e9433` (PR #239). Full gate outputs under
  `~/.cache/kepler-ablation/report2.*.log`. Every gate green except the bench interface-server row
  (`BASELINE_TOOL_BROKEN`): `scripts/bench.mjs:64` throws
  `if (child.exitCode !== null) throw new Error(\`${command} exited with ${child.exitCode}\`)`; row
  "Interface server (Node, development mode)" (line 94) spawns `node_modules/tsx/dist/cli.mjs server.ts`
  in `desktop/`, i.e. the deleted `desktop/server.ts`, so Node exits 1 (`base2.bench.log` keeps the full
  backtrace). Do not fix in this loop; listed under Noticed.
- Gate results (exit / duration / summary): check-repo 0 / 0.45 s / `repository hygiene: 1595 tracked files,
  no problem`; fmt 0 / 1.03 s; clippy 0 / 33.09 s / clean; test plain 0 / 286.96 s / 54 groups ok;
  test PostgreSQL 16 0 / 89.35 s / 54 groups ok, 70 guards tests (initial parallel pass rc=101 with 2
  transient FK violations under load — both pass in isolation); contract-check 0 / 83.96 s / identical;
  desktop typecheck 0 / 1.41 s; vitest 0 / 18.81 s / 310 files, 3126 passed, 1 skipped (initial pass
  rc=1 with 2 timeouts under load — both files pass in isolation); desktop build 0 / 5.98 s; budgets
  0 / 0.34 s / JS 1510.1/1516 KiB, CSS 72.8/76, largest JS 820.7/824.
- Baseline numbers: release binary `stat -c '%s' target/release/kepler-api` -> 36,887,168 bytes =
  35.2 MiB (`scripts/bench.mjs:89` prints `kepler-api binary: 35.2 MiB`); control plane median of 5 runs
  `| Control plane (kepler-api, release) | 0.07 s | 29 MiB |`.
- C04 row: kind KEEP, gates NOT_RUN (no change made). Evidence: `desktop/scripts/ossPaths.mjs:13/14/18`
  PUBLISH the three docs, line 94 REQUIRED, line 101 MAC_ONLY_DOCS, lines 104-111 `macOnlyProblems`;
  `desktop/README.md:7,83`, root `README.md:166,172`. Copy diffs disprove duplication.
- C16 row re-confirmed KEEP: `desktop/package.json:36-41`, `desktop/scripts/ossPaths.mjs:9-26`,
  `docs/releasing.md:5-12`. Gates NOT_RUN.
- `main` was fast-forwarded by another session to `ed32754` (PR #241); observed, not integrated here.
- No candidate started; session active, waiting on four owner questions (one word each):
  1. client stays (`web/` or Command Center, L4),
  2. may the Electron/Convex family be removed (L3),
  3. canonical repository (`StudioCentOS/kepler` vs origin `autcir/kepler`),
  4. `desktop/AGENTS.md` publish or exclude in `desktop/scripts/ossPaths.mjs`.
