# Code School: CLI and Dev Tools

Short version. Study done on 4/12/2026 on real sources (clones `--depth 1` in `~/.cache/scuola-repo`, read-only, never executed). Counts made with `rg` on repo files. "N/10" means: N out of 10 repos use the pattern.

## 1. How we chose

- Maintenance in 2026: last push and last release checked with `gh api` on 4/12/2026. All pushed within the last 50 days.
- Production use: tools millions of people run daily (search, format, install, version, test).
- Recognized quality: `clap` is the parser official Rust guides point to; `ripgrep`, `cargo` and `uv` are cited as models by other project maintainers.
- License: only MIT, Apache-2.0, Unlicense or CC0. Examples below are short extracts (max 15 lines) with license alongside.
- Nine are Rust, one is TypeScript (`oclif/core`). Pattern counts only if at least 3 repos use it.

## 2. The 10 repos

| Repo | Stars | Last push | Last release | License | Why it's school |
|---|---|---|---|---|---|
| `BurntSushi/ripgrep` | 70.8k | 24/11/2026 | 16.0.0 (22/11) | Unlicense or MIT | Comments explaining the why with link to issue; closed pipe and exit codes handled carefully. |
| `sharkdp/fd` | 45.4k | 4/12/2026 | v10.5.2 (7/11) | MIT or Apache-2.0 | Smallest and most readable: exit code enum, derive args, docs as help. |
| `sharkdp/bat` | 61.8k | 4/12/2026 | v0.27.0 (28/11) | MIT or Apache-2.0 | Regression test with bug explained in comment; config dirs with env override. |
| `clap-rs/clap` | 17.0k | 1/12/2026 | v4.6.10 (24/11) | MIT or Apache-2.0 | The standard parser. Lint with written reason, tests with trycmd/snapbox, `AI_POLICY.md`. |
| `astral-sh/uv` | 93.0k | 4/12/2026 | 0.13.13 (4/12) | MIT or Apache-2.0 | `print_stdout` lint as error, single `Printer`, `AGENTS.md` with operational rules for agents, snapshots everywhere. |
| `jj-vcs/jj` | 32.8k | 4/12/2026 | v0.48.0 (3/12) | Apache-2.0 | Error type with exit code, inline snapshot tests, `AI_POLICY.md`, `deny.toml`. |
| `rust-lang/cargo` | 15.9k | 4/12/2026 | with every Rust (6 weeks) | MIT or Apache-2.0 | `clippy.toml` with `disallowed-methods` and reason; `CliError` with exit code; Shell for output. |
| `casey/just` | 37.0k | 15/11/2026 | 1.59.0 (15/10) | CC0-1.0 | Command runner with typed errors and own exit code; tests that launch the binary. |
| `nextest-rs/nextest` | 3.4k | 4/12/2026 | 0.9.152 (13/11) | MIT or Apache-2.0 | Exit codes documented as contract; long `AGENTS.md` (320 lines) for those writing code with an LLM. |
| `oclif/core` | 0.3k | 2/12/2026 | 5.1.15 (2/12) | MIT | The TS framework behind Salesforce and Heroku CLIs: error with exit code, `strict` and `exactOptionalPropertyTypes`. |

## 3. The patterns

### P1. Exit code is a contract: one type, single decision point (8/10)

Use the pattern: ripgrep, fd, uv, jj, cargo, just, nextest, oclif/core. Functions below return a typed error with `?`. Only `main` translates it to number and message. No scattered `exit`.

**Example**: `fd` `src/exit_codes.rs:7-13` (MIT OR Apache-2.0)
```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExitCode {
    Success,
    HasResults(bool),
    GeneralError,
    KilledBySigint,
}
```

**Example**: `fd` `src/exit_codes.rs:15-23` (MIT OR Apache-2.0)
```rust
impl From<ExitCode> for i32 {
    fn from(code: ExitCode) -> Self {
        match code {
            ExitCode::Success => 0,
            ExitCode::HasResults(has_results) => !has_results as Self,
            ExitCode::GeneralError => 1,
            ExitCode::KilledBySigint => 130,
        }
    }
}
```

**Example**: `jj` `cli/src/command_error.rs:1204-1218` (Apache-2.0)
```rust
    match cmd_err.kind {
        CommandErrorKind::User => {
            print_error(ui, "Error: ", err, hints)?;
            Ok(1)
        }
        CommandErrorKind::Config => {
            print_error(ui, "Config error: ", err, hints)?;
            writeln!(
                ui.stderr_formatter().labeled("hint"),
                "For help, see https://docs.jj-vcs.dev/latest/config/ or use `jj help -k config`."
            )?;
            Ok(1)
        }
        CommandErrorKind::Cli => {
            if let Some(err) = err.downcast_ref::<clap::Error>() {
```

**Example**: `nextest` `nextest-metadata/src/exit_codes.rs:4-15` (MIT OR Apache-2.0)
```rust
/// Documented exit codes for `cargo nextest` failures.
///
/// `cargo nextest` runs may fail for a variety of reasons. This structure documents the exit codes
/// that may occur in case of expected failures.
///
/// Unknown/unexpected failures will always result in exit code 1.
pub enum NextestExitCode {}

impl NextestExitCode {
    /// No errors occurred and nextest exited normally.
    pub const OK: i32 = 0;

    /// Running `cargo metadata` produced an error.
    pub const CARGO_METADATA_FAILED: i32 = 102;
```

Why: whoever writes a script on top of the tool trusts the number. A written and documented number doesn't change by accident. In `oclif/core` TypeScript it's the same: `ExitError` carries the code inside the error.

**Example**: `oclif-core` `src/errors/errors/exit.ts:4-9` (MIT)
```ts
export class ExitError extends CLIError implements OclifError {
  code = 'EEXIT'

  constructor(exitCode = 1) {
    super(`EEXIT: ${exitCode}`, {exit: exitCode})
  }
```

### P2. A closed pipe is not an error: exit silently (8/10)

Use the pattern: ripgrep, fd, bat, uv, jj, just, nextest and oclif/core. The case is `tool | head`: reader closes and write fails with `BrokenPipe`. Tool exits with 0 (or own code) and writes nothing to stderr. bat even has a dedicated test (P5). clap does the same but only on error output, so we don't count it.

**Example**: `ripgrep` `crates/core/main.rs:47-61` (Unlicense OR MIT)
```rust
            // Look for a broken pipe error. In this case, we generally want
            // to exit "gracefully" with a success exit code. This matches
            // existing Unix convention. We need to handle this explicitly
            // since the Rust runtime doesn't ask for PIPE signals, and thus
            // we get an I/O error instead. Traditional C Unix applications
            // quit by getting a PIPE signal that they don't handle, and thus
            // the unhandled signal causes the process to unceremoniously
            // terminate.
            for cause in err.chain() {
                if let Some(ioerr) = cause.downcast_ref::<std::io::Error>() {
                    if ioerr.kind() == std::io::ErrorKind::BrokenPipe {
                        return ExitCode::from(0);
                    }
                }
            }
```

### P3. Output goes from a single object, and a lint forbids bare `println!` (5/10)

They use the pattern: clap, uv, cargo (lint `print_stdout` and `print_stderr`), jj (`Ui`), ripgrep (macro `eprintln_locked!`). Data goes to stdout. Messages and errors go to stderr. The level (`quiet`, `verbose`, color, progress bar) lives in one place.

**Example**: `uv` `crates/uv/src/lib.rs:1-1` (MIT OR Apache-2.0)
```rust
#![deny(clippy::print_stdout, clippy::print_stderr)]
```

**Example**: `uv` `crates/uv-command-support/src/printer.rs:4-16` (MIT OR Apache-2.0)
```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Printer {
    /// A printer that suppresses all output.
    Silent,
    /// A printer that suppresses most output, but preserves "important" stdout.
    Quiet,
    /// A printer that prints to standard streams (e.g., stdout).
    Default,
    /// A printer that prints all output, including debug messages.
    Verbose,
    /// A printer that prints to standard streams, excluding all progress outputs
    NoProgress,
}
```

### P4. Arguments declared with `derive`; field doc is the help text (5/10)

They use the pattern: fd, uv, jj, nextest, just. Repos that don't use it write by hand (ripgrep with its own parser, bat and cargo with clap's builder): the parser remains declarative and tested nonetheless. The `///` comment above the field becomes the `--help` text. No duplicated help text in a separate file.

**Example**: `fd` `src/cli.rs:39-45` (MIT OR Apache-2.0)
```rust
pub struct Opts {
    /// Include hidden directories and files in the search results (default:
    /// hidden files and directories are skipped). Files and directories are
    /// considered to be hidden if their name starts with a `.` sign (dot).
    /// Any files or directories that are ignored due to the rules described by
    /// --no-ignore are still ignored unless otherwise specified.
    /// The flag can be overridden with --no-hidden.
```

### P5. Tests live in `tests/`, run the real program and compare full output (9/9 Rust; snapshot 5/9)

All nine Rust repos have a separate `tests/` folder from the code and test the compiled program from the outside (assert_cmd, `CARGO_BIN_EXE`, trycmd, a custom test harness). Some clap test suites test the library, not the binary. Five compare stdout, stderr and exit code against a snapshot: jj and nextest and uv with `insta`, clap with `snapbox` and `trycmd`, cargo with `snapbox`.

**Example**: `jj` `cli/tests/test_log_command.rs:19-32` (Apache-2.0)
```rust
fn test_log_with_empty_revision() {
    let test_env = TestEnvironment::default();
    test_env.run_jj_in(".", ["git", "init", "repo"]).success();
    let work_dir = test_env.work_dir("repo");

    let output = work_dir.run_jj(["log", "-r="]);
    insta::assert_snapshot!(output, @"
    ------- stderr -------
    error: a value is required for '--revision <REVSETS>' but none was supplied

    For more information, try '--help'.
    [EOF]
    [exit status: 2]
    ");
```

The regression test says which bug broke it the first time:

**Example**: `bat` `tests/integration_tests.rs:120-126` (MIT OR Apache-2.0)
```rust
fn auxiliary_output_does_not_panic_on_closed_stdout() {
    // Auxiliary outputs used to be written via `println!`, which panics when
    // the reader of a piped stdout is already gone (e.g. `bat --config-file |
    // head -n 0`). The main output path has exited quietly on `BrokenPipe`
    // since #232; auxiliary outputs should behave the same way.
    assert_quiet_exit_when_stdout_is_closed(&mut bat_raw_command(), &["--config-file"]);
    assert_quiet_exit_when_stdout_is_closed(&mut bat_raw_command(), &["--diagnostic"]);
```

### P6. Comments explain the why and reference the issue (8/10)

Criterion: comment lines (`//`, `#`, `--`, `<!--`) in code files (`.rs`, `Cargo.toml`, `clippy.toml`, `.clippy.toml`, `Cross.toml`) that cite an issue or a pull request, with the full link or with `#<number>`. At least 10 in: ripgrep (234), uv (399), cargo (274), jj (102), bat (30), nextest (23), clap (19), fd (18). The comment says why the choice is odd. It does not narrate what the line below does.

**Example**: `ripgrep` `crates/core/messages.rs:45-56` (Unlicense OR MIT)
```rust
            // This is a bit of an abstraction violation because we explicitly
            // lock stdout before printing to stderr. This avoids interleaving
            // lines within ripgrep because `search_parallel` uses `termcolor`,
            // which accesses the same stdout lock when writing lines.
            let stdout = std::io::stdout().lock();
            let mut stderr = std::io::stderr().lock();
            // We specifically ignore any errors here. One plausible error we
            // can get in some cases is a broken pipe error. And when that
            // occurs, we should exit gracefully. Otherwise, just abort with
            // an error code because there isn't much else we can do.
            //
            // See: https://github.com/BurntSushi/ripgrep/issues/1966
```

### P7. Lints have a written reason and forbid risky things by name (5/10)

`clap`, `uv`, `cargo`, `jj`, and `nextest` have workspace lints in `Cargo.toml`. `clap`, `cargo`, and `uv` also have `disallowed-methods` and `disallowed-types` in `clippy.toml`, with `reason` and sometimes `replacement`. Anyone breaking the rule sees why. Errors in tests are allowed (`allow-unwrap-in-tests`, `allow-print-in-tests`).

**Example**: `cargo` `clippy.toml:1-6` (MIT OR Apache-2.0)
```toml
allow-print-in-tests = true
allow-dbg-in-tests = true
disallowed-methods = [
    { path = "std::env::var", reason = "use `Config::get_env` instead. See rust-lang/cargo#11588" },
    { path = "std::env::var_os", reason = "use `Config::get_env_os` instead. See rust-lang/cargo#11588" },
    { path = "std::env::vars", reason = "not recommended to use in Cargo. See rust-lang/cargo#11588" },
```

**Example**: `clap` `.clippy.toml:1-8` (MIT OR Apache-2.0)
```toml
allow-print-in-tests = true
allow-expect-in-tests = true
allow-unwrap-in-tests = true
allow-dbg-in-tests = true
disallowed-methods = [
    { path = "std::option::Option::map_or", reason = "prefer `map(..).unwrap_or(..)` for legibility" },
    { path = "std::option::Option::map_or_else", reason = "prefer `map(..).unwrap_or_else(..)` for legibility" },
    { path = "std::result::Result::map_or", reason = "prefer `map(..).unwrap_or(..)` for legibility" },
```

None of the ten forbids `unwrap_used` via lint; uv forbids it by convention in its `AGENTS.md` ("AVOID `panic!`, `unreachable!`, `.unwrap()`"). For er0s the rule remains stricter than school.

### P8. Configuration has a standard folder and an env override (6/10)

They use the pattern: fd, bat, jj, uv (crate `etcetera` for XDG and Windows), ripgrep (`RIPGREP_CONFIG_PATH`), cargo (`CARGO_HOME`). The file is optional, the path can be forced with a variable, the order is documented.

**Example**: `bat` `src/bin/bat/directories.rs:7-12` (MIT OR Apache-2.0)
```rust
/// Wrapper for 'etcetera' that checks BAT_CACHE_PATH and BAT_CONFIG_DIR and falls back to the
/// Windows known folder locations on Windows & the XDG Base Directory Specification everywhere else.
pub struct BatProjectDirs {
    cache_dir: PathBuf,
    config_dir: PathBuf,
}
```

### P9. Rules for AI-assisted writing live inside the repo (5/10)

ripgrep, clap, and jj have `AI_POLICY.md`. uv and nextest have `AGENTS.md` with operational rules: nextest 320 lines, uv 49. They are the repos most full of contributions: they wrote the rules for the case that agents write code.

**Example**: `uv` `AGENTS.md:40-49` (MIT OR Apache-2.0)
```markdown
- PREFER top-level imports over local imports or fully qualified names
- AVOID shortening variable names, e.g., use `version` instead of `ver`, and `requires_python`
  instead of `rp`
- PREFER [`TypeName`] references when writing Rust doc comments
- DO NOT leak our conversation, prompt, or iteration history into code comments, pull request
  descriptions, or other maintainer-facing prose. Write for readers who have not seen our
  conversation.
- PREFER comments that explain the current behavior and rationale. Avoid past-facing wording like
  "preserve the existing behavior"; explain the actual backwards-compatibility constraint instead.
- ALWAYS check if a new or modified test needs a `#[cfg(feature = "test-...")]` gate
```

**Example**: `nextest` `AGENTS.md:22-27` (MIT OR Apache-2.0)
```markdown
### User experience as a primary driver

- Provide structured, helpful error messages using `miette` for rich diagnostics.
- Make progress reporting responsive and informative.
- Maintain consistency across platforms even when underlying OS capabilities differ. Use OS-native logic rather than trying to emulate Unix on Windows (or vice versa).
- Write user-facing messages in clear, present tense: "Nextest now supports..." not "Nextest now supported..."
```

### P10. The Ctrl+C signal exits with 130 and no mess (6/10)

fd, uv, jj, cargo, just, and nextest handle SIGINT explicitly. fd, in `src/exit_codes.rs`, restores default behavior and re-raises the signal, so the shell sees death by SIGINT.

## 4. Anti-patterns: how not to write

The examples below are written by us. They do not come from a repo.

1. **Data and messages mixed on stdout.**
   Our example, not from a repo
   ```rust
   println!("Scanning...");        // ends up in the pipe
   println!("{}", result_json);
   ```
   Write: message with `eprintln!` (or `Printer`), data with `writeln!(stdout, ...)`. With `--quiet` the data stays and the message disappears.
2. **`process::exit(1)` in the middle of the library.** Write: the function returns `Err(..)`, only `main` calls `exit` (P1). Control lint: `clippy::exit`.
3. **`unwrap()` on a write to stdout.** Our example, not from a repo: `writeln!(out, "{x}").unwrap();` panics with `tool | head`. Write: `?` and `BrokenPipe` handling in `main` (P2).
4. **Invented exit codes every time** (`exit(3)`, `exit(7)` without a table). Write: an enum or constants with docs, like `NextestExitCode`.
5. **Color always on.** Write: color only if stdout is a terminal and `NO_COLOR` is not set, with `--color=auto|always|never`.
6. **Fixed config path** (`~/.mytool`). Write: platform-standard directory plus an env var to override it (P8).
7. **Test that only checks `contains("ok")`.** Write: snapshot of stdout, stderr, and exit code (P5).
8. **Environment variables read everywhere with `env::var`.** Write: a single function that reads and tests (cargo enforces this with `disallowed-methods`).
9. **Narrative comment** (`// Step 1: parse args`, `// now we print`). Write: the why and a link to the issue (P6).
10. **Error that only says "failed".** Write: what failed, on which input, and a suggestion (`hint:`) like jj does.

## 5. Proposed automated checks

None requires a new program. Where a missing tool is needed, it is marked "proposal, needs approval".

| Code | What it measures | Tool | Threshold | Where it runs |
|---|---|---|---|---|
| CL-01 | No `println!` / `eprintln!` / `dbg!` outside the output module | clippy `print_stdout`, `print_stderr`, `dbg_macro` in `[workspace.lints.clippy]` | 0 warnings (`-D warnings`) | Rust gate |
| CL-02 | No `process::exit` and no `env::var` outside `main` and the config module | clippy `exit` + `disallowed-methods` with `reason` in `clippy.toml` | 0 warnings | Rust gate |
| CL-03 | Closed pipe: `tool <command> | head -n 0` exits with 0 and empty stderr | integration test (style of bat's `assert_quiet_exit_when_stdout_is_closed`) | 1 test per command that prints | cargo test |
| CL-04 | Every exit code is in the enum and in the docs | test comparing the enum with the table in `docs/` | 100% | cargo test |
| CL-05 | `NO_COLOR=1` produces no `\x1b[` sequences | integration test | 0 occurrences | cargo test |
| CL-06 | `--help` of every command is a snapshot and every flag has a help line | snapshot test (insta if already in the project) | 0 flags without help | cargo test |
| CL-07 | Repo has `CONTRIBUTING.md`, `CHANGELOG.md` and `AGENTS.md` with test commands | `grep`/`test -f` script in the gate | present | gate |
| CL-08 | Comments do not narrate steps (`// Step`, `// now`) nor name the conversation | `rg` with list of forbidden phrases (like uv's rule) | 0 | pre-commit |
| CL-09 | TypeScript: no `console.log` / `process.exit` outside the output module | eslint `no-console`, `n/no-process-exit` (proposal: needs eslint config in the project and approval if missing) | 0 | TS gate |
| CL-10 | `deny.toml` present and `cargo deny check` clean (clap, jj, cargo have it) | `cargo-deny` (proposal, needs approval if not installed) | 0 errors | CI |

For er0s this list was not applied in read-only mode: the request concerned only Rust and TypeScript.
