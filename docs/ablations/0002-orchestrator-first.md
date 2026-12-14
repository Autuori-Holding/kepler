# Ablation 0002: Kepler orchestrator-first

Date: 2026-12-11. Base: `main` at `879f119` (PR #51 and #52 merged). Reviewed against the code and
a rebuilt desktop app, not against the 00:13 screenshots. The rows marked "branch" were measured on
`lavoro/composer-main-agent` (UI) or `lavoro/e10-cli-stdin` (dispatch) and are not on `main` yet.

This is the corrected version of the brief that circulated in the morning. The method is the same as
`0001-two-repositories.md`: remove one component at a time and ask what breaks. A **reading
verdict** is an argument from the code. A **measurement** is a run of the product with the component
off. The two are kept apart.

Labels: **A** read in the code, **B** seen in the rebuilt app, **C** not verified.

## 1. Product question and method

The owner's model, as stated in the brief: the owner talks to the **Orchestrator** by default; can
pick an agent and talk to it directly, as in Antigravity; the agents are real **CLIs**, as in Herdr;
the look is Antigravity's.

For each component:

1. Does it serve talking to the Orchestrator, or delegating and checking work?
2. If removed, does owner -> Orchestrator -> worker still work?
3. Does Antigravity have it, and is it needed for visual parity?

A component stays only if it is the single owner of something needed, or if it serves the parity the
owner asked for.

## 2. Inventory, measured

| Measure | Value | Proof |
|---|---|---|
| CLI profiles in the Herdr catalog (`HERDR_CLI_DEFINITIONS`) | 24 | A |
| ... with session resume | 6 (claude-code, codex-cli, opencode, gemini-cli, cursor-agent, amp) | A |
| ... terminal-state only | 18 | A |
| ... with a model flag | 11 | A |
| ... without a model flag | 13 | A |
| CLI profiles installed on this machine | 10 (claude, codex, opencode, cursor-agent, amp, kimi, qwen, grok, pi, agy) | B, branch |
| Rows in the CLI popover | 10 installed + 14 under "Other CLIs", disabled with the binary to install | B, branch |
| Controls in the Composer bar, left of the send button | 5 (`+`, Plan/Fast, model, permissions, Main Agent) | B, branch |
| Controls in Antigravity | 1 model selector, Turbo, microphone, send | B (screenshot) |
| Themes | 12 | A, B |
| Verticals | 12 | A, B |
| Skills, MCP, plugins, rules shown in the conversation home | 38, 4, 14, 0, behind the "Suggested prompts and customization" fold | B, branch |
| Rust tests (swarm-engine / control-plane) | 30 / 54 on `main`; 55 after the branch-prefix test | A |
| Vitest command-center | 90 in 14 files (87 in 13 before the CLI-choice test) | A |
| Open issues | #23 (epic), #19, #17 | A |

The 00:13 screenshots are stale. They show "Blocked", "Reconnecting", the local path and "AAA body
contrast"; #46 and #51 fixed them. They also show "Ask edits" as a mode and "Ready" on the CLI rows;
the code has permissions as a separate axis and says "Installed · sign-in unverified". Rebuild with
`scripts/install-desktop.sh` before any screenshot comparison.

## 3. Ablation of the interface

Verdicts: **Keep**, **Merge**, **Move**, **Out of the first screen**, **Already done**.

| Component | If removed | Antigravity | Reading verdict | Proof |
|---|---|---|---|---|
| Brain as the home | The conversation becomes the first screen, as the owner asked | The first screen is a conversation | Replaced by the Orchestrator chat on the branch; the Brain stays as its memory (decision 0013) | A, branch |
| Home greeting, subtitle, context chips (host, project, worktree) | The chat is still usable; only context is lost | Greeting, composer, compact context | Keep the greeting and one chip line; no cards on the first screen | branch |
| 3 suggested prompts | No flow breaks | Absent | Moved behind a fold, one click away | branch |
| "38 skills · 4 MCP · 14 plugins · 0 rules" row | No flow breaks | Absent | Moved with the prompts, behind the same fold | branch |
| "Plan"/"Fast" and "Ask edits" | The mode or the permissions become implicit | One "Turbo" mode | Not merged: they are two axes. Plan/Fast is the mode, Ask edits is a permission level | A, B |
| "Auto (Bench)" | The model and the routing disappear | One model selector | Already a single model selector; Auto is its first entry | A, B |
| "Backend Engineering" (vertical) | The specialist agent cannot be chosen | "Main Agent" in the model menu | Renamed "Main Agent"; the 12 verticals are the selectable agents. The Orchestrator as the default identity is still open | A, branch |
| "Stack (57)" | Skills, MCP and plugins lose their shortcut | In the "+" menu | Moved into the "+" menu as "Context Stack (57)" | branch |
| CLI popover with 24 rows | The CLI cannot be changed | One model list, unavailable entries greyed with the reason | Show installed only; the rest under "Other CLIs", disabled with the reason. On the branch | A, branch |
| "Ready" on CLI rows | Availability is lost | Explicit state ("Paid Pro") | Already "Installed", never "Ready": the probe proves the binary, not the sign-in | A, B |
| Sidebar project box | Project navigation is lost | Pinned / Projects / Conversations, collapsible | Already collapsible, with Pinned | A, B |
| Title bar | No flow breaks | Integrated bar with menu and window controls | Already present (`KeplerTopBar`) | A, B |
| Settings: 4 tabs | Configuration is lost | Not shown | Keep: Appearance, Models & Keys, Team & Governance, Runtime | A, B |
| Settings: 12-theme grid | Personalisation is lost | Not shown | Keep; compact previews landed in #21 | A |
| Plugins: grid with a detail sheet | The actions are lost | Sidebar entry | Already a grid with a Details button and a detail sheet; the three-dot menu is not in the current code | A, B |
| SSE status: phase, attempt, last error | A broken stream has no reason | Not shown | Already shown in the runtime diagnostics (PR #51) | A |

## 4. Ablation of the backend

| Component | If removed | Reading verdict | Proof |
|---|---|---|---|
| Order validator (`orders.rs`, D2) | A worker receives an ambiguous mandate | Keep: the entry gate | A |
| Dispatch into isolated worktrees (D3) | The control plane records tasks and runs nothing (G-0) | Keep | A |
| Supervision: silence, time cap, model chain, fencing (D4) | A silent or stuck worker blocks the run | Keep | A |
| Read-only review before `done` (D5) | `done` depends on the worker's word | Keep; `KEPLER_REVIEW_MODEL` now separates the reviewer in practice | A, B |
| Cost meter and thresholds (D6) | No spending limit | Keep, but `config/prices.yaml` is empty: cost is "unknown" and the floor cannot block an unknown price | A |
| Orchestrator console as a page (`#/runs/:id/orchestrator`, D7) | No interface to give orders | Keep until the chat absorbs it | A |
| `RULES.md` before every mandate | Workers lose the shared rules | Keep | A |
| Approval reason (`approval_reason`) | The owner does not know why they are asked | Keep | A |
| Two dispatchers: `herdrRouter.ts` (desktop, Node) and `swarm-engine` (Rust) | One dispatcher is one source of truth | Converge on the Rust dispatcher (design decision 1); keep the desktop path until the chat works | A |
| 13 CLI profiles without a model flag | The model cannot be chosen for those CLIs | Keep, marked "own model picker" and kept out of the main model list | A, B |
| Brain as the first view (PR #52) | Plans and sessions lose their front door | Replaced by 0013: the Orchestrator chat is the home, the Brain is its memory | A |

### Measured: E10, the first real dispatch

A real order through the Rust control plane found two defects that the fake-worker tests could not:

1. **Open stdin.** `opencode run` and `codex exec` read stdin until EOF before they start. The
   runtime kept the pipe open, the worker wrote nothing, and the silence watchdog killed it after
   120 s. Fixed with `close_stdin` in `ExecutionPolicy` (true for swarm workers and automations,
   false for interactive sessions).
2. **Flat branch names.** A second run reused `work/task-<name>` and failed on `git worktree add`
   before the worker started. Fixed by scoping branches to the run: `work/<run>/task-<name>` and
   `review/<run>/review-<name>`.

After both fixes, run `fff14ee3-5cd5-4c61-b228-d6d44a43961c`, task
`79ca52ac-6ddb-4257-9d55-531287be36b0`:

- worker: `opencode/opencode/nemotron-3.5-lightning-free`, exit 0;
- commit `d0d1e6631ed46b4c88c69cdc5fab14af712fed28`;
- evidence: `test -f e10-run9.txt && grep -qx hello e10-run9.txt`, exit 0, `passed: true`;
- review: `claude_code/sonnet`, verdict `ok`;
- task `done`, run `done`.

One correction to the order format: a model line is `<runtime>/<model>` and OpenCode needs a
provider in the model id, so the order reads `opencode/opencode/<model>`. The first segment is the
runtime, the rest is passed to `opencode run -m` unchanged.

## 5. Local measurement protocol

Every row runs the same batch with the component on and off. Reference batch: 10 valid orders, 3
ambiguous orders (with "consider" or without a CHECK), 1 order outside the file perimeter, 1 silent
worker, 1 worker that claims success with a wrong change.

| ID | Component off | Measure | If it matters, you see... | Result |
|---|---|---|---|---|
| E1 | Validator | Ambiguous orders that reach a worker | more than 0 with it off | - |
| E2 | Worktree isolation | Files changed outside the perimeter | more than 0 with it off | - |
| E3 | Silence watchdog | Run duration with a mute worker | approaches the process limit | - |
| E4 | Read-only review | Tasks marked `done` with a wrong change | 1 of 1 with the review off | - |
| E5 | Model chain | Tasks completed after the first model fails | 0 with the chain off | - |
| E6 | Prices (`prices.yaml`) | Reported run cost | "unknown" instead of a number | - |
| E7 | Installed CLIs only in the popover | Rows shown; selection errors | 24 rows against 10 installed | 10 + 14 disabled; no selection error (branch) |
| E8 | Compact Composer bar | Visible controls; clicks to send the first message | 5 to 3 or fewer controls | 5 controls (branch) |
| E9 | First chat with the Orchestrator | Actions from open to first message sent | 1 (type and send) | 1, with the home on the conversation (branch) |
| E10 | Real dispatch with a real CLI | Outcome of the first batch from the console | first real datum (today only fake workers) | `done` with evidence and review `ok` (branch) |

Acceptance criteria: E1, E2, E4 exactly 0 with the components on; E9 one action; E10 at least one
task `done` with evidence and review `ok`. E10 now passes; E1-E6 and E9 still have no measurement.

## 6. Risks

| Risk | Mitigation |
|---|---|
| Reference screenshots are from an old build | Rebuild and retake the five screenshots before every comparison |
| A real dispatch leaves branches and worktrees behind | Scoped branch names; `cleanup_worktrees` is still false, clean by hand |
| Costs cannot be computed while `prices.yaml` is empty | Add prices from the providers' own pages; invent none |
| The reviewer uses the worker's CLI by default | Set `KEPLER_REVIEW_MODEL`; the E10 run used `claude/sonnet` |
| Two dispatchers in conflict | Written decision and one path for the chat (0013) |
| #17 and #19 are open without a browser proof | Browser pass on the seven viewports and the plugin detail sheet |
| Open stdin on a one-shot CLI | `close_stdin` is true for swarm workers and automations; the regression test uses `cat` |

## 7. Proposed result

1. Decision 0013 is written: the Orchestrator chat is the home, the Brain is its memory.
2. E10 is executed: the chain owner -> Orchestrator -> worker holds with a real CLI.
3. The Orchestrator chat must still absorb the D7 console (planner, streaming, orders).
4. The home and Composer changes of section 3 are applied; the Main Agent default identity is open.
5. Run E1-E6 and E9 on the rebuilt app; E7 and E8 already have a reading.

## 8. What was not verified

- E1-E6 and E9 have not been run.
- The 12 themes were not checked one by one in the rebuilt app.
- The CI of #52 is green; the post-merge run of #51 on `main` was red on one flaky `captainWindow`
  timeout, and the same job passed in #52.
- The "Oh My Posh Agent" name for the `omp` binary is still doubtful: the binary is not installed
  here, so the name cannot be checked.
