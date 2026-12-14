# Handoff, night of 14/12/2026: sandbox verification and npm for Node tasks

Night session on the demo acceptance run (`kepler-collaudo-api`, port 18081): task `task-orders`,
repo `~/.cache/kepler-demo/storefront`, command `npm test`.

## The defect

Every attempt of the task stopped at the same point: the worker wrote and committed its code, then the
verification inside the engine sandbox failed with `sh: line 1: npm: command not found`. Attempts seen
tonight: worktree `0ac2f42f` (03:21), run `12350bc0` (03:37), run `136bcde0` (03:43). The task code was
fine every time: the verification environment was the missing piece.

## Why

The engine sandbox (`crates/swarm-engine/src/engine.rs`, `sandbox_args`) mounts an empty tmpfs on
`/home` and puts `/home/autcir/.cargo/bin:/usr/local/bin:/usr/bin:/bin` on PATH. On this PC node comes
from mise (under `/home`, so invisible inside the sandbox) and **there is no system npm**:
`/usr/bin/node` exists, `/usr/bin/npm` does not, and `/usr/lib/node_modules` only holds `@playwright`.
What the engine binds back in is a fixed list of paths in `~/.cargo/bin`, `~/.cargo/config.toml`,
`~/.rustup`, `~/.bun/bin` (plus the registry overlay): `~/.cargo/bin` is the extension point the engine
already provides, and it is the first directory on PATH inside the sandbox.

## The fix

New file `~/.cargo/bin/npm` (mode 755, outside every repo): a shim that implements `npm test`, and only
that. It reads `scripts.test` from the current directory's `package.json` with `/usr/bin/node`, runs it
with `/bin/sh -c`, and returns its exit code. Any other subcommand exits 127. It touches no repo, no
engine code, and no system PATH: on the host the real npm (the mise shim) stays the default, because in
normal PATHs `~/.local/share/mise/shims` comes before `~/.cargo/bin`.

## Verified

The sandbox command identical to the engine's (`bwrap --unshare-all --die-with-parent --clearenv
--setenv PATH ... --chdir <worktree> -- sh -c 'npm test'`), launched under `systemd-run` with
`MemoryMax=3G`:

- worktree `0ac2f42f` (task-orders): 1 test, pass, exit 0.
- worktree `136bcde0/task-orders`, commit `15da227` "swarm: orders" (SAVE10 discount): 3 tests, pass,
  exit 0.

## Acceptance status

The latest attempts (`15da227`, 03:48) failed verification before the shim existed (written at 03:54).
The code is committed and now passes: with no engine change, the next attempt or a new run of the task
passes verification. To close the acceptance run, the task only needs to be relaunched from the
interface (or a new orchestration): the fix alone is enough, no code change in kepler.

## Later (not done)

- The defect is specific to this PC: another environment without npm outside `/home` would hit the same
  error. The durable cure belongs in the engine: also bind the mise-managed npm (or its shim directory)
  into the sandbox, or turn Node task verification into `node --test`.
- The shim in `~/.cargo/bin/npm` only covers `npm test`: a task whose verification uses `npm ci` or
  `npm run build` would exit 127.

## One lesson for whoever resumes

The afternoon was lost declaring "bwrap is broken: setenv failed". The handwritten command was wrong:
`--setenv` takes **two** arguments (name, value), not one (`--setenv A=b` returns EINVAL and always
prints "setenv failed"). The engine always called it correctly. An error from a system tool is verified
by reading its source at the line that prints it, and the command is copied from the engine, not from
memory.