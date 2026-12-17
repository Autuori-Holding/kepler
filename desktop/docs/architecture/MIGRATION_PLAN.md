# AutCir DevOps Command Center — Reversible Migration Plan

This plan governs the incremental, reversible transition from upstream `firecrawl/yoji` (`v0.1.4`) to **AutCir DevOps Command Center** without destructive loss of upstream code, tests, or desktop security controls.

---

## Migration Principles
1. **Zero Destructive Deletions**: Legacy `convex/` files and existing Electron security modules remain intact while new AutCir capabilities are introduced cleanly in `src/server/` and `src/renderer/src/command-center/`.
2. **Schema Versioning**: Local BFF persistence (`data/autcir-state.json`) includes an explicit `schemaVersion: 1` header and atomic temp-file-then-rename writes so future schema upgrades are deterministic and reversible.
3. **Rollback Path**: Reverting `src/renderer/src/App.tsx` entry route and `package.json` `"dev"` script restores legacy Kepler behavior without touching any upstream Convex tables.

---

## Phased Rollout

### Stage 0 — Baseline Audit & Contracts (Complete)
- Inventory codebase, run `typecheck`, `vitest`, and `bun audit`.
- Publish `BASELINE_AUDIT.md`, `TARGET_ARCHITECTURE.md`, `DOMAIN_MODEL.md`, `INTEGRATION_MAP.md`, `SECURITY_MODEL.md`.

### Stage 1 — Dev Server Repair & BFF Foundation
- Add Express + `tsx` BFF (`server.ts`) listening on `0.0.0.0:3000` with Vite middleware in dev and static `out/web` in production.
- Fix `package.json` `"dev"` (`tsx server.ts`), preserve `"dev:electron"` and `"build:electron"`, add `"lint"` and `"build"`.
- Sync `metadata.json` and `src/renderer/index.html` with **AutCir DevOps Command Center** identity.

### Stage 2 — Identity, RBAC, Secret Vault & Audit Log
- Implement server-side `scrypt` password hashing, in-memory Bearer sessions, 7-role RBAC enforcement, AES-256-GCM secret encryption, SSRF URL guard, and append-only audit logging (`src/server/security.ts`, `src/server/store.ts`).
- First-run admin bootstrap claim form (or `AUTCIR_ADMIN_PASSCODE` env override) — zero hardcoded default credentials.

### Stage 3 — Core DevOps Experience (10 Operational Views)
- Deliver full Command Center UI (`src/renderer/src/command-center/`):
  - Overview, Projects, Repositories, Tasks (List/Board/Timeline/My Work/Team Work/Blocked/Completed), Agents, Runs, Approvals, Inbox, Documents, Team/Integrations/Governance.
- Dual-theme AAA design system (Dark & Light, WCAG 2.2 AA, tabular numerals, keyboard command palette).

### Stage 4 — Live External Integrations
- Wire real GitHub REST API v2022-11-28 sync, EROS Control Plane v1 HTTP adapter, OpenHands Agent Server adapter, and MCP Streamable HTTP JSON-RPC adapter.
- Explicitly mark unimplemented adapters (`Claude Code`, `Codex`, `Monitoring/Cloud`) as `NOT IMPLEMENTED`.

### Stage 5 — Verification & Production Cutover
- Run automated security, RBAC, store, and GitHub adapter tests (`vitest`).
- Run `npm run typecheck`, `npm run lint`, and `npm run build`.
- When EROS Control Plane production endpoint is provisioned, configure `EROS_API_URL` and `EROS_API_TOKEN` via environment secrets; BFF shifts live reads/writes to EROS without UI changes.
- Only after production EROS verification and stakeholder sign-off should legacy `convex/` personal-productivity modules be archived in a separate cleanup PR.
