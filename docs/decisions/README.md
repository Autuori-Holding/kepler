# Decision records

One file per decision that changes the architecture, the data model or the public contract. A
decision that is replaced keeps its file and gains a `Superseded by` line.

| Record | Status | Decision |
|---|---|---|
| [0001](0001-one-repository.md) | Accepted | One repository, one backend, one database |
| [0002](0002-rust-owns-the-domain.md) | Accepted | Rust owns domain state; the web client owns presentation |
| [0003](0003-session-transport.md) | Proposed | HttpOnly cookie sessions for the browser, bearer for API clients |
| [0004](0004-license.md) | Accepted | Apache-2.0 |
| [0005](0005-autonomous-engineering-architecture.md) | Accepted | Autonomous Engineering Environment architecture, Herd upstream integration, and Universal Agent Runtime |
| [0006](0006-kepler-consolidation-and-k12-k20.md) | Accepted (0001 supersedes the split) | Consolidation into one repository: desktop UI in `desktop/`, `herdr`, Electron Rust sidecar, K12–K20 engines |
| [0008](0008-cli-launch-profiles.md) | Accepted | A CLI runs from a launch profile: model flag plus session environment, the key by name only |
| [0009](0009-swarm-board.md) | Accepted | A swarm has one board: append-only feed, roster, mentions and channels, owned by `crates/swarm-board` |
| [0010](0010-commands-are-skills.md) | Accepted | A command is a skill with `disable-model-invocation`, never a table in the app |
| [0011](0011-browser-is-a-permissioned-tool.md) | Accepted | The browser is granted per preview session; inspection stays read-only and separate |

Template:

```markdown
# NNNN: Title

- **Status:** Proposed | Accepted | Superseded by NNNN
- **Date:** YYYY-MM-DD

## Context

## Decision

## Consequences
```
