# 0023: Scoped Brain entries are the canonical Brain store

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

The database carries five Brain-like stores left by separate phases of the product:

- `memories`: project memories written and read by the swarm API;
- `decisions`: project engineering decisions;
- `lessons`: project review lessons with a status and effect view;
- `organization_brain_entries`: organization notes and project-linked organization notes;
- `scoped_brain_entries`: notes scoped to organization, owner, team, project or agent, with
  versions, SimHash near-duplicate detection and optional pgvector embeddings.

Only `scoped_brain_entries` is where current Brain notes are written. Keeping five stores made
search blind to the store that holds the data, duplicated review and permission rules, and left
two different shapes for the same concept. The owner also decided that the owner Brain is one
personal vault, transferred into Kepler and not a second personal store.

## Decision

`scoped_brain_entries` is the canonical Brain store for every scope: `organization`, `owner`,
`team`, `project` and `agent`.

The four older stores are frozen compatibility views and will be migrated into
`scoped_brain_entries`, then dropped. No new feature may write to them.

Migration plan:

1. **Search and context read the canonical store already.** Project and organization Brain
   search return active scoped entries, `/brain/context` lists the titles of the scoped notes it
   injects, and scope listing enforces `authorize_target` for every scope.
2. **Backfill and verify.** A migration copies existing rows, preserving organization, project,
   status, version, tags and text:
   - `memories` -> project-scope entries with kind `memory`;
   - `decisions` -> project-scope entries with kind `decision` and `approved_decision` set;
   - `lessons` -> project-scope entries with kind `lesson`, keeping the verified/draft status;
   - `organization_brain_entries` -> organization-scope entries, or project-scope when the
     row has a `project_id`.
   Counts are checked per table and per organization before cutover.
3. **Move the remaining endpoints.** Memory, decision, lesson and organization-entry handlers
   read and write `scoped_brain_entries`. Compatibility response shapes are produced from the
   canonical row until clients move.
4. **Drop the old tables.** Once no handler touches them and the counts match, one forward-only
   migration drops `memories`, `decisions`, `lessons` and `organization_brain_entries`.

The owner Brain is the same canonical store with scope `owner`. Its personal vault is imported
into that scope by an idempotent importer; it is not a second store in Kepler (see
[0024](0024-owner-brain-single-vault.md)).

## Consequences

- One store owns note text, versions, scoping, duplicate suggestions and embeddings.
- Search and context no longer miss notes because another table held them.
- Legacy tables and their duplicated rules are removed only after the backfill and endpoint
  move are verified; until then endpoints keep their current response shapes.
- `scoped_brain_entries` is the only place a new Brain feature reads or writes.
