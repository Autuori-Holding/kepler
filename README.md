# Kepler

**Autonomous Engineering Environment** — Rust-first control plane, universal multi-CLI agent runtime, AST knowledge graph, skills registry, and reproducible experiment lab.

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

## Architecture

Kepler is one repository with three layers that ship together:

| Layer | Path / Crate | Responsibility |
|---|---|---|
| **Desktop UI** | `desktop/` (Electron + React 19) | Command Center, Agents Hub, Central Brain, Workspace Editor, Terminal |
| **Web client** | `web/` (Vite + React 19) | The browser workspace on the same `/api/v1` contract |
| **Control Plane** | `crates/control-plane` (Axum 0.8 + SQLx) | Auth/RBAC, Tenancy, PostgreSQL 16, OpenAPI (`/api/v1`), SSE `Last-Event-ID`, Automations |
| **Terminal Engine** | `crates/terminal-engine` | PTY (`portable-pty`) & pipe sessions, 1 MiB ring buffer, resize, signal/kill |
| **Agent Discovery** | `crates/agent-discovery` | `PATH` scanning, `--version` probing, 3-state capability matrix (`supported`/`unsupported`/`unknown`), catalog of the 24 CLI kinds Herdr 0.9.5 can start |
| **Herdr Runner** | `crates/runner` | Drives the real Herdr multiplexer over its socket: worktrees, panes, per-CLI model flags, evidence |
| **Agent Adapters & Runtime** | `crates/agent-adapters`, `crates/agent-runtime` | Native, protocol, and `generic_cli` adapters; env secret sanitization; kill switch |
| **Swarm Engine** | `crates/swarm-engine` | Parallel multi-agent swarm on top of `agent-runtime`: DAG plans, git worktrees, verifier |
| **Knowledge Engine (K12/K20)** | `crates/knowledge-engine` | Rust/TS/JS/Python/SQL Tree-sitter AST, `petgraph` dependency/impact/cycle analysis, `extracted` vs `inferred` edges |
| **Skills Engine (K13)** | `crates/skills-engine` | `SKILL.md` parser, SHA-256 provenance, review gates, script sandbox, contextual multi-CLI adaptation |
| **Research & Creative (K15–K18)** | `crates/research-engine`, `crates/creative-engine` | Baseline/candidate experiments, keep/discard gates, deep research evidence ledger, creative briefs |
| **CLI** | `apps/cli` (`kepler`) | `kepler agents discover` and `kepler agents run` |

`desktop/` and `web/` are separate pnpm workspaces with their own lockfiles, so the two Node
projects do not share a dependency resolution.

## Quick Start

### Prerequisites

- Rust `1.83+` (`cargo`, `rustfmt`, `clippy`)
- Node.js `22+` and `pnpm`
- Docker (for PostgreSQL 16)

### 1. Start PostgreSQL & Control Plane

```bash
make db
DATABASE_URL="postgres://kepler:kepler@127.0.0.1:5433/kepler" make api
```

### 2. Discover & Run Local Coding CLIs

```bash
cargo run -q -p kepler-cli -- agents discover
cargo run -q -p kepler-cli -- agents run --runtime generic_cli --command sh --arg -c --prompt "echo hello"
```

### 3. Run the Web Workspace

```bash
pnpm install
make web
```

### 4. Electron Desktop App (`desktop/`)

```bash
cd desktop && pnpm install && pnpm dev:electron
cd desktop && pnpm build:linux      # AppImage, deb, rpm under desktop/dist
```

`kepler-api` supports sidecar mode on loopback (`KEPLER_PORT=0`) with per-launch `KEPLER_DESKTOP_CREDENTIAL` protection (`POST /api/v1/desktop/session`), printing `KEPLER_LISTENING_PORT=<port>` to stdout.

The Orchestrator chat (`POST /api/v1/agents/{agent_id}/messages`) speaks one OpenAI-compatible endpoint. Set `KEPLER_MODEL_BASE_URL` and `KEPLER_MODEL`, plus `KEPLER_MODEL_API_KEY` when the provider needs one; without the first two the endpoint answers 501 and nothing is invented. `scripts/fake-model-server.py` is the fixture the smoke test uses, not a product.

## Scheduled Automations & `~/.agents/`

Kepler ships with a PostgreSQL-backed automation scheduler (`migrations/0012_create_automations.sql`) and `/api/v1/automations`:

- Seeds `daily-self-evolve` (`0 3 * * *`) per organization, **disabled**. The scheduler reads the cron
  (five fields, minute granularity), claims a row once per matching minute, and records what happened:
  `noop` when the order had nothing to propose, `triggered` when it produced a result, `failed` when
  the server could not honour it. The daily order is a server constant and is read-only: it counts
  open lesson drafts, recurring rules and the reviews that failed in the last 24 hours, and writes
  that sentence to `last_result`. It never changes code. A kind without an order is `failed`, not a
  fake `triggered`. Trigger on demand with `POST /api/v1/automations/{id}/run`.
- Only `daily_self_evolve`, `knowledge_refresh` and `benchmark_loop` can be created; the first has a
  real order, the others are accepted but a run reports that no order exists yet.
- Scans `~/.agents/skills/*/SKILL.md` via `POST /api/v1/automations/scan-local` into `skills_registry` with SHA-256 provenance and `unreviewed` default safety status.

## Verification Gates

```bash
make check          # fmt, clippy (-D warnings), cargo test --workspace, tsc, vite build, contract-check
./scripts/verify-m3.sh        # Clean PostgreSQL 16 end-to-end verification (Auth, SSE Last-Event-ID, Recovery, Kill Switch)
./scripts/verify-k12-k20.sh   # Clean PostgreSQL 16 end-to-end verification of the K12-K20 engines

cd desktop && pnpm typecheck && pnpm exec vitest run && pnpm build && pnpm build:electron
```

Both verify scripts start their own `kepler-api` on `KEPLER_TEST_PORT` (default 18080 and 18081) and need a reachable PostgreSQL 16 through `DATABASE_URL` (default `postgres://kepler:kepler@127.0.0.1:5433/kepler`).

CI runs on the self-hosted `soliso-autcir-kepler` runner, because the GitHub-hosted runners on this account are blocked by a billing lock. The runner keeps the fork guard: a fork's pull request never executes on the machine. See [ROADMAP.md](ROADMAP.md) for how it is set up.

## Documentation & Decisions

- [ROADMAP.md](ROADMAP.md) — Consolidated M0–M3 & K12–K20 status
- [docs/architecture/antigravity-2.39-desktop.md](docs/architecture/antigravity-2.39-desktop.md) — Reverse of the installed Antigravity 2.39.0 desktop app (what is readable, the IPC surface, the unknowns)
- [docs/architecture/M0-forensic-audit.md](docs/architecture/M0-forensic-audit.md) — Forensic audit of Kepler & Herd
- [docs/architecture/api-compatibility-matrix.md](docs/architecture/api-compatibility-matrix.md) — Desktop ↔ Rust route matrix
- [docs/decisions/0006-kepler-consolidation-and-k12-k20.md](docs/decisions/0006-kepler-consolidation-and-k12-k20.md) — Consolidation ADR
- [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — Open-source attributions and licenses

## License

Released under the [Apache License 2.0](LICENSE).
