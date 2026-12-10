# 0011: The browser is a permissioned tool, not a default

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

Antigravity ships a browser inside the app: 22 `wcv` channels and 23 `webview` channels between
renderer and main, a capture pipeline, and a rule that agents do not get it by default (the origin's
permission is denied unless granted). Kepler already has a narrower version of the same shape:

- `desktop/src/main/workspaceBrowser.ts` hosts a real page. `enableAgent` refuses anything that is
  not a `localhost` preview, mints a 32-byte token per grant, revokes on navigation or a new grant,
  and answers only on loopback with a bearer header and no `Origin`.
- `desktop/scripts/vdo-browser-mcp.mjs` is a stdio MCP server that turns those calls into tools. The
  person copies one command line into a CLI to give that agent the browser for that preview.
- `desktop/src/server/execution/browserVerifier.ts` inspects a URL the person names: status, latency,
  title and meta, robots, headings, image hygiene. It is SSRF-guarded and read-only.

So a browser an agent can drive and a browser that checks a page are two different things, and today
only the second one is reachable from the Brain without a person wiring the first.

## Decision

1. The browser an agent can act in stays a tool granted explicitly, for one preview session, on a
   loopback page the person opened. It is never on by default and never widens to any other origin.
2. The means of granting it is the generated MCP script and its config file, not a global setting:
   the grant dies with the preview, and the file it writes is the only credential.
3. Inspection stays separate. `inspect_live_url` and the panel's verifier are read-only and do not
   become a way to drive a page.
4. Screenshots an agent takes are evidence. In a swarm they travel as a path in a board post
   (`Screenshot: <path> | <what changed>`), and the panel lists them in the Overview, so the record
   lives on the board rather than in a chat.

## Consequences

- A swarm worker does not get the browser unless the person wires the script into that CLI. That is
  the intended default: a worker with a browser is a worker that can reach the network.
- The adapters still have no field for an MCP config file, so the engine cannot wire the script for a
  worker on its own. Until it does, granting the browser is a manual step, stated as such.
- The verifier can be given a URL by anyone who can run a Brain turn; it cannot click, type or keep a
  session, which is what keeps the two roles apart.
