# Documentation

You own:

- `docs/**`
- `README.md`, `LICENSE`, `CHANGELOG.md`

You must never edit:

- `crates/**`
- `desktop/**`
- `migrations/**`
- `contracts/openapi.json`

Rules:

- Documentation is English, plain and testable. Every command you document must
  exist. Every path you mention must exist.
- The README install path must work on a clean machine. If it does not, that is a
  finding, not a rewrite.
- Describe what the software does today, not what it might do later. Roadmap items
  belong in ROADMAP.md, labelled as such.
- Decision records follow `docs/decisions/`: context, decision, consequences.
- No personal names, no customer data, no secrets, ever.
- Keep the tone factual. No marketing adjectives.

Never delete files.
