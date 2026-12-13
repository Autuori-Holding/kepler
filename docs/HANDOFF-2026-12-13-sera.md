# Handoff 2026-12-13 (evening)

## The red that came back

PR #82 (`lavoro/beta`) had the PostgreSQL end-to-end job red while the other three were green. The
API log said it in two places:

```
failed to seed missing team rosters: syntax error at or near "\"
the chat project created by an older version has no team: syntax error at or near "\"
```

and the smoke stopped at `curl: (22) The requested URL returned error: 500` on the first request
that created a project. The plain suites stayed green because the `teams` module has only
database-free unit tests: nothing ran the SQL.

## Root cause

`TeamStore::current_version` (`crates/control-plane/src/teams/store.rs`) builds its query with Rust
line continuations. Two lines ended in **two** backslashes, so Rust kept one literal backslash and
the newline in the string, and PostgreSQL received a bare `\` token: `syntax error at or near "\"`.
Every read of a project's team failed with it, which is why creating a project answered 500.

The fix is one character per line, and it is the only change to behaviour.

## Proof it was the cause, and that it is gone

Locally, with the CI recipe (`docker run postgres:16-alpine` on `127.0.0.1:55433`,
`cargo build -p kepler-control-plane --bin kepler-api`, `scripts/fake-model-server.py`,
`scripts/smoke-api.sh`):

- the new test `teams::store::tests::the_pinned_version_is_read_back` failed **before** the fix with
  `syntax error at or near "\"` and passes after it. It writes a team, moves the pointer with a
  roster and reads both back, so the query is executed, not only compiled;
- with the fix the whole smoke passed: `smoke ok: account, project, run, task and tree are live`,
  and the API log had no seeding warning;
- CI on commit `d171eb5` is green on all four jobs (Rust control plane, Web client, Desktop app,
  PostgreSQL end to end).

## State

PR #82 is open and `MERGEABLE`, all checks green on `d171eb5`. The merge is Ciro's call.

The working tree also carries `web/src/api/client.ts`, `web/src/api/types.ts` (modified) and
`web/src/api/agentChat.ts` (untracked). They are another agent's work on the web client: not
touched, not committed by this session.

Nothing else to do on this line. The next work is still the dispatch path (a plan card naming a
`run_id` and a worker actually starting on swarm-engine).