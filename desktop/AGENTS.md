# Working on Kepler

Start at the mission's recorded commit. Read README.md and the relevant code, tests, lockfile and CI workflow. For decisions that span the desktop, server or Convex backend, read the matching document under docs/architecture/.

- Desktop and browser: follow src/main, src/preload, src/shared and src/renderer/src/command-center. Check Electron's security and WebContentsView docs against the locked Electron version.
- API and data: follow src/server/api.ts, the feature router, store or Convex schema, and callers. Check Express, TypeScript and Convex docs for the versions used.
- Agent execution: check the installed Herdr version and its CLI help. Compare it with https://herdr.dev/tui/docs/cli-reference/. Record the native pane ID, acknowledgement, observed result and shutdown.
- QA and review: record the base SHA, changed files, commands and exit codes. A terminal claim that tests passed is a lead to verify. For UI changes exercise the real app and record the observed behavior.
- Packaging and releases: read .github/workflows and docs/releasing.md. Leave pushes, PR publication, merge and deployment to the person reviewing the mission.

Typical local checks are `pnpm typecheck`, `pnpm test` and `pnpm build:electron`. Start with a focused Vitest run, and compare any suite failures with the mission baseline.

Use a workspace-write agent confined to the mission checkout for edits. Choose repository and issue lookups in read-only mode when enabling GitHub MCP. Keep credentials and temporary browser access configuration out of the repo, terminal evidence and patches. See docs/vdo-team.md for the pilot and the team's evidence requirements.
