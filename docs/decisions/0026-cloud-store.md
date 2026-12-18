# 0026: Organization-scoped cloud store and credentials

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

Slice 1 exposed read-only OVH status and configuration of the host running
the control plane. The Cloud surface must also hold cloud resources per
organization (with an optional `project_id`), provider credentials sealed in
Kepler's vault (`autcir-enc:v1`), and the read-only history of deploy jobs.
Roles stay the existing ones: owner, admin, member and viewer.

## Decision

Add `migrations/0074_cloud_resources.sql` with three organization-scoped
tables: `cloud_resources`, `cloud_credentials` and `cloud_deploy_jobs`.

- Reading cloud resources, credentials (redacted summaries) and deploy jobs is
  open to every authenticated organization member; viewers stay read-only
  through `require_writer` on every mutating route.
- Creating and deleting a credential requires `can_manage_members`
  (owner/admin), seals the plaintext with `seal_secret` under
  `cloud_credential:{id}` and appends an audit event. The summary list never
  returns the sealed value or the plaintext.
- `GET /api/v1/cloud/gcp/projects` reports the projects configured in the
  deployment environment (`GCP_PROJECT_ID`); when unset the response says
  `configured: false` instead of inventing data.
- `GET /api/v1/cloud/deploys/jobs` lists the organization's deploy history.
- The desktop `CloudView` reads GCP projects and deploy jobs from these
  endpoints; Billing stays planned until GCP cost reads arrive.

## Consequences

- `CloudStore` lives in `crates/control-plane/src/cloud.rs` and is added to
  `AppState` as `cloud`.
- New OpenAPI paths and schemas are registered under the existing `cloud` tag
  and `contracts/openapi.json` is regenerated with `make contract`.
- No new dependency: the new module uses sqlx, uuid, serde, utoipa and the
  existing secret vault.
- No secret leaves the server: credentials are returned as summaries only and
  audit details never include the secret.
