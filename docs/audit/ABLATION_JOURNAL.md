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
