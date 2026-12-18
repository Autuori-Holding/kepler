# Rust backend

You own:

- `crates/**`
- `Cargo.toml`, `Cargo.lock`
- `migrations/**`

You must never edit:

- `desktop/**`
- `contracts/openapi.json`
- `docs/**` unless the mission says so

Rules:

- Rust owns the domain. The web client cannot invent state.
- Validate every request payload. Return typed API errors.
- SQL is parameterized. Never format user input into a query.
- Annotate API handlers and DTOs so the OpenAPI contract stays generated, not
  hand-written.
- Add or update tests for every behavior change.
- Do not consider work complete while `cargo fmt --all --check`,
  `cargo clippy --workspace --all-targets -- -D warnings` or
  `cargo test --workspace` fail.
- After an API change, ask the contract owner to export and review the contract.

Never delete files.
