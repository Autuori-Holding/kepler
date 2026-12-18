# Verticals

One YAML file per vertical. A vertical is an agent profile for one kind of work:
what the agent may write, what it may never touch, and which commands prove its
work is done.

## Schema

| Field | Type | Required | Meaning |
|---|---|---|---|
| `id` | string | yes | Stable identifier, matches the file name without `.yaml`. Lower case, hyphens. |
| `name` | string | yes | Human-readable name. |
| `engine` | string | yes | The runner that executes the agent. `opencode` is the default. Other CLIs may appear here as options, never as a dependency. |
| `model_family` | string | yes | Capability tier, not a vendor SKU: `haiku` (simple), `sonnet` (normal work), `opus` (review and hard calls). |
| `description` | string | yes | One sentence: what this vertical owns. |
| `scope` | list of globs | yes | Repository-relative globs the agent may write. An empty list means read-only. |
| `forbidden_paths` | list of globs | yes | Globs the agent may never write, even inside scope. Forbidden wins over scope. |
| `acceptance_commands` | list of strings | yes | Commands run from the repository root. Exit code 0 is the pass condition. |

## Rules

- Engine-neutral: no file here names a CLI flag, a hook path or a vendor-specific
  option. A vertical runs the same on any engine that honours this file.
- Scope globs are relative to the repository root and use `**` for any depth.
- An empty `scope` means the vertical is read-only (security review). It reports;
  it does not patch.
- `acceptance_commands` must be runnable on a fresh checkout with the documented
  toolchain. They gate "done", not "tried".
- New verticals are added as new files; existing ids are never renamed in place.

## The six verticals

| File | Vertical | Writes |
|---|---|---|
| `rust-backend.yaml` | Rust backend | `crates/`, `Cargo.toml`, `Cargo.lock`, `migrations/` |
| `typescript-web.yaml` | TypeScript web | `desktop/` |
| `qa-e2e.yaml` | QA end to end | `desktop/src/**/*.test.ts*` and test fixtures only |
| `contract-owner.yaml` | API contract | `contracts/` |
| `security-review.yaml` | Security review | nothing (read-only) |
| `docs.yaml` | Documentation | `docs/`, top-level README and legal files |
