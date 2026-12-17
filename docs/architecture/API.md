# API conventions

The contract is `contracts/openapi.json`, generated from the Rust handlers with utoipa. This page
explains the rules around it.

## Base path and versioning

- Product endpoints: `/api/v1`.
- Health: `GET /health` and `GET /api/v1/health`.
- Breaking changes require a new version prefix. Additive fields are allowed within `v1`.
- The contract is checked in. CI fails when it does not match the code.

## Authentication

Register:

```bash
curl -X POST http://127.0.0.1:8080/api/v1/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"at-least-8"}'
```

The response contains `user`, `organization`, `role` and `token`. Send the token on every product
request:

```bash
curl http://127.0.0.1:8080/api/v1/projects \
  -H "authorization: Bearer $TOKEN"
```

`GET /api/v1/auth/me` refreshes the user and organization. `POST /api/v1/auth/logout` revokes the
session.

## Errors

Every error uses the same JSON shape:

```json
{
  "code": "validation_error",
  "message": "Project name cannot be empty"
}
```

| Code | Status | Meaning |
|---|---|---|
| `unauthorized` | 401 | Missing, invalid or expired session |
| `forbidden` | 403 | The role cannot perform the action |
| `validation_error` | 422 | Invalid payload or missing resource |
| `internal_error` | 500 | Unexpected server failure; details stay in logs |

The API intentionally returns the same `422` for a resource that does not exist and for one that
belongs to another organization.

## Core resources

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v1/projects` | List projects for the caller's organization |
| `POST` | `/api/v1/projects` | Create a project (`name`) |
| `GET` | `/api/v1/runs?project_id=` | List runs in a project (bare `Run` array) |
| `GET` | `/api/v1/runs` | List the caller's visible runs for the Command Center (`{ runs }` envelope) |
| `POST` | `/api/v1/runs` | Create a run (`project_id`, `goal`, bare `Run`); the Command Center `{ projectId, summary, ... }` payload creates the same run and answers `201 { run }` |
| `GET` | `/api/v1/runs/{id}` | Read a run |
| `POST` | `/api/v1/runs/{id}/stop` | Stop a run and live swarm workers; `{ run }` carries Command Center and swarm fields |
| `POST` | `/api/v1/runs/{id}/tasks` | Add a task (`agent`, `title`, `acceptance_criteria`, optional `depends_on`, `priority`) |
| `GET` | `/api/v1/tasks/{id}` | Read a task |
| `PATCH` | `/api/v1/tasks/{id}` | Change status and result summary |
| `GET` | `/api/v1/projects/{id}/tree` | Project tree with runs, agents and tasks |
| `POST` | `/api/v1/runs/{id}/orchestrate` | Plan a run into tasks |
| `GET` | `/api/v1/runs/{id}/events` | Server-sent event stream |

The Brain, workflow and agent endpoints follow the same conventions; the full list is in the
[OpenAPI document](../../contracts/openapi.json).

## Task status values

`pending`, `running`, `done`, `failed`, `escalation_required`. The web board groups the last two
under **Blocked**.

## Pagination and filtering

The current endpoints return full collections scoped to a project or organization. As collections
grow, list endpoints add `limit` and `cursor` query parameters without breaking the existing shape.

## Live events

`GET /api/v1/runs/{id}/events` returns `text/event-stream`. Browser `EventSource` cannot send an
`Authorization` header, so the web client does not use this endpoint yet. The planned session cookie
makes live events possible without putting a token in a URL. Until then the run board reads the
project tree on demand.

## Examples

A complete smoke flow is executable:

```bash
API_URL=http://127.0.0.1:8080 ./scripts/smoke-api.sh
```

It checks health, the 401 path, registration, project creation, run creation, task creation and the
project tree.
