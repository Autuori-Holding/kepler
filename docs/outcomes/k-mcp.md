# Outcome: k-mcp, Kepler driven through MCP

## Summary

`crates/mcp-server` builds `kepler-mcp`, a stdio MCP server that drives Kepler without the
interface. It turns every operation of `contracts/openapi.json` into one tool
(`kepler_<operationId>`), so the list covers the whole API and follows the handlers. A call goes
through the Kepler API with the session of the account the server signed in as; the API's role
checks and organization scoping apply unchanged. Setup, mounting with mcpfs and use from another
agent are in [the crate README](../../crates/mcp-server/README.md).

## What it covers

- 373 contract operations become tools; 5 are left out because each exchanges or returns a
  credential (`login`, `register`, `logout`, `desktop_session`, `create_service_token`).
- Three helpers: `kepler_project_get` (the API has no single-project GET),
  `kepler_project_archive` (PATCH with status `archived`) and `kepler_request`, which calls any other
  `/api/v1` path, read-only for the authentication and desktop routes. It reaches the routes the
  contract does not list yet: `tool-outputs`, `auth/status`, `auth/claim`.
- Stream routes (`kepler_stream_session_output`, `kepler_stream_events_runs`,
  `kepler_stream_pty_session`, ...) read for `max_seconds` (default 5, at most 60) and return what
  arrived; `last_event_id` resumes an SSE stream.
- The browser tools follow [decision 0011](../decisions/0011-browser-is-a-permissioned-tool.md):
  `kepler_inspect_browser` and `kepler_chrome_mcp_status` inspect, nothing grants an agent a browser.

## Security

- No port: JSON-RPC on stdin and stdout only.
- The credential comes from the environment (`KEPLER_API_TOKEN`, or `KEPLER_EMAIL` with
  `KEPLER_PASSWORD`, or `KEPLER_DESKTOP_CREDENTIAL`) and stays in memory. Its `Debug` output is
  `[redacted]`; logs name the method, path and status only.
- Plain `http` is accepted only to a loopback address; a URL with user info, a query or a fragment
  is refused. Redirects are not followed, so the bearer never goes to another host.
- Every call has a timeout (30 s by default, `KEPLER_MCP_TIMEOUT_SECS`), connecting has 5 s, a
  stream has its window plus 10 s. A response is cut at 512 KiB, and string values under
  credential-shaped keys are replaced with `[redacted]` before they reach the transcript.
- Path parameters are percent-encoded one segment at a time: `a/../b` is sent as `a%2F..%2Fb`.

No new dependency: the crate uses `anyhow`, `reqwest`, `serde_json` and `tokio`, already in the
lockfile; the lockfile diff adds only the crate itself.

## Checks

- `cargo test -p kepler-mcp`: 13 tests, all green. They cover the tool list against the contract,
  unique names and resolvable schemas, the families the order names, the URL policy, the
  `kepler_request` path guard, redaction, MCP initialize and tools/list, the bearer and path
  encoding on a real HTTP call to a local fake API, archiving, an HTTP error as a tool error, login
  reuse and re-login after a 401, a timeout on a silent API and a bounded SSE read.
- Each guard was removed in a `git archive` copy and the tests went red: exclusions (2 tests),
  redaction (2), the http policy (1), the timeout (1, the call hung 30 s), the auth-route guard (1).
- `cargo fmt --all --check` and `cargo clippy -p kepler-mcp --all-targets -D warnings`: clean.
  The workspace-wide clippy and test runs are left to CI: the disk was above 80% and the rule allows
  one light build.

## Live trial

Against the local instance on loopback port 3000, mounted with mcpfs:

```bash
systemd-run --user --unit=mcpfs-kepler-nosession --collect -p MemoryMax=1G \
  -E KEPLER_API_URL=http://127.0.0.1:3000 -E KEPLER_API_TOKEN=not-a-session \
  mcpfs-fusefs mount stdio:// ~/mcp/kepler -- target/debug/kepler-mcp
ls ~/mcp/kepler/tools | wc -l                                   # 376
mcpfs invoke ~/mcp/kepler/tools/kepler_list_projects '{}'
# {"content":[{"type":"text","text":"HTTP 401: {\"code\":\"unauthorized\",\"message\":\"Invalid or expired session\"}"}],"isError":true}
mcpfs invoke ~/mcp/kepler/tools/kepler_request '{"method":"GET","path":"/api/v1/auth/status"}'
# {"claimed":true, ...}
mcpfs invoke ~/mcp/kepler/tools/kepler_request '{"method":"POST","path":"/api/v1/auth/login"}'
# authentication and desktop routes are read-only through this tool
mcpfs search ~/mcp/kepler/search --tools archive
# tools/kepler_archive_entry  tools/kepler_project_archive
```

The server log for that run: `API http://127.0.0.1:3000/ with Token([redacted])`,
`GET /api/v1/projects -> 401 (13 ms)`, `GET /api/v1/auth/status -> 200 (6 ms)`.

Not yet run live: the signed-in path (create a trial project, start a run, read the session and its
log, archive the project). It needs a session on the instance, and this session had none to use: the
desktop credential belongs to the running app and creating an account on the instance was not done
without the owner. With a token in `KEPLER_API_TOKEN`, the sequence is:

```bash
T=~/mcp/kepler/tools
mcpfs invoke $T/kepler_create_project '{"body":{"name":"mcp trial"}}'
mcpfs invoke $T/kepler_create_run '{"body":{"project_id":"<id>","goal":"say hello"}}'
mcpfs invoke $T/kepler_list_agent_sessions '{}'
mcpfs invoke $T/kepler_stream_session_output '{"session_id":"<id>","max_seconds":10}'
mcpfs invoke $T/kepler_project_archive '{"project_id":"<id>"}'
```
