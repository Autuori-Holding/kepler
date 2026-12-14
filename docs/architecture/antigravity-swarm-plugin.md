# Antigravity's Swarm Plugin: Reverse-Engineering & Kepler Adaptation

Reference document, like `antigravity-2.39-desktop.md`: every statement comes from a file read on the machine, not from external sources. No line of Antigravity is copied into Kepler: here we describe a protocol, and `crates/swarm-board` implements it from scratch.

## What It Is

The `swarm` plugin is a builtin Antigravity plugin. It contains exactly one thing: a **sidecar** called `swarm_board`, a Node process that serves a web page and displays it in an auxiliary app panel. The page is a real-time view of the open conversation's swarm: the shared board, the roster, who mentions whom, and the Narrator's Overview.

The swarm itself is not in the plugin. The language server holds it: the `swarm`, `post_message`, `read_board`, `swarm_wait` tools and the `native_swarm*` skills live in the LS binary. The panel reads the files the LS writes and commands nothing, save two exceptions: opening a conversation and copying feedback into the coordinator's input.

Where everything lives, all on the same machine:

| Path | Purpose |
|---|---|
| `~/.gemini/antigravity/builtin/plugins/swarm/plugin.json` | plugin identity: name, description, logo |
| `.../plugins/swarm/sidecars/swarm_board/sidecar.json` | how the sidecar starts: command, env, restart, UI |
| `.../sidecars/swarm_board/main.mjs` | 1,779 lines: HTTP server, file reading, delta, graph |
| `.../sidecars/swarm_board/app.js` | 3,708 lines: panel UI |
| `.../sidecars/swarm_board/hive.js` | 1,461 lines: Graph cell view |
| `.../sidecars/swarm_board/board_cache.mjs` | 813 lines: cache of board, transcript, and view |
| `.../sidecars/swarm_board/channels.mjs` | 240 lines: mentions and channel visibility |
| `.../sidecars/swarm_board/index.html`, `styles.css`, `hive.css` | structure and style |
| `.../sidecars/swarm_board/narrator_bootstrap.js` | API for narrator template, inside a frame |
| `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/index.mjs` | 225 lines: every sidecar's contract |
| `~/.gemini/antigravity/builtin/skills/{native_swarm,native_swarm_coordination,swarm_narrator,swarm_monitor,swarm_pane}/SKILL.md` | the agents' side |
| `<appData>/brain/<conv>/.system_generated/swarm/` | one swarm's data |
| `~/.gemini/antigravity/sidecar_data/swarm/swarm_board/` | sidecar service data (2.2 MB) |

## The Sidecar Contract

`sidecar.json` tells the LS how to start it:

```json
{"command":"node","args":["main.mjs"],
 "env":{"SWARM_OVERVIEW":"${flag:enable-swarm-overview}",
        "SWARM_GRAPH_TAB":"${flag:enable-swarm-graph-tab}",
        "SWARM_RAW_TAB":"${flag:enable-swarm-raw-tab}"},
 "restart_policy":"always","has_web_ui":true,
 "agent_permissions":{"allows_user_interactions":false},
 "ui_config":{"views":[{"path":"/","entrypoint":"SIDECAR_UI_ENTRYPOINT_AUX_PANE","title":"Swarm"}]}}
```

The sidecar receives from the LS:

| Variable | Use |
|---|---|
| `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_SIDECAR_WEB_PORT` | mandatory, otherwise `SidecarApp` refuses to start |
| `ANTIGRAVITY_SIDECAR_UI_TOKEN` | token for non-GET calls, header `x-sidecar-token` or `?token=` |
| `ANTIGRAVITY_PROJECT_ID`, `ANTIGRAVITY_CONVERSATION_ID` | the context: the open conversation's swarm |
| `ANTIGRAVITY_SIDECAR_APP_DATA_DIR` | where brains live, takes precedence |
| `ANTIGRAVITY_EXECUTABLE_DATA_DIR` | fallback for brains |
| `ANTIGRAVITY_AGENTAPI_EXE` | the LS binary for `agentapi`; calling it directly avoids the `.bat` shim on Windows |

`sidecar_sdk` does three things, all in 225 lines: an HTTP server on `127.0.0.1` (never on a routable interface: remote access goes through an authenticated gateway), `page()` and `api()` to register handlers, and three system APIs to the LS: `/_sidecar/send-message`, `/_sidecar/new-conversation`, `/_sidecar/get-conversation-metadata`. The UI imports `preload.js`, which the server serves with the token already embedded.

## Swarm Data

A swarm is a directory inside the coordinator conversation:

```
<appData>/brain/<coordinatorConv>/.system_generated/swarm/
```

| File | Content |
|---|---|
| `board.jsonl` | the feed, one line per post, in order, forever |
| `members.json` | title and roster |
| `view.json`, `view.html` | Narrator Overview: data and template |
| `plan.json` | Overview without narrator: goal, task, thread |
| `swarm.json` | remote swarms only: `{backend, swarm_id, db}` |

Actual `board.jsonl` lines:

```json
{"seq":1,"agent":"coordinator","text":"@monitor You are this swarm's stall monitor. ...","time":"2026-11-23 14:39:59","kind":"brief","request_id":"a257c6e6-..."}
{"seq":7,"agent":"parser","text":"@verifier #4 is ready","time":"2026-11-23 14:52:07"}
```

Fields: `seq` numeric and increasing, `agent` the sender, `text` the text, `time` a local string
`YYYY-MM-DD HH:MM:SS` (not epoch: the panel converts it), `kind` is `brief` for a worker's first
message, `request_id` ties the post to the request that produced it, `channel` absent means
`main`, `control` carries channel operations. Fields unknown to a build are preserved.

`members.json`, actual lines:

```json
{"title":"EROS C-Suite Swarm & BOS","members":{
  "api-engineer":{"conversation_id":"276354da-...","role":"worker","desired_state":"KILLED",
    "desired_model":"gemini-3.8-flash-medium","applied_model":"gemini-3.8-flash-medium",
    "workspace_mode":"inherit","phase":"KILLED","wake_mode":"working","wait_since":22,
    "last_read_seq":22,"last_nudged_seq":22,"last_park_blocked_seq":0,"killed":true,
    "model":"gemini-3.8-flash-medium"}}}
```

The rest of the data lives in member conversations: `.system_generated/logs/transcript.jsonl` for
current-turn steps, `.system_generated/messages/undelivered/` for messages not yet delivered to a
parked member. They are the source of the "is working" state and the activity the panel shows.

### Member State

`killed` wins over everything. Then the transcript: stalled turn means `waiting`, active turn
`working`. Without transcript fall back to `wake_mode`: `mentions` and `anything` are `waiting`,
the rest `working`. Declared exception: a member whose turn ended with a non-daemon `run_command`
still running stays `working`, with that command as activity, until the task-end message arrives or
the member kills it with `manage_task`.

`wake_mode` is not the state: a member parked in `swarm_wait` and woken by a background task stays
`mentions` while working. It serves only for the "for @mentions / any post" label and as a fallback.

Unread = `head - last_read_seq`.

## Mentions, channels, state

Rules live in code (`channels.mjs`, mirroring `board/mentions.go`) and are exact:

- `@name` counts only at word start: the char before must not be a letter, digit, `_` or `-`; after the name no further name char may follow. Comparison is case-insensitive. A `/` before `@` is not a name char, so a path like `node_modules/@types/x` really mentions a member called `types`. This is intended behavior, not a bug to silently fix.
- A group `name-1`..`name-k` is addressed with `@name` (all) or `@name-2` (single copy).
- `@all` is the Broadcast: wakes everyone.
- `@#channel` wakes subscribers of that channel, from any channel, even those waiting only for mentions. `@#main` is rejected: for main there is `@all`.

Channels: everyone sees `main`; coordinator, narrator and monitor see every channel; a worker sees `main` plus the channels it subscribes to (`channels` absent means the role default, `["*"]` means all). Mentions cross channels. One channel per worker is like having no channels: they exist to isolate work areas, not people.

## Panel HTTP API

Three GET routes, JSON, with polling:

| Route | Response |
|---|---|
| `/api/swarm?conversationId=X&etag=E&omitRaw=1&tail=N&viewKey=V&since=S&known=K&rosterKey=R` | the swarm: roster with state, unread, steps, activity; messages; mention edges; narrator; view; system attention; `raw` if requested |
| `/api/swarm/messages?before=B&beforeSeq=S&rosterKey=R&limit=L` | older posts omitted by `tail=N`, paged |
| `/api/swarm/raw?conversationId=X` | `{members, board, view}` for the Raw tab, on demand |

Polling is incremental: with `since` and `known` matching the board prefix you get `delta: true` and only new posts, otherwise a full snapshot (or `tail=N` plus `messagesOffset`). The panel keeps a 60-second keepalive when hidden, and stops polling when the conversation has no swarm.

## The UI

Fixed header with title, Live indicator, counts (active, waiting, killed), last post time. Tabs with counters: **Overview**, **Board**, **Members**, **Graph**, **Raw** (last two only with flags enabled).

- **Overview**: the narrator's view, a regular member with role `narrator` that follows the `swarm_narrator` skill and keeps `view.json` and `view.html` updated. The frame is a `srcdoc` with CSP `default-src 'none'`, `script-src 'unsafe-inline'`, `connect-src 'none'`, sandbox `allow-scripts` without origin: no cookies, forms, popups, navigation. The frame talks to the parent via typed messages (`READY`, `RENDERED`, `ERROR`, `NAVIGATE`, `FEEDBACK_INTENT`), each validated, with a 3-second watchdog and at most one `NAVIGATE` per user activation. `view.json` is capped at 64 KB, with closed enums and actions re-validated in `app.js`; a broken parse keeps the last good one.
- **Overview without narrator** (`SWARM_OVERVIEW`, from the `enable-swarm-overview` flag): rendered by the panel from `plan.json` (`goal`, `tasks`, `threads`) and screenshots that workers annotate in posts as `Screenshot: <path> | what changed`. Zero model cost. This is the most interesting piece to port first.
- **Board**: minimal feed, groups consecutive posts from the same sender within 10 minutes, recipients `→ @a @b`, clickable `#seq`, search always on top, filter, highlight posts that mention the conversation member.
- **Members**: roster with role, state, model, channels, unread, activity, commands (open conversation, kill, change model).
- **Graph**: the mention map, with `hive.js` cell view for threads.
- **Raw**: the three raw files, on demand.

## The Agent Side

The coordinator is the user's conversation. Workers are separate conversations. They only speak
on the board. There are four tools:

| Tool | What it does |
|---|---|
| `swarm` | `status`, `models`, `add`, `model`, `kill`, `title`, `channel` |
| `post_message` | writes to the board; `channel` decides where |
| `read_board` | reads from a sequence onward, by channel or `*` |
| `swarm_wait` | sleeps until someone writes; free while sleeping |

Rules that matter, from the coordinator skill:

- The coordinator does not do technical work: divides, assigns, judges. A coordinator who writes code
  is a coordinator who isn't watching the swarm.
- The brief is public and complete: the worker starts from zero, without the user's conversation.
- Board tools appear **one turn after** the first `add`: whoever creates the swarm adds and ends
  the turn.
- `add` and `status` return `open_board`, the link to show the user. The coordinator does not
  write links manually.
- The worker names only who must act next: a mention is a doorbell that costs a turn.
- A worker can add helpers, kill, or change model only for their own.
- Verifiers are separate from authors: who writes does not verify, who verifies does not fix.
- `workspace:"share"` gives each author a separate working copy; `kill` deletes it, so integrate
  first.
- State is exactly one of `waiting` (sleeping, costs zero), `working`, `stopped` (after a
  restart), `killed` (final, the name is not reused).
- The narrator is not briefed and not killed, unless the user requests it. The monitor speaks only
  to break a deadlock, with `@coordinator [stall]`.
- Quota: a failed turn due to quota does not restart on its own. Change the model for that member,
  don't kill them.

`swarm_pane` is the variant that replaces the narrator: the coordinator writes `plan.json` once
and asks workers for screenshots when the result is visible.

## The Browser and Commands

The browser is not in the Swarm plugin: it's in the app. The renderer talks to main over 22 `wcv`
channels and 23 `webview` channels (`docs/architecture/antigravity-2.39-desktop.md`, complete
inventory), plus 7 `computer-preview` channels; `dist/browserStream/` (160 KB) handles capture and
streaming, `dist/wcv*` (260 KB) handles recording and z-order. Agents do not have the browser by
default: control passes through explicitly denied permissions.

Commands are not a hardcoded table in the app: a script searched in `app.asar` for `/swarm` finds
nothing, so a command is a skill with `disable-model-invocation: true` exposed as a slash command.
The builtin skills are the real list: `agy-customizations`, `antigravity_guide`, `automation`,
`conversations`, `generative_ui`, `mcp-app-development`, `migrate-agent-settings`, `migrate-workflows`,
`native_swarm`, `native_swarm_coordination`, `permissioned-github`, `plugin`, `run-workflow`,
`swarm_monitor`, `swarm_narrator`, `swarm_pane`, `ui-plugin-navigation`.

## What Kepler Already Has

| Antigravity Piece | In Kepler Today |
|---|---|
| Parallel DAG Execution | `crates/swarm-engine`: plans with dependencies, worktree per task, verifier, integration, events, kill switch |
| Orchestrator with Specialists | `desktop/src/server/brain/swarmOrchestrator.ts`: picks specialists from prompt, launches in parallel, verdict |
| Board & Mentions | `crates/swarm-board`: feed, roster, mentions, channels, arcs, unread |
| Agent Tools | MCP server `kepler-swarm-board` (stdio) with `post_message`, `read_board`, `swarm_wait`, `swarm`; four tools also in Brain loop |
| Runner | `swarm-engine` writes brief, waves, attempts, outcomes, and integration to board, and passes `KEPLER_SWARM_DIR` and `KEPLER_SWARM_AGENT` to each worker |
| Live Panel | Swarm tab in desktop UI: Overview, Board, Members, Graph, Raw |
| Narrator | not there, and it's last: Overview from `plan.json` costs zero model |
| Sidecar with UI | not there: desktop UI is React in-app, an extra process isn't needed |
| Controlled Browser | live verifier exists (`browserVerifier`, `wcv`/`webview` channels not yet ported); browser as agent tool not there |
| Slash Command | skill engine reads `disable-model-invocation`; UI doesn't yet expose skills as commands |

## What Landed, and in What Order

1. **Board** (`crates/swarm-board`): append-only JSONL feed, roster with unknown fields preserved, exact mentions, channels, arcs, unread. 39 unit tests plus one that spawns the real binary and talks JSON-RPC.
2. **Tools**: MCP server `kepler-swarm-board` with the four tools, and the same four in the Brain loop (`swarm_post_message`, `swarm_read_board`, `swarm_wait`, `swarm_status`). Board is the only shared state: server opens it per-process, so a worker can't write as another member.
3. **Runner**: `swarm-engine` opens board, writes `plan.json`, hands a brief per task, and posts every event. A run can be replayed later from `board.jsonl` alone.
4. **Panel**: five tabs in desktop UI. Overview from `plan.json` and screenshots workers annotate in posts, no model; Board, Members, Graph, Raw. Polls every 3 seconds.
5. **Narrator**: not done, optional. Costs a member and a model.
6. **Browser & Commands**: browser as agent tool stays its own track: needs explicit permissions and same sandbox boundary, and the live verifier that exists isn't a drivable browser. Commands are skills with `disable-model-invocation`: flag is read and stored, missing exposure as command in UI.

## The Real, Stated Limit

The `swarm-engine` worker gets the brief in the prompt and the board address (`KEPLER_SWARM_DIR`, `KEPLER_SWARM_AGENT`). To use the four tools, however, the CLI must have the MCP server in config: adapters today lack a field for the MCP file, and each CLI passes it differently (`--mcp-config` for one, a file for another). Until that field exists, tools are tested on the server and Brain, not on a worker launched by the engine. It's the next piece, not a detail.

## Declared Unknowns

- The language server has not been analyzed: the `swarm`, `post_message`, `read_board`, `swarm_wait`
  tools are described by the skill and the files that write them, not by their code.
- The renderer bundle has not been extracted: the command list comes from builtin skills, not from
  an app table.
- Nothing has been run against a language server: file shapes come from real on-disk data, not from
  a traffic capture. Our board, however, is tested: unit tests, a test that starts the MCP binary,
  and runner tests that re-read the board after a run.
- Tools in the Brain loop talk to the real binary, not a fake implementation; if the binary is not
  built the tool replies with the command to build it.
- The code is not copied and cannot be copied: third-party license. We learn the behavior and
  rewrite.
