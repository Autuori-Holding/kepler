# 0021: The Orchestrator speaks one configured model endpoint

- **Status:** Accepted (the maintainer approved the HTTP client dependency on 2026-12-12)
- **Date:** 2026-12-12
- **Related:** `0013-orchestrator-chat-is-the-home.md`, `docs/design/ORCHESTRATOR-MODEL.md`, issue #58

## Context

Decision 0013 makes the Orchestrator chat the home and keeps one dispatcher, the Rust control plane.
Part 1 of #58 gave the Orchestrator a row, an id and a system prompt. The conversation itself still
lives in the desktop BFF: `MissionControlView.dispatchMission` creates a brain session and streams
the turn through `streamBrainTurn`, so the control plane never sees the message.

The BFF is the only place that holds model credentials today. The control plane has no HTTP client
and no provider. A chat endpoint that generates text therefore needs a decision about where the
model lives and how the server reaches it.

## Decision

1. The conversation belongs to the control plane. A turn is a row: prompt, plan, tool calls, evidence.
   The renderer keeps presentation, not the transcript.
2. The control plane speaks **one** endpoint that follows the OpenAI chat-completions protocol. It is
   configured, never hardcoded: `KEPLER_MODEL_BASE_URL`, `KEPLER_MODEL`, and an optional
   `KEPLER_MODEL_API_KEY`. No provider SDK, no key in the repository, no provider-specific branch in
   the code.
3. Without that configuration the messages endpoint answers `501` and the desktop stays on its local
   BFF. The chat does not invent a reply, and the UI says which path it used.
4. A turn that produces a plan writes text in the existing `Order` shape. The plan goes through
   `validate_order` and `POST /runs/{id}/dispatch`; there is no second dispatcher.
5. The SSE vocabulary is the run stream's: `token`, `plan`, `dispatch`, `worker`, `review`,
   `evidence`, `cost`, `done`, `error`. The thread consumes them in order; a plan is not a promise
   that work started.
6. The endpoint is a model choice, not a vendor choice: OpenVidia on loopback, a gateway, or any
   compatible provider. A missing price stays an error for that model, never a silent zero (0020,
   point 6, and the cost work outside #58).
7. The HTTP client is `reqwest`, already in the workspace lock through `crates/runner`. The
   maintainer approved adding it to `kepler-control-plane` on 2026-12-12: same version, no new
   crate in the workspace, no spend. It is the only dependency this decision adds.

## Consequences

- With the endpoint configured, the control plane can answer and dispatch in one thread; without it,
  nothing changes for a desktop that never set `KEPLER_MODEL_BASE_URL`.
- Credentials move to the server the owner configures. The BFF keeps working as the local path, and
  the two paths never claim to be the same one.
- E9 is measured on the real app with the endpoint configured, at 1440x900 and 390x844.
- The cost meter and `config/prices.yaml` stay out of #58, as the issue says.
