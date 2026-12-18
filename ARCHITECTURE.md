# Architecture

Kepler is a Rust control plane, a PostgreSQL database and a React client. This document describes
the boundaries, the data flow and the rules that keep the product one system.

## The system at a glance

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture/kepler-overview-dark.svg">
  <img src="docs/architecture/kepler-overview-light.svg" alt="Kepler: the desktop chat reaches the loopback BFF through the Electron main process, the BFF reaches the model providers and the local state, and the control plane with PostgreSQL serves the same contract to the web client">
</picture>

Every arrow is checked against the source at the commit pinned in
`docs/architecture/kepler-overview.archify.json`: the renderer never fetches
`app://`, the loopback BFF is reachable only with the per-launch credential, and the Rust routes are
reached from the desktop only when `KEPLER_CONTROL_PLANE_URL` is set (501 otherwise).

## Components

```text
┌────────────────────────────────┐   ┌────────────────────────────┐
│ Command Center (React)         │   │ web/ (React, second client)│
│ desktop/src/renderer           │   │                            │
└───────────────┬────────────────┘   └─────────────┬──────────────┘
                │ /api/v1                           │
┌───────────────▼────────────────┐                  │
│ Interface server (Node)        │                  │
│ desktop/server.ts, own state   │                  │
└───────────────┬────────────────┘                  │
                │ /api/v1 (per-launch credential)   │ /api/v1 (bearer token)
┌───────────────▼───────────────────────────────────▼──────────────┐
│ crates/control-plane: Axum router, auth, stores, orchestration   │
└───────────────────────────────┬──────────────────────────────────┘
                                │ SQLx
┌───────────────────────────────▼──────────────────────────────────┐
│ PostgreSQL 16                                                    │
└──────────────────────────────────────────────────────────────────┘
```

Two servers and two stores are the current state, not the design: [decision 0022](docs/decisions/0022-rust-only.md)
moves every route to Rust and removes the Node server.

In production, nginx serves `web/dist` and proxies `/api/` to the API container. In development,
Vite proxies `/api` and `/health` to `127.0.0.1:8080`. The browser never needs CORS in the Docker
setup; direct API access is still possible with an allowlisted origin.

## Control plane modules

| Module | Responsibility |
|---|---|
| `api` | Router assembly, CORS, health, projects, auth handlers, guards |
| `auth` | Users, organizations, memberships, sessions, roles, password hashing |
| `domain` | Shared project types |
| `swarm` | Runs, tasks, dependencies, memories, evidence, events, project tree |
| `workflow` | Durable workflow executions, claims, approvals and recovery |
| `brain` | Decisions, lessons, organization brain entries and version history |
| `agents` | Agent registry, runtime definitions, invocation preview |
| `orchestrator` | Planning endpoint that turns a run into tasks |
| `automations` | Scheduled orders: cron definitions, runs and local agent scan |
| `boards` | Whiteboard pages with version-checked saves |
| `creative` | Design briefs and visual QA reports |
| `knowledge` | Code-graph indexing, query, explain and impact |
| `research` | Experiments and research reports |
| `skills` | Skills registry: import, review and selection |
| `teams` | Project team roster and its versions |
| `billing` | Stripe subscription plans, invoices and signed webhook ingestion |
| `state` | Pool, stores and migration bootstrap |
| `error` | One JSON error shape for the whole API |
| `openapi` | The generated OpenAPI document |

Binaries:

- `kepler-api` serves the API and runs stale-workflow recovery every 30 seconds.
- `export-openapi` prints the contract; `make contract` writes `contracts/openapi.json`.
- `kepler-mcp` (crate `crates/mcp-server`) is a stdio MCP server with one tool per contract
  operation, signed with the caller's session; see [its README](crates/mcp-server/README.md).

## Request flow

1. The client calls `/api/v1/...` with `Authorization: Bearer <session token>`.
2. `require_auth` resolves the token to a user, organization and role.
3. Project and run guards verify that the resource belongs to the caller's organization.
4. The store executes SQLx queries scoped by organization or project.
5. Errors return `{ "code": "...", "message": "..." }` with a stable status code.

Tenancy is enforced at the store boundary and again in guards for nested resources. A missing
resource and a resource from another organization are both reported as unavailable, so the API does
not leak existence.

## API rules

- All product endpoints live under `/api/v1`. `/health` stays unversioned.
- The OpenAPI document is generated from `#[utoipa::path]` annotations. It is checked in and CI
  fails when it drifts.
- Authentication is a bearer session token stored hashed at rest.
- Request bodies are typed Rust structs. Unknown fields are rejected by serde defaults where the
  type is strict.
- List endpoints return either an array or an object with `items`, as declared in the contract.
- Errors keep the same shape and never include internal SQL.

## Data model

Core tenancy: `organizations`, `users`, `memberships`, `sessions`.

Work: `projects` → `runs` → `tasks` → `evidence_records`. `tasks.depends_on` stores the task graph.
`events` is the append-only run stream. `memories` stores project knowledge by agent and kind.

Knowledge: `decisions`, `lessons`, `organization_brain_entries` and
`organization_brain_entry_versions`. Entries can be project-scoped or organization-wide, and a new
entry can supersede an older one while the versions stay queryable.

Agents: `agent_registrations` stores runtime, model, prompt, tools and status per organization,
optionally scoped to a project.

Migrations are embedded at compile time with `sqlx::migrate!` and run on startup. The schema is
forward-only; a released migration is never edited.

## Authentication and tenancy

- Passwords are hashed with Argon2id.
- Sessions are random 32-byte tokens, stored as SHA-256 hashes. The plaintext token exists only in
  the response and in the client.
- Roles: `owner`, `admin`, `member`, `viewer`. Management and creation rules are enforced in
  handlers. One middleware refuses every change made with a `viewer` session, so a new mutating
  route is closed to viewers unless it is listed as read-only.
- An identifier sent in a request body (project, task, run, idempotency key) is checked against
  the resource the caller was authorized for.
- The web client keeps the token in `sessionStorage`, so closing the tab ends the session. A future
  milestone replaces this with HttpOnly cookies and CSRF protection for the browser, while keeping
  bearer tokens for API clients.

## Web client

- No router dependency: the client uses a small hash router with three views (`projects`, `project`,
  `run`) and a Brain placeholder.
- No state library: server state is fetched per view and kept in component state.
- The API client is a typed `fetch` wrapper with one error type and one unauthorized event.
- Styles use Kepler tokens (`--cc-*`) for spacing, colour, typography and motion. Dark is the
  default; light is a full second palette.
- Accessibility: semantic controls, visible focus, 44 px navigation targets, reduced-motion
  support and labelled forms.

## Deployment

`docker compose up --build` starts:

- `db`: PostgreSQL 16 with a named volume and a health check.
- `api`: the release binary, migrations applied on startup, health check on `/health`.
- `web`: nginx with the static build, security headers, SPA fallback and `/api/` proxy.

The control plane is the one origin ([decision 0022](docs/decisions/0022-rust-only.md),
completed by R8.3): with `KEPLER_WEB_DIR` set it serves the built Command Center, and every
`/api/v1` route has a Rust handler. The Node fallback proxy that carried the migration is
gone; unregistered API paths answer 404.

The database port is published on `127.0.0.1` only and defaults to `5433` to avoid collisions.

## Decisions

Architecture decisions are recorded in `docs/decisions/`. The comparison that selected these
components from the two predecessor repositories is in
`docs/ablations/0001-two-repositories.md`.
