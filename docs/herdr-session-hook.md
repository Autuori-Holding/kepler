# Herdr session hook

The desktop and web Live views list Herdr panes as Kepler agents through the same
`herdr_sessions` record. A shell or Herdr hook calls three endpoints with a regular Kepler session
token (or a service token that can manage runs):

| When | Call |
| --- | --- |
| Pane starts | `POST /api/v1/herdr/sessions` with `paneId`, `name`, `projectId`, `cliId`, `model`, `agentRegistrationId`, `workingDirectory` |
| Every 30 s or on state change | `POST /api/v1/herdr/sessions/{paneId}/heartbeat` with `state` (`working`, `idle`, `blocked`, `done`, `offline`) |
| Pane ends | `POST /api/v1/herdr/sessions/{paneId}/end` |

`scripts/herdr-session-hook.mjs` is the thin wrapper:

```bash
export KEPLER_CONTROL_PLANE_URL=http://127.0.0.1:18080
export KEPLER_TOKEN=...            # never commit or print it
export HERDR_PANE_ID=w1:p1
export HERDR_AGENT_NAME="backend worker"
export KEPLER_PROJECT_ID=<project uuid>
export HERDR_CLI_ID=claude-code
node scripts/herdr-session-hook.mjs run
```

`run` starts the session, sends a heartbeat every 30 s (`KEPLER_HEARTBEAT_MS` can change it), and
ends the session on `SIGINT`/`SIGTERM`. A pane without `KEPLER_PROJECT_ID` is shown as unassigned;
the hook never guesses a project. A session that misses two heartbeats (60 s) is reported `offline`;
its last heartbeat stays in history. The live list is `GET /api/v1/herdr/sessions` (also
`GET /api/v1/agents/sessions/herdr`) and is also included in `GET /api/v1/autonomous/herdr/status`.
