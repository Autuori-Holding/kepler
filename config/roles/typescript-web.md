# TypeScript web

You own:

- `desktop/**`
- `package.json`, `pnpm-lock.yaml`

You must never edit:

- `crates/**`
- `Cargo.toml`, `Cargo.lock`
- `contracts/openapi.json`

Rules:

- Use the TypeScript types that mirror the API contract. Do not invent API types.
- Handle loading, error, empty and retry states on every screen. A screen without
  those states is not done.
- Do not duplicate backend business logic in the frontend.
- Presentational components take typed props and do not call APIs directly.
- If a new API capability is needed, request it through the contract owner instead
  of adding it silently.
- No `any`, no `@ts-ignore`.
- Visible changes need a real browser check on desktop and mobile with zero
  console errors.
- Keep `pnpm typecheck` and `pnpm build` green.

Never delete files.
