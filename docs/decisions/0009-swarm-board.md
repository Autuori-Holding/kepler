# 0009: A swarm board of our own

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

Kepler already runs several agents at once: `crates/swarm-engine` executes a dependency graph of
tasks in their own worktrees with a verifier and an integration branch, and
`desktop/src/server/brain/swarmOrchestrator.ts` selects specialists and runs them in parallel. What
neither has is a place where the agents and the person watching them meet: a worker cannot hand a
result to another worker, an author cannot be checked by a verifier that read the diff, and the user
cannot see any of it until everything has finished.

Antigravity's Swarm plugin solves exactly this, and its protocol is documented in
[`docs/architecture/antigravity-swarm-plugin.md`](../architecture/antigravity-swarm-plugin.md): an
append-only board of posts with sequence numbers, a roster with a read cursor per member, `@name` and
`@all` mentions, channels, and a panel that reads the files and draws the swarm. Its code is not ours
to copy, but the behavioral contract is.

## Decision

1. `crates/swarm-board` owns the board: the JSONL feed, the roster and its state, mentions, channels,
   unread counts and the mention graph. It has no transport, no transcript parsing and no UI.
2. Agents talk only on the board. One shared board per swarm, four tools for the agents
   (`post_message`, `read_board`, `swarm_wait`, `swarm`), and a worker that starts from a brief read
   from the board rather than from the coordinator's conversation.
3. The panel lives in the desktop React app, not in a sidecar process: Overview, Board, Members,
   Graph and Raw read the board through one route. A second process to serve a page we could render
   in the app is a cost with nothing to show for it.
4. The Overview starts from the coordinator's `plan.json` and the screenshots workers flag, which
   costs no model. A narrator member, which keeps a view current by spending turns, comes last and
   stays optional.
5. Nothing from Antigravity's source: the formats are reimplemented from observation, and the crate
   is tested on its own table of cases.

## Plan

1. **Board** (this pull request): `crates/swarm-board`, 22 tests. Append and reopen, a torn last line,
   a corrupt line named by number, `since`, control posts, the mention table, channels, unread.
2. **Tools**: `post_message`, `read_board`, `swarm_wait`, `swarm` on the agent runtime, the board as
   the only shared state, and a test with two fake agents that hand a result over.
3. **Runner**: `swarm-engine` posts task started, finished, rejected and integrated, and each worker's
   brief is its first board post. A swarm run can be read afterwards from the board alone.
4. **Panel**: the five tabs in the desktop, the Overview from `plan.json` first, then the narrator as
   an optional member.
5. **Browser and slash commands**: separate records. The browser becomes a tool with explicit
   permissions and the sandbox boundary; a command is a skill with `disable-model-invocation`, not a
   table in the app.

## Consequences

- A swarm's state is a directory of files, so a run survives a restart and can be inspected with
  `cat`. The crate is the only code that writes them.
- `swarm-engine` keeps executing; it gains the posts, and its events become the board's feed.
- The board is not the control plane's database: it is per-swarm and local, like the worktrees it
  describes. Persisting a swarm in PostgreSQL is a later decision, when there is something to query
  across runs.
- The panel is read-mostly. The only writes from the UI are the ones the origin has: open a
  conversation and relay a note to the coordinator.
