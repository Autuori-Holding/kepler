# 0010: A command is a skill, not a table in the app

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

Antigravity's swarm is invoked as `/swarm`, and a search of `app.asar` for that string finds nothing:
the command is not a hardcoded table in the shell. It is a skill whose front matter carries
`disable-model-invocation: true`, which tells the model not to reach for it and tells the shell to
offer it as something the person types.

Kepler's `crates/skills-engine` parsed a `SKILL.md` into name, description, version and body, but
dropped every other front-matter field, so an imported command would have become a skill the model
could load on its own. That is the opposite of a command.

## Decision

1. `SkillRecord` gains `model_invocable: bool`, `true` unless the front matter says
   `disable-model-invocation: true` (or `1`). The flag travels with the record into the control
   plane, so a skill imported from an origin catalogue keeps the distinction.
2. Storage gets the column, not a second table: `skills_registry.model_invocable` in migration
   `0014`, default `true`, so every row written before today keeps its meaning.
3. A command remains a skill: same body, same review, same permissions. What changes is who may start
   it. No list of commands is maintained anywhere else in the app.

## Evidence

- `parse_skill_markdown` reads the flag; the existing parse test asserts a skill without it stays
  model-invocable, and a new test asserts `disable-model-invocation: true` yields
  `model_invocable == false` (`cargo test -p kepler-skills-engine`).
- The control plane writes and reads the column in `upsert_skill`, `list_records` and `to_dto`;
  `cargo check --workspace` and `cargo clippy --workspace --all-targets -- -D warnings` are clean.

## Consequences

- What is still missing is the last metre: the desktop does not yet offer enabled non-invocable
  skills as slash commands in the composer. The model side is settled, the surface is not.
- Because the flag is stored per record, the surface can be built later without a data migration.
- A skill that says it cannot be model-invoked is never silently loaded by a turn, even if it is
  enabled: the review UI can show the field and the model path can filter on it.
