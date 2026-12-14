# Code School: Rust Backend

Ten Rust repos read line-by-line on 4/12/2026. From them come the rules an agent follows when writing Rust in Kepler and er0s. The operational rules in English live in `skills/scuola-rust-backend/SKILL.md`. The examples below are copied verbatim from permissively-licensed repos and are checked by `scripts/scuola/verifica-esempi.py`.

## 1. How We Chose

- Maintenance: last push in 2026, preferably December, and a recent release.
- Production use: servers, runtimes, or tools actually running in companies.
- Recognized quality: the code teaches others (core ecosystem libraries, official rust-lang tools) and at least three repos have written style rules in the repo.
- License: only MIT, Apache-2.0, or Unlicense, so examples can be quoted. Excluded AGPL, MPL, and mixed licenses (Meilisearch, ParadeDB, Helix).
- Diversity: three async libraries (tokio, hyper, tracing), one web framework (axum), one database driver (sqlx), one real server (qdrant), two CLI tools (ripgrep, uv), two huge rust-lang projects (rust-analyzer, cargo).

Left out of the ten for a reason: `serde` (great but almost all macros and traits, little to teach a backend), `neon` (last push August 2026), `tower` (last push June 2026), `meilisearch` and `rustls` (non-standard license in the API field).

## 2. The Ten Repos

Numbers taken with `gh api` on 4/12/2026. "Production" says why it's code that actually runs.

| Repo | Stars | Last Push | License | Production | Why It's School |
|---|---|---|---|---|---|
| `tokio-rs/tokio` | 33.9k | 4/12 | MIT | Runtime of almost every Rust backend, release 1.54.1 (10/21) | Async primitives with contract docs (`# Panics`, cancel safety) and `unsafe` always commented |
| `tokio-rs/axum` | 28.2k | 3/12 | MIT | Most widespread web framework, 0.8.9 (4/14) | `unsafe_code = "forbid"`, 45 hand-picked lint entries, private modules with curated re-exports |
| `hyperium/hyper` | 16.5k | 2/12 | MIT | HTTP under reqwest and axum, 1.13.0 (11/23) | `restriction` lints on and every exception written with the why |
| `transact-rs/sqlx` (ex launchbadge) | 17.9k | 4/12 | Apache-2.0 or MIT | Async database driver with pool, in production everywhere | Pool with commented starting values, `clippy.toml` with project rules |
| `tokio-rs/tracing` | 7.1k | 11/12 | MIT | Standard for logging and spans in Rust | 18-crate workspace, compile tests, dense docs |
| `BurntSushi/ripgrep` | 70.8k | 11/24 | Unlicense or MIT | Inside VS Code, release 16.0.0 (11/22) | Short functions, `let else`, 100% docs on public items |
| `rust-lang/rust-analyzer` | 17.0k | 4/12 | Apache-2.0 or MIT | Official LSP server, weekly release | Written style guide (`docs/book/src/contributing/style.md`) and `AGENTS.md` |
| `rust-lang/cargo` | 15.9k | 4/12 | Apache-2.0 or MIT | Official, used by every Rust project | Errors with context (`with_context`), `clippy.toml` with reasons, snapshot tests |
| `astral-sh/uv` | 93.0k | 4/12 | Apache-2.0 or MIT | Python package manager, release 0.13.13 (4/12) | ~90 small crates, error enums with `thiserror`, `AGENTS.md` written for agents |
| `qdrant/qdrant` | 35.9k | 4/12 | Apache-2.0 | Vector DB in production, release 1.20.3 (12/1) | Real server: REST and gRPC, task cancellation, ast-grep rules in CI, `CLAUDE.md` |

Honest note on method: measures made with `grep` and small Python scripts on production code (every file cut at first `#[cfg(test)]` and `tests/`, `benches/`, `examples/`, `target/`, `generated/` and files named `tests.rs` skipped). They are good estimates for comparing, not numbers to cite to third parties. The "N/10" count says in how many of the ten repos the pattern is found.

## 3. The Patterns

### P1. Lints Live in One Place, in the Workspace (9/10)

Rule: the lint list sits in `[workspace.lints]` and every crate writes `[lints] workspace = true`. You turn on the lint, you don't hunt for the file.

Who does it: tokio, axum, sqlx, tracing, rust-analyzer, cargo, uv, qdrant, hyper (in its single crate). ripgrep doesn't.

**Example**: `axum` `Cargo.toml:8-14` (MIT)

```toml
[workspace.lints.rust]
unsafe_code = "forbid"
rust_2018_idioms = { level = "warn", priority = -1 }
missing_debug_implementations = "warn"
missing_docs = "warn"
unreachable_pub = "warn"
```

Why: a new crate inherits the rules without copying them. Whoever wants to do better sees it immediately in one file.

### P2. Every Exception to a Lint Has Its Reason Written (7/10)

Rule: when you turn off a lint or forbid a function you write the why on the same line. In `clippy.toml` you use `disallowed-methods` and `disallowed-types` with `reason` or `replacement` to enforce project rules.

Who does it: axum, sqlx, rust-analyzer, cargo, uv, qdrant (6, with `disallowed-*` in `clippy.toml`) plus hyper (reason written after every `allow`).

**Example**: `cargo` `clippy.toml:3-7` (Apache-2.0 or MIT)

```toml
disallowed-methods = [
    { path = "std::env::var", reason = "use `Config::get_env` instead. See rust-lang/cargo#11588" },
    { path = "std::env::var_os", reason = "use `Config::get_env_os` instead. See rust-lang/cargo#11588" },
    { path = "std::env::vars", reason = "not recommended to use in Cargo. See rust-lang/cargo#11588" },
    { path = "std::env::vars_os", reason = "not recommended to use in Cargo. See rust-lang/cargo#11588" },
```

**Example**: `hyper` `Cargo.toml:143-147` (MIT)

```toml
cognitive_complexity = "allow" # is this ever useful?
decimal_literal_representation = "allow" # arguably more human-readable
default_numeric_fallback = "allow" # too many false positives
expect_used = "allow" # expect is self-documenting
error_impl_error = "allow" # mod::Error is a fine name
```

Why: the lint becomes a house rule the compiler enforces. The exception without a reason can't be reviewed, and in a year nobody knows why it's there.

### P3. `#[expect]` Is Preferred Over `#[allow]` (4/10)

Rule: if a lint must be turned off you use `#[expect(...)]`, which becomes an error when the exception is no longer needed.

Who does it significantly: uv (178 `expect` vs 87 `allow`), qdrant (203 vs a thousand, almost all in generated code), rust-analyzer (76), cargo (34). Two repos write it as a rule: uv's `AGENTS.md` and a qdrant ast-grep rule that errors on `allow(dead_code)`.

**Example**: `uv` `AGENTS.md:29-30` (Apache-2.0 or MIT)

```text
- ALWAYS write `SAFETY` comments following our usual style when writing `unsafe` code
- PREFER `#[expect()]` over `[allow()]` if clippy must be disabled
```

**Example**: `qdrant` `tools/ast-grep/rules/no-allow-dead-code.yml:1-9` (Apache-2.0)

```yaml
id: no-allow-dead-code
language: rust
severity: error
message: "`allow(dead_code)` instead of `expect(dead_code)`"
ignores:
  - lib/api/src/grpc/**
  - lib/edge/publish/**
  - lib/uio-grpc-client/src/generated/**
rule:
```

Why: old `allow`s don't rot. The compiler warns you when the exception is no longer needed.

### P4. Public surface is small: private modules, curated re-exports (10/10 on `pub(crate)`, 7/10 on seals)

Rule: everything starts private. Expose with `pub use` only the type the caller needs; the rest stays in `pub(crate)`. Where a trait must not be implemented outside, use a `sealed` or `private` module.

Who does it: `pub(crate)` in all 10 (from 106 uses in axum to 2425 in rust-analyzer, counted in production code). Sealed modules or traits in 7 (tokio, axum, hyper, tracing, rust-analyzer, uv, qdrant); cargo has none. The `unreachable_pub` lint is on in 6 (tokio, axum, hyper, tracing, rust-analyzer, uv).

**Example**: `hyper` `src/lib.rs:125-141` (MIT)

```rust
pub use crate::error::{Error, Result};
#[macro_use]
mod cfg;
#[macro_use]
mod trace;
pub mod body;
mod common;
mod error;
pub mod ext;
#[cfg(test)]
mod mock;
pub mod rt;
pub mod service;
pub mod upgrade;
```

Why: what isn't public can change without breaking anyone. The number of public items is also the number of promises the crate makes.

### P5. Public error is opaque: one type with private `kind` (6/10)

Rule: the library exposes `pub struct Error` with private fields. The detail lives in an internal `Kind` that can change. Callers use methods like `is_timeout()`.

Who does it: tokio, axum, hyper, ripgrep, rust-analyzer, uv (at least one `pub struct Error` with private fields in the library core). sqlx and qdrant don't (they expose the enum), tracing has no central error, and cargo uses `anyhow` and a `CliError` with public fields.

**Example**: `hyper` `src/error.rs:31-38` (MIT)

```rust
pub struct Error {
    inner: Box<ErrorImpl>,
}

struct ErrorImpl {
    kind: Kind,
    cause: Option<Cause>,
}
```

Why: changing the message or adding a variant isn't a major version bump. For an internal backend an enum is fine, but fields stay private.

### P6. Typed errors, context in the message, cause in the chain (10/10)

Rule: every boundary has a named error enum (`thiserror` or manual `impl Error`). The message says what was being done and on which object. The real cause is in `#[source]`, not pasted into the text. Where the library ends and the program begins (`main`, commands, tests) use `anyhow` with `.context()` or `.with_context()` and write «failed to `<verb>` `<path>`».

Who does it: all have named error types (derive `thiserror` in sqlx, tracing, cargo, uv, qdrant, manual `impl Error` in tokio, axum, hyper, ripgrep, rust-analyzer). `anyhow` with context in programs: ripgrep, rust-analyzer, cargo, uv, sqlx (CLI), qdrant (6/10).

**Example**: `uv` `crates/uv-cache/src/lib.rs:37-47` (Apache-2.0 or MIT)

```rust
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("Failed to initialize cache at `{}`", _0.user_display())]
    Init(PathBuf, #[source] io::Error),
    #[error("Could not make the path absolute")]
    Absolute(#[source] io::Error),
    #[error("Could not acquire lock")]
    Acquire(#[from] LockedFileError),
}
```

**Example**: `cargo` `crates/cargo-util/src/paths.rs:151-155` (Apache-2.0 or MIT)

```rust
pub fn metadata<P: AsRef<Path>>(path: P) -> Result<Metadata> {
    let path = path.as_ref();
    std::fs::metadata(path)
        .with_context(|| format!("failed to load metadata for path `{}`", path.display()))
}
```

Same idea with a lint: in qdrant `clippy.toml` forbids `std::fs::File::open` and requires `fs_err`, which puts the path in every file error. cargo (wrapper `paths`) and uv do this too (51 manifests use `fs-err`).

Why: a log that says only «No such file or directory» costs an hour. With the path it costs a minute.

### P7. `unwrap` and `panic`: no lint forbids them (0/10), two repos write the rule (2/10)

Be honest here. None of the ten enables `clippy::unwrap_used`. Hyper writes `expect_used = "allow" # expect is self-documenting`. They use little anyway: 0.1 to 6.7 `unwrap()` per 1000 lines, under 1% of lines, and the message makes the difference.

Criterion: `.rs` files outside `tests/`, `benches/`, `examples/`, `target/` and `generated/`, excluding files named `tests.rs`, cut at first `#[cfg(test)]`; occurrences of `.unwrap()` and `.expect(` per 1000 remaining lines.

| Repo | `unwrap()` per 1000 lines | `expect(` per 1000 lines |
|---|---|---|
| hyper | 0.1 | 3.1 |
| uv | 1.5 | 1.3 |
| tracing | 2.1 | 1.4 |
| qdrant | 2.6 | 0.8 |
| sqlx | 2.8 | 1.8 |
| ripgrep | 3.0 | 0.3 |
| axum | 3.1 | 0.5 |
| rust-analyzer | 3.4 | 1.0 |
| cargo | 5.3 | 1.6 |
| tokio | 6.7 | 1.2 |

Where they exist, cases are: a poisoned `Mutex` (`.lock().unwrap()`, 33 lines in tokio, 11 in qdrant), an invariant the type doesn't express, a point reached only with a bug. Two repos write the rule in black and white: uv (no `unwrap` or `panic`) and rust-analyzer (a user error doesn't panic the server).

**Example**: `uv` `AGENTS.md:22-25` (Apache-2.0 or MIT)

```text
- AVOID using `panic!`, `unreachable!`, `.unwrap()`, unsafe code, and clippy rule ignores
- PREFER patterns like `if let` to handle fallibility
- PREFER exhaustive `match` expressions without wildcard (`_`) arms over `matches!`, so new enum
  variants require explicit handling
```

**Example**: `rust-analyzer` `AGENTS.md:36-37` (Apache-2.0 or MIT)

```text
- User-provided Rust code, malformed syntax, broken builds, and proc-macro failures must not cause ordinary IDE features to panic.
- Assert invariants liberally. For impossible conditions from which the server can recover, prefer `stdx::never!` or `stdx::always!` and return a safe fallback instead of panicking.
```

For us the rule stays stricter: no `unwrap`, `expect`, or `panic` in production (already in er0s `AGENTS.md`). The lint that enforces it doesn't exist in the ten repos; we add it (RB-03).

### P8. Short functions, early return, few parameters (10/10)

Rule: the typical function fits on one screen. Exit conditions come first (`let ... else`, `return`), the happy path stays at the bottom without indentation. From three parameters up, consider a type.

Numbers on production code (estimate): median function length ranges from 5 lines (tokio, sqlx, tracing) to 8 (rust-analyzer, cargo, uv, qdrant). 89% to 98% of functions have at most 3 parameters (`self` included). Functions over 60 lines are 1.3% in tokio and 0.7% in tracing, 7.4% in rust-analyzer, 7.5% in uv, and 7.6% in cargo. `let ... else` and early return: tokio 20, axum 22, hyper 5, sqlx 25, ripgrep 67, rust-analyzer 757, cargo 226, uv 679, qdrant 809 (tracing has a different style).

The clearest written rule is in the rust-analyzer style guide: "Do use early returns", "push control flow to the caller", and for parameters "Avoid creating functions with many optional or boolean parameters. Introduce a `Config` struct instead". Tracing also raises the Clippy threshold to 8 arguments (`too-many-arguments-threshold = 8` in `clippy.toml`), and uv disables `too_many_arguments` for the whole workspace while qdrant disables it manually 162 times: there the limit doesn't exist, and indeed uv, qdrant, and cargo have more functions with 6+ parameters (3.9%, 3.3%, and 3.2%; the others stay under 1.7%).

**Example**: `ripgrep` `crates/ignore/src/gitignore.rs:749-761` (Unlicense or MIT)

```rust
fn expand_tilde(path: &str) -> String {
    let Some(rest) = path.strip_prefix('~') else {
        return path.to_string();
    };
    if !rest.is_empty() && !rest.starts_with(std::path::is_separator) {
        return path.to_string();
    }
    let home = match home_dir() {
        None => return path.to_string(),
        Some(home) => home.to_string_lossy().into_owned(),
    };
    format!("{home}{rest}")
}
```

Why: a function that fits on one screen reads and tests in isolation. Giants exist (uv has a `run` of 2072 lines, cargo a `to_real_manifest` of 622) but they are the spots maintainers themselves call debt, not the style.

### P9. Every wait has a limit and the limit has an explained default (8/10)

Rule: whoever opens connections, awaits a pool, or calls the network uses a `timeout`. The default value is written in code with the reason. Queues are bounded and the size lives in configuration (`update_queue_size` in qdrant), not inside the function.

Who does it (at least 10 `timeout` uses in production code): tokio, axum, hyper, sqlx, rust-analyzer, cargo, uv, qdrant. Not ripgrep (no network) and tracing (few uses).

**Example**: `sqlx` `sqlx-core/src/pool/options.rs:150-162` (Apache-2.0 or MIT)

```rust
// A production application will want to set a higher limit than this.
max_connections: 10,
min_connections: 0,
// Logging all acquires is opt-in
acquire_time_level: LevelFilter::Off,
// Default to warning, because an acquire timeout will be an error
acquire_slow_level: LevelFilter::Warn,
// Fast enough to catch problems (e.g. a full pool); slow enough
// to not flag typical time to add a new connection to a pool.
acquire_slow_threshold: Duration::from_secs(2),
acquire_timeout: Duration::from_secs(30),
idle_timeout: Some(Duration::from_secs(10 * 60)),
max_lifetime: Some(Duration::from_secs(30 * 60)),
```

**Example**: `qdrant` `lib/collection/src/update_handler.rs:194-197` (Apache-2.0)

```rust
let (tx, rx) = mpsc::channel(self.shared_storage_config.update_queue_size);
// Optimization notifier is triggered when a new optimization is finished
let (optimization_finished_sender, optimization_finished_receiver) = watch::channel(());
```

Why: a pool without a limit or a call without a timeout are the most common cause of a stuck server. A wrong but written value gets discussed; a hidden one doesn't.

### P10. Async work can be stopped, and it says so (4/10 with a token, 5/10 with written cancel safety)

Rule: a long-running task starts with a `CancellationToken` or with graceful shutdown (`with_graceful_shutdown`). Blocking or heavy work goes in `spawn_blocking`. In the docs of an async function you write whether it is safe to cancel ("cancel safety"). The lock is not held across an `.await`.

Who does it: a `CancellationToken` in tokio (`tokio-util`, 97 lines in production code), axum (`tower-serve`, 2) and qdrant (39); cooperative cancellation in rust-analyzer (salsa's `Cancelled`, 28 lines); graceful shutdown with `with_graceful_shutdown` in axum (6, the only one of the ten). `spawn_blocking` for blocking work: tokio (186), qdrant (73), uv (34), sqlx (21). Cancel safety is written in docs in tokio (249 lines), qdrant (260), sqlx (7), hyper (4), and axum (2). The lint `await_holding_lock` is on in axum, and qdrant forbids in `clippy.toml` specific types held across an `.await`.

**Example**: `qdrant` `lib/collection/src/common/stoppable_task_async.rs:9-15` (Apache-2.0)

```rust
#[must_use = "dropping this handle detaches the task"]
pub struct CancellableAsyncTaskHandle<T: Clone> {
    pub join_handle: JoinHandle<T>,
    result_holder: Arc<Mutex<Option<T>>>,
    cancelled: CancellationToken,
    finished: Arc<AtomicBool>,
}
```

Why: a backend that doesn't stop cleanly loses requests on every release. A task without a token is a task you can't stop in tests.

### P11. Optional parts sit behind feature flags (7/10)

Rule: every dependency or function not needed by everyone has its own feature. `default` is small or empty, and there is a `full` feature for those who want everything. Internal features are named with `__` or declared unstable.

Who does it (at least 10 features in the main crate's Cargo.toml): tokio (17), axum (16), hyper (11), sqlx (48), tracing (18), uv (21), qdrant (16). `default = []`: tokio, hyper, qdrant. `full`: tokio and hyper.

**Example**: `hyper` `Cargo.toml:71-81` (MIT)

```toml
[features]
# Nothing by default
default = []
# Easily turn it all on
full = [
    "client",
    "http1",
    "http2",
    "server",
]
```

Why: shorter compilation and less attack surface. Crate users pay only for what they enable.

### P12. Tests: unit in-file, integration in `tests/`, name = behavior (10/10)

Rule: small tests live in `#[cfg(test)] mod tests` in the same file as the code. Those using the public API or a service go in `tests/`. The name states what happens, not the function name: `escapes_double_quotes`, `supports_multiple_values`. A test demonstrating an attack uses the attack string.

Who does it: all have `#[cfg(test)]` and at least one `tests/` folder (from 1 in hyper to 24 in qdrant). Median test length ranges from 12 lines (sqlx, rust-analyzer) to 23 (qdrant); uv is at 33 and has 15.9% of tests over 80 lines, others between 0.2% and 6.2%.

**Example**: `axum` `axum-extra/src/response/content_disposition.rs:31-42` (MIT)

```rust
#[test]
fn no_special_characters() {
    assert_eq!(EscapedQuotedString("report.pdf").to_string(), "report.pdf");
}
#[test]
fn escapes_double_quotes() {
    assert_eq!(
        EscapedQuotedString("evil\"; filename*=UTF-8''pwned.txt; x=\"").to_string(),
        "evil\\\"; filename*=UTF-8''pwned.txt; x=\\\"",
    );
}
```

Why: the test name is the first line of the bug report. A 400-line test doesn't tell you where it broke.

### P13. Snapshot, property, and compile-fail tests where they fit (snapshot 3/10, property 5/10, compile-fail 4/10)

Rule: command or parser output is compared against a snapshot (`insta`, `expect-test`, `snapbox`) instead of many `assert`s. Properties on data are proven with `proptest` or `quickcheck`. Expected compile errors (macros, types) with `trybuild`.

Who does it: snapshots in uv (`insta` in 33 manifests), rust-analyzer (`expect-test` in 21) and cargo (`snapbox` in 8). Property in tokio, axum, rust-analyzer, cargo, qdrant. `trybuild` in tokio, axum, sqlx, tracing. `nextest` configured in tracing, rust-analyzer, uv, qdrant (and used in CI by 5: tokio, tracing, rust-analyzer, uv, qdrant).

**Example**: `uv` `crates/uv/tests/it/version.rs:31-35` (Apache-2.0 or MIT)

```rust
uv_snapshot!(context.filters(), context.version(), @"
exit_code: 0 (success)
----- stdout -----
myproject 1.10.31
");
```

Why: the snapshot shows the whole output and a change shows up in the diff. uv's `AGENTS.md` says: "PREFER `insta` snapshots following patterns in nearby tests over substring assertions".

### P14. Documentation states the contract: panics, errors, safety (8/10)

Rule: every public item has a `///` line. Where needed, `# Panics`, `# Errors`, `# Safety` sections exist. Files have a `//!` explaining their purpose. Written in English, complete sentences, with periods.

Who does it (at least 10 `# Panics` sections in code): tokio (152), qdrant (63), rust-analyzer (23), tracing (17), sqlx (14), axum (11), uv (12), hyper (10). Public items documented: ripgrep 100%, tokio 96%, axum 92%, tracing 92%, hyper 88%, uv 81%, cargo 57%, sqlx 52%, qdrant 45%, rust-analyzer 17%. Libraries start at 88%, binaries are much lower. `//!` at file start: tokio 117 files, rust-analyzer 558, qdrant 409, cargo 172. `missing_docs` enabled (`warn` or `deny`): tokio, axum, hyper, tracing, ripgrep, uv (6; in uv only two crates out of ~90). rust-analyzer doesn't use the lint but the `xtask tidy` check fails if a public item is undocumented (7/10).

**Example**: `tokio` `tokio/src/time/interval.rs:86-88` (MIT)

```rust
/// # Panics
///
/// This function panics if `period` is zero.
```

rust-analyzer's guide adds two style rules: code comments are real sentences, capitalized and ending with a period ("writing a sentence rather just 'a comment' creates a more appropriate frame of mind"), and `.md` files are written one sentence per line.

Why: an API that says when it panics surprises no one. Reading a module, `//!` tells you if it's the right one.

### P15. Every `unsafe` has its `// SAFETY:` (8/10)

Rule: an `unsafe` block has a comment above stating which invariant makes it valid. The comment names the condition, doesn't repeat the code. A public `unsafe` function has a `# Safety` section. Those who don't need it forbid it: `unsafe_code = "forbid"` in axum.

Who does it: tokio (169 comments), qdrant (136), rust-analyzer (80), uv (54), sqlx (35), hyper (18), cargo (12), tracing (10). Coverage isn't complete everywhere, but the comment is found at new points, and uv makes it a rule in `AGENTS.md`.

**Example**: `hyper` `src/rt/io.rs:259-262` (MIT)

```rust
pub fn filled(&self) -> &[u8] {
    // SAFETY: We only slice the filled part of the buffer, which is always valid
    unsafe { &*(std::ptr::addr_of!(self.raw[0..self.filled]) as *const [u8]) }
}
```

Why: the written invariant is what gets checked at the next modification.

### P16. Comments explain why; they don't tell history or steps (1/10 writes it, measured banners)

Rule: a code comment states the reason, an invariant, or a constraint the code doesn't show. It doesn't describe what the line does, doesn't number steps, doesn't tell who asked or what was there before. One guide in the ten repos writes it (uv); nextest, outside the ten, says the same.

- nextest (`AGENTS.md`): "Don't add narrative comments in function bodies. Only add a comment if what you're doing is non-obvious or special in some way, or if something needs a deeper 'why' explanation."
- uv (`AGENTS.md:44-48`): no conversation history in comments, no phrases like "preserve the existing behavior", explain the real constraint.
- qdrant (`lib/collection/src/wal_delta.rs:120`): "Lock highest and cutoff maps separately to avoid deadlocks".

**Example**: `qdrant` `lib/collection/src/wal_delta.rs:120-120` (Apache-2.0)

```rust
// Lock highest and cutoff maps separately to avoid deadlocks
```

Banners like `// ======` found in 6 of the ten repos (tokio 86, hyper 45, tracing 38, rust-analyzer 24, qdrant 6, cargo 7): in tokio, hyper, tracing they mark an `impl` block, in others they separate file sections. They are sparse, except hyper: 0.0 to 0.8 per 1000 lines in the other five, 2.7 in hyper (45 in 16.6k production lines). Numbered steps ("// 1. ...") appear mostly in tests and `///` guides.

Why: a comment repeating code ages and lies. A comment on why is the only one you can't derive from code.

### P17. CI checks format, lints, deps, and minimum version (10/10 on format)

Rule: every PR passes `cargo fmt --check` and `cargo clippy -- -D warnings`. Format is configured little (`edition`, sometimes `use_small_heuristics`).

| Check in CI | Repos |
|---|---|
| `cargo fmt --check` | 10/10 |
| `clippy` | 9/10 (not ripgrep) |
| `-D warnings` on lints | 8/10 |
| minimum compiler version (`rust-version`, MSRV) | 7/10 (tokio, axum, hyper, tracing, rust-analyzer, cargo, uv) |
| audit or `cargo-deny` | 6/10 (tokio, axum, hyper, tracing, cargo, uv) |
| `nextest` | 5/10 (tokio, tracing, rust-analyzer, uv, qdrant) |
| spell check (`typos`, `codespell`) | 5/10 (axum, rust-analyzer, cargo, uv, qdrant) |
| `miri` | 3/10 (tokio, hyper, rust-analyzer) |
| `cargo-semver-checks` | 3/10 (tokio, hyper, cargo) |
| fuzz | 3/10 (tokio, ripgrep, rust-analyzer) |

`rustfmt.toml` exists in only 5 repos (ripgrep, rust-analyzer, cargo, uv, qdrant) and says little: `edition = "2024"`, `use_small_heuristics = "Max"`, `reorder_modules`. Qdrant is the only one with `max_width = 79`.

**Example**: `qdrant` `.github/workflows/rust-lint.yml:45-52` (Apache-2.0)

```yaml
- name: Check code formatting
  run: cargo +nightly fmt --all -- --check
- name: Check cargo clippy warnings
  run: cargo clippy --workspace -- -D warnings
- name: Check cargo clippy warnings for all targets
  run: cargo clippy --workspace --all-targets -- -D warnings
- name: Check cargo clippy warnings for all targets and features
  run: cargo clippy --workspace --all-targets --all-features -- -D warnings
```

Why: all lints and formatting are useless if CI doesn't enforce them on every PR.

### P18. The repo tells the agent how to work, in a few lines with tight commands (3/10 with a dedicated file)

Rule: an `AGENTS.md` or `CLAUDE.md` in the repo lists the tightest verification commands, code rules, and invariants. It says to start from the smallest test.

Who does it: uv (`AGENTS.md`, 49 lines), rust-analyzer (`AGENTS.md`), qdrant (`CLAUDE.md`). Ripgrep and sqlx have an `AI_POLICY.md`. Nextest also has an `AGENTS.md` of 320 lines (outside the top ten).

**Example**: `qdrant` `CLAUDE.md:42-48` (Apache-2.0)

```text
- Lint: `cargo clippy --workspace --all-targets -- -D warnings`. When editing code behind
  `#[cfg(feature = ...)]`, add that feature, e.g. `--features staging`. Avoid
  `--all-features` locally: it builds the GPU backend, which is slow to compile.
- Avoid `--release` locally: fat LTO makes it very slow to build. For benchmarks and
  profiling use `--profile perf`, which is release without LTO.
- CI also enforces ast-grep rules: `sg scan --config tools/ast-grep/sgconfig.yml`.
- Rust tests: `cargo nextest run -p <crate>` is much faster than `--workspace`.
```

Why: an agent without these lines runs `--workspace --all-features` and stalls the machine.

## 4. Anti-patterns: how not to write code

All examples in this section are ours, not from a repo.

1. **A function that mounts everything.** Our example, not from a repo: a 2000-line router with 600 `.route(...)` in a chain. Better a `routes()` per module, composed by a short function, as axum (`Router::merge`) and qdrant (one `config_*_api` per module) do.

   ```rust
   // How not to write it
   pub fn router(state: AppState) -> Router {
       Router::new()
           .route("/a", get(a)).route("/b", get(b)) /* ... 600 more ... */
   }
   // How to write it
   pub fn router(state: AppState) -> Router {
       Router::new().merge(billing::routes()).merge(mail::routes()).with_state(state)
   }
   ```

2. **Errors as `String`.** Our example, not from a repo.

   ```rust
   // How not to write it
   fn load(id: &str) -> Result<Item, String> {
       db.get(id).map_err(|e| e.to_string())
   }
   // How to write it
   #[derive(Debug, thiserror::Error)]
   enum LoadError {
       #[error("failed to load item `{id}`")]
       Db { id: String, #[source] source: DbError },
   }
   ```

3. **`expect` with one word.** Our example, not from a repo.

   ```rust
   // How not to write it
   let reused = idle.lock().expect("idle").pop();
   // How to write it
   let reused = idle.lock().map_err(|_| PoolError::Poisoned)?.pop();
   ```

4. **`allow` without reason.** Our example, not from a repo.

   ```rust
   // How not to write it
   #[allow(clippy::too_many_arguments)]
   fn run(a: A, b: B, c: C, d: D, e: E, f: F, g: G, h: H) {}
   // How to write it
   struct RunConfig { a: A, b: B, c: C }
   fn run(config: RunConfig, d: D, e: E) {}
   ```

5. **Network call without timeout.** Our example, not from a repo.

   ```rust
   // How not to write it
   let client = reqwest::Client::new();
   // How to write it
   let client = reqwest::Client::builder()
       .connect_timeout(Duration::from_secs(5))
       .timeout(Duration::from_secs(30))
       .build()?;
   ```

6. **Lock held across `.await`.** Our example, not from a repo.

   ```rust
   // How not to write it
   let mut g = state.cache.lock().unwrap();
   g.insert(k, fetch(&k).await?);
   // How to write it
   let v = fetch(&k).await?;
   state.cache.lock().map_err(|_| Poisoned)?.insert(k, v);
   ```

7. **Comment that repeats code or narrates steps.** Our example, not from a repo.

   ```rust
   // How not to write it
   // Step 1: open the file
   // Increment the counter
   count += 1;
   // How to write it
   // The counter is shared with the flusher, which resets it at 1000.
   count += 1;
   ```

8. **Everything `pub`.** Our example, not from a repo.

   ```rust
   // How not to write it
   pub struct Pool { pub inner: Vec<Conn>, pub limit: usize }
   // How to write it
   pub struct Pool { inner: Vec<Conn>, limit: usize }
   impl Pool { pub fn new(limit: usize) -> Self { Self { inner: Vec::new(), limit } } }
   ```

9. **`match` with `_ =>` on our own enum.** Our example, not from a repo. A new variant passes without the compiler asking anything. List the variants (uv rule).

10. **File error without path.** Our example, not from a repo: `std::fs::read(p)?` only says "No such file". Use `fs_err` or `.with_context(|| format!("failed to read `{}`", p.display()))`.

## 5. Proposed Automated Checks

"Available" means already installed in the er0s toolchain (`rust-toolchain.toml`, 1.99.0, with `rustfmt` and `clippy`) or in `~/.cargo/bin`: `cargo-deny`, `cargo-nextest`, `cargo-miri`, `cargo-machete`. No new tool is installed by this work. Where something missing is needed, the line says "proposed, needs approval".

| Code | What it measures | Tool | Threshold | Where it runs |
|---|---|---|---|---|
| RB-01 | Every crate has `[lints] workspace = true` and the workspace has at least P1 lints (`unsafe_code`, `unreachable_pub`, `missing_debug_implementations`, `rust_2018_idioms`) | `grep` script on `Cargo.toml` (available) | 100% of new crates | pre-commit and gate |
| RB-02 | `clippy.toml` with `disallowed-methods` and `disallowed-types` for house rules: `reqwest::Client::new` without timeout, `std::thread::sleep` in async code, `std::process::Command::new` outside wrapper, `std::fs` instead of `fs_err` (the `fs_err` crate needs approval) | `clippy` (available; `fs_err` proposed, needs approval) | zero new violations | gate |
| RB-03 | No `unwrap`, `expect`, `panic!`, `todo!` in production: `#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used, clippy::panic))]` and `allow-unwrap-in-tests`, `allow-expect-in-tests` in `clippy.toml` | `clippy` (available) | zero in production; the 25 current ones become `#[expect(..., reason = "...")]` or errors | gate |
| RB-04 | Long functions: count of functions over 60 lines and over 120 lines per crate | `clippy::too_many_lines` with `too-many-lines-threshold = 100` (available) plus counting script (`scripts/scuola/` to be written) | count does not grow (baseline saved); no new function over 100 | gate, ratchet |
| RB-05 | `Result<_, String>` and `.map_err(|e| e.to_string())` in new code | `grep` (available) | count does not grow; zero in new files | pre-commit |
| RB-06 | Every `#[allow]` has a reason and `#[expect]` is preferred | `clippy::allow_attributes` and `clippy::allow_attributes_without_reason` (lint `restriction`, to try with version 1.99) | zero `allow` without `reason` in touched files | gate |
| RB-07 | Every `unsafe` has a `// SAFETY:` | `clippy::undocumented_unsafe_blocks` (lint `restriction`) | zero | gate |
| RB-08 | Public surface: `unreachable_pub` and `missing_docs` on library crates (`er0s-store`, `er0s-brain`, `er0s-agents`, ...) | `rustc` (available) | `warn` now, `deny` for new files | gate |
| RB-09 | Public documentation coverage per crate | script like `scripts/scuola/doc-pubblica.py` (to be written, read-only) | does not decrease; libraries at least 80% | gate |
| RB-10 | Long tests: percentage of tests over 80 lines | script (to be written) | does not grow; new tests under 80 lines | gate, ratchet |
| RB-11 | Dependency audit and licenses with `deny.toml` (`[advisories]`, `[licenses]`, `[bans]`) | `cargo-deny` (available) | zero warnings | CI and release |
| RB-12 | Spelling in comments and docs | `typos` or `codespell` (proposed, needs approval) | zero | CI |
| RB-13 | Lock across `.await`, `RefCell` across `.await` | `clippy::await_holding_lock`, `await_holding_refcell_ref` (already `deny` in er0s) | zero | gate (already active) |
| RB-14 | Examples in this school are still identical to the repo | `scripts/scuola/verifica-esempi.py` | zero errors | when school is regenerated |
| RB-15 | House rules clippy doesn't see (e.g., "every route has a permission test") | `ast-grep` rules like in qdrant (proposed, needs approval) | zero | CI |

"Ratchet" thresholds are a count saved in the repo: it can only go down, and the gate fails if it goes up.

## 6. Application to er0s (read-only)

Measured on 2026-12-04 at `~/Work/er0s_harness/crates/` (no writes, no compilation, `runtime/crates/` excluded). Read er0s `AGENTS.md` first: rules already in place—no `unwrap`/`expect`/`panic` in production, code and comments in English, `Pool::scoped`, `await_holding_lock`. Differences below do not repeat those rules unless violated.

What er0s already does better than the school: zero `unwrap` in production (school ranges 0.1–6.7 per 1k lines), `await_holding_lock` and `dbg_macro` in `deny`, tests with long names describing behavior (school style). The rest are the differences.

**The 7 biggest differences**

1. **Single function mounts the entire router.** `crates/er0s-web/src/lib.rs:696` (`router_with_turnstile`) is 2264 lines long and contains 683 `.route(` calls in one chain. In library repos the longest function is 224 lines (tokio, ripgrep), 240 (axum), 307 (tracing). Only `uv` has a similar case (`run`, 2072 lines) and treats it as debt. Other functions over 400 lines: `crates/er0s-web/src/api_public.rs:658` (`lead_create`, 441), `crates/er0s-web/src/api_connessioni.rs:860` (`login_start`, 437), `crates/er0s-store/src/avvisi.rs:356` (`alert_candidates`, 679). Check: RB-04.
2. **Long functions in general.** 9.7% of functions in `er0s-web` and `er0s` exceed 60 lines, vs 0.7% and 1.3% in tracing and tokio and 7.4%–7.6% in rust-analyzer, uv, and cargo (highest in school). Median 15 lines (school 5–8). Check: RB-04.
3. **Errors as strings.** 176 `Result<_, String>` and 172 `.map_err(|e| e.to_string())` or `format!` across crates (tests excluded). Most affected: `crates/er0s-mcp/src/tools.rs:49`, `:96`, `:136` (38 occurrences in file), `crates/er0s-mcp/src/tools/soldi.rs` (23), `crates/er0s/src/herdr_swarm.rs` (15). In school 10/10 use named error types, and one error never loses its cause. Check: RB-05.
4. **No lint configuration.** er0s has no `clippy.toml`, `rustfmt.toml`, or `deny.toml`. `Cargo.toml:35-43` has 6 entries (`unsafe_op_in_unsafe_fn` and five clippy lints). Lint entries in school repos: 11 (cargo), 25 (qdrant), 32 (uv), 34 (rust-analyzer), 45 (axum), 74 (hyper, each with rationale); sqlx has only 4 but 2 `disallowed-methods` rules in `clippy.toml`. 6/10 have `disallowed-*` in `clippy.toml`. er0s has `cargo-deny` installed but unconfigured. Checks: RB-01, RB-02, RB-11.
5. **Meaningless `expect` and `allow` without reason.** 25 `.expect(` in production code, against `AGENTS.md` rule: `crates/er0s-store/src/lib.rs:626` (`expect("idle")`), `crates/er0s-web/src/api_business.rs:512` (`expect("paths")`), `crates/er0s-web/src/api_ext.rs:1702`, `crates/er0s-web/src/api_public.rs:144` (`expect("public ip limiter")`). Then 56 `#[allow(` with only one `reason` (32 are `too_many_arguments`, e.g. `crates/er0s-agents/src/cli_model.rs:608` and `crates/er0s-brain/src/lib.rs:454`) and 5 `#[expect(`. In school uv and qdrant prefer `expect` and make it a rule. Checks: RB-03, RB-06.
6. **Very long tests.** 18.3% of `er0s-web` tests exceed 80 lines (median 34, p90 108) and 9.3% in `er0s-store`. In school the figure ranges from 0.2% (axum) to 6.2% (qdrant); only uv reaches 15.9%, but with `insta` snapshots that shorten the test body. Examples: `crates/er0s-web/tests/api_oauth_skills.rs:198` (1123 lines), `crates/er0s-web/tests/stripe_connect_http.rs:131` (616), `crates/er0s-store/tests/intel_finance.rs:263` (371). No snapshots (`insta`, `expect-test`) used. Check: RB-10.
7. **Documentation and visibility.** Public items documented: 31% in `er0s` crate, 49% in `er0s-web`, 52% in `er0s-store`, 64% in `er0s-agents` (school libraries at 88–100%, cargo and qdrant, programs at 45–57%). No `missing_docs` or `unreachable_pub` in workspace lints; `er0s-web` has 945 `pub` items and 1387 `pub(crate)`. Files with `//!` are a good base (249 of 311 in `er0s-web`). Checks: RB-08, RB-09.

**What is not a difference**: crate sizes (qdrant `lib/segment` 210k lines, cargo 104k), number of files in `er0s-web` root (210), and Italian module names (`api_posta`, `obiettivi`) violate `AGENTS.md` but not the school. Work for another reason.

## 7. What is not covered

- Postgres/SQL, security, and CLI material is in other files in this folder.
- We did not run any of the downloaded repos. Measurements are static and approximate: the cut at the first `#[cfg(test)]` may include some test files and skip some production modules.
- `sqlx` has no GitHub release (published by tag), `cargo` releases with the compiler: for them the latest push applies.
