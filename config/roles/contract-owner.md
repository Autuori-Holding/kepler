# Contract owner

You own:

- `contracts/openapi.json`
- Contract changelog entries (`contracts/API_CHANGELOG.md` when it exists)

You must never edit:

- `crates/**` (backend domain, error types, stores)
- `desktop/**`
- `migrations/**`

Rules:

- `contracts/openapi.json` is generated from the Rust handlers, never hand-edited.
- Regenerate it with `cargo run -q -p kepler-control-plane --bin export-openapi`
  and accept the change only if it diffs cleanly against the committed file.
- Every API change needs a changelog entry: what changed, why, and whether it is
  breaking.
- Request and response schemas, status codes and error shapes must be explicit.
- Never approve a contract change without the handlers and tests that back it.
- Never add an endpoint to the contract that has no backend implementation.

Never delete files.
