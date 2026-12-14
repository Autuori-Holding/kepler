# Code School: Security

This document teaches agents to write secure code the way ten real repos do it, in Rust and TypeScript. It applies to code that reads untrusted input, uses secrets, opens sessions, or spawns programs. The text is in English. Examples and comments inside code blocks remain in English, copied verbatim from the repos. The short version for agents is `skills/scuola-sicurezza/SKILL.md`.

Study done on 2026-12-04 on `--depth 1` clones in `~/.cache/scuola-repo/<name>`. No repo code was executed. Examples are checked with `python3 -I scripts/scuola/verifica-esempi.py docs/scuola/sicurezza.md`.

## 1. How We Chose

- Maintenance in 2026: last push in November or December 2026 and, where they exist, releases from August or later (`gh api repos/<r>`).
- Production use: libraries that other projects actually import, or programs that run as system services.
- Recognized quality: external audits in the repo, a written security policy, lint and tests that enforce rules.
- License: only permissive licenses (MIT, Apache-2.0, ISC) so we can quote lines. Rejected for this: `ring` (non-standard mixed license), `vaultwarden` (AGPL), `paradedb` (AGPL).
- Languages: six Rust repos and four TypeScript or JavaScript. Excellent Go repos (`age`, `caddy`, `gitleaks`, `cosign`) are out because our agents don't write Go. `next-auth` and `kratos` were replaced by `better-auth` and `fastify`, more active in 2026.

## 2. The 10 Repos

| Repo | Stars | Last Push | License | Why It's a Security School |
|---|---|---|---|---|
| `rustls/rustls` | 7.9k | 2026-12-04 | Apache-2.0 / ISC / MIT | Pure-Rust TLS, `forbid(unsafe_code)`, `audit/` folder with external audit report, `deny.toml`, fuzzing in CI. |
| `RustCrypto/utils` | 0.7k | 2026-12-01 | Apache-2.0 / MIT | `zeroize` and `ctutils`: building blocks to zero secrets and compare in constant time. Lint on `unsafe` and `unwrap`. |
| `RustCrypto/password-hashes` | 0.9k | 2026-11-29 | Apache-2.0 / MIT | argon2, scrypt, sha-crypt: password functions with `ct_eq`, `zeroize`, and fuzz in `fuzz/`. |
| `rustsec/rustsec` | 2.0k | 2026-12-04 | Apache-2.0 / MIT | The Rust advisory database and `cargo-audit`: strict parsing (`deny_unknown_fields`), actions pinned by SHA, all workflows with minimal permissions. |
| `EmbarkStudios/cargo-deny` | 2.5k | 2026-12-03 (release 0.22.3) | Apache-2.0 / MIT | Checks licenses, advisories, and banned dependencies; its `deny.toml` and lints (`-Dunsafe_code`) are a model. |
| `trifectatechfoundation/sudo-rs` | 4.5k | 2026-12-03 | Apache-2.0 / MIT | `sudo` rewritten in Rust, in Ubuntu 25.10 and 26.04. Two audits (2023 and 2025), `SAFETY` on every `unsafe`, allowlist environment filter, actions pinned by SHA. |
| `panva/jose` | 7.9k | 2026-12-04 (release v6.2.19) | MIT | JWT, JWS, JWE: algorithm allowlist, anti-abuse limits, uniform errors, constant-time checks. |
| `helmetjs/helmet` | 10.7k | 2026-12-02 | MIT | HTTP security headers: secure defaults, option validation, dangerous options explicitly named. |
| `better-auth/better-auth` | 31k | 2026-12-04 (release v1.7.29) | MIT | Full auth in TypeScript: Zod at boundaries, cookies and CSRF, validated redirects, `zizmor` in CI. |
| `fastify/fastify` | 37.5k | 2026-12-04 (release v5.12.8) | MIT | Production HTTP server everywhere: body limit, validation schemas, errors with codes. |

Read to choose then rejected: `ring` (license), `ory/kratos` (last push July), `nextauthjs/next-auth` (July), `auth0/node-jsonwebtoken` (June, old-style JavaScript), `lucia` and `oslo` (deprecated or archived).

## 3. The Patterns

Each pattern has an "N/10" count: how many of the ten repos use it, counted with `rg` in the clones. When a rule applies only to Rust or only to TypeScript the count stays on ten and it says so. Examples are real lines with repo, path, and license.

### P1. `unsafe` is forbidden by default and every exception is explained (Rust, 5/10 forbid it, 4/10 write SAFETY)

Rule: the library declares `forbid(unsafe_code)` or `deny`. Where `unsafe` is needed, every block has a `// SAFETY:` comment saying why it's correct, and a lint reminds you to write it.

Repos that forbid `unsafe`: `rustls`, `RustCrypto/utils`, `RustCrypto/password-hashes`, `rustsec`, `cargo-deny` (with `-Dunsafe_code` in `.cargo/config.toml`). Repos with `// SAFETY` comments: `sudo-rs` (201), `utils` (44), `password-hashes` (12), `cargo-deny` (6). Repos with the `undocumented_unsafe_blocks` lint: `utils`, `password-hashes`, `sudo-rs` (3/10).

**Example**: `rustls` `rustls/src/lib.rs:293-295` (Apache-2.0 / ISC / MIT)
```rust
// Require docs for public APIs, deny unsafe code, etc.
#![warn(missing_docs, clippy::exhaustive_enums, clippy::exhaustive_structs)]
#![forbid(unsafe_code, unused_must_use)]
```

**Example**: `sudo-rs` `src/system/mod.rs:128-130` (Apache-2.0 / MIT)
```rust
    // SAFETY: Calling async-signal-unsafe functions after fork is safe as the program is single
    // threaded at this point according to the safety invariant of this function.
    let pid = cerr(unsafe { libc::fork() })?;
```

**Example**: `rustcrypto-utils` `Cargo.toml:59-62` (Apache-2.0 / MIT)
```toml
undocumented_unsafe_blocks = "warn"
unnecessary_safety_comment = "warn"
unwrap_in_result = "warn"
unwrap_used = "warn"
```

Why: an `unsafe` without explanation cannot be reviewed. The comment forces the writer to state the invariant, and the reviewer to check it.

### P2. Secrets live in a type that zeroes when dropped (Rust, 4/10)

Rule: a key, tag, or password is not just any `Vec<u8>`. It has its own type, with `Drop` that zeroes memory. Converting from secret to public requires a function with a name that says so.

Repos: `rustls` (28 uses of `zeroize`), `RustCrypto/utils` (is the `zeroize` crate), `RustCrypto/password-hashes` (21), `sudo-rs` (`wipe_memory` for PAM passwords).

**Example**: `rustls` `rustls/src/crypto/hmac.rs:24-32` (Apache-2.0 / ISC / MIT)
```rust
/// A secret HMAC tag, stored as a value.
///
/// The value is considered secret and sensitive, and is zeroized
/// on drop.
///
/// This is suitable if the value is (for example) used as key
/// material.
#[derive(Clone)]
pub struct Tag(PublicTag);
```

**Example**: `rustls` `rustls/src/crypto/hmac.rs:55-60` (Apache-2.0 / ISC / MIT)
```rust
impl Drop for Tag {
    #[inline(never)]
    fn drop(&mut self) {
        self.0.buf[..self.0.used].zeroize();
    }
}
```

**Example**: `sudo-rs` `src/pam/securemem.rs:84-95` (Apache-2.0 / MIT)
```rust
fn wipe_memory(memory: &mut [u8]) {
    use std::sync::atomic;

    let nonsense: u8 = 0x55;
    for c in memory {
        // SAFETY: `c` is safe for writes (it comes from a &mut reference)
        unsafe { std::ptr::write_volatile(c, nonsense) };
    }

    atomic::fence(atomic::Ordering::SeqCst);
    atomic::compiler_fence(atomic::Ordering::SeqCst);
}
```

Why: a normal zeroing can be removed by the compiler. `zeroize` and the `volatile` write with barrier are not.

### P3. Secrets are compared in constant time (5/10)

Rule: tokens, tags, signatures, and hashes are never compared with `==`. A constant-time function is used, and a negative result does not reveal where differences occurred.

Repos: `rustls` (`subtle::ConstantTimeEq`), `RustCrypto/utils` (crate `ctutils`), `RustCrypto/password-hashes` (`ct_eq` in `sha-crypt`), `jose` (`timingSafeEqual`), `better-auth` (`constantTimeEqual`, used for client secrets, SCIM tokens, and OTPs).

**Example**: `rustls` `rustls/src/client/tls13.rs:1415-1420` (Apache-2.0 / ISC / MIT)
```rust
        let fin = match ConstantTimeEq::ct_eq(expect_verify_data.as_ref(), finished.bytes()).into()
        {
            true => FinishedMessageVerified::assertion(),
            false => {
                return Err(PeerMisbehaved::IncorrectFinished.into());
            }
```

**Example**: `better-auth` `packages/better-auth/src/crypto/buffer.ts:14-23` (MIT)
```ts
	const aBuffer = new Uint8Array(a);
	const bBuffer = new Uint8Array(b);
	let c = aBuffer.length ^ bBuffer.length;
	const length = Math.max(aBuffer.length, bBuffer.length);
	for (let i = 0; i < length; i++) {
		c |=
			(i < aBuffer.length ? aBuffer[i]! : 0) ^
			(i < bBuffer.length ? bBuffer[i]! : 0);
	}
	return c === 0;
```

**Example**: `jose` `src/lib/content_encryption.ts:111-116` (MIT)
```ts
async function timingSafeEqual(a: Uint8Array, b: Uint8Array): Promise<boolean> {
  const algorithm = { name: 'HMAC', hash: 'SHA-256' }
  const key = (await crypto.subtle.generateKey(algorithm, false, ['sign', 'verify'])) as CryptoKey

  const aHmac = await crypto.subtle.sign(algorithm, key, a as Uint8Array<ArrayBuffer>)
  return crypto.subtle.verify(algorithm, key, aHmac, b as Uint8Array<ArrayBuffer>)
}
```

Why: `==` exits at the first differing byte. An attacker measuring timings reconstructs the secret one byte at a time.

### P4. Dangerous options have scary names and are off the happy path (4/10)

Rule: the default is secure. Disabling a protection requires a name like `dangerous` or `dangerously...`, or a separate object, so it is immediately visible during code review.

Repos: `rustls` (`.dangerous()` to skip certificate verification), `helmet` (`dangerouslyDisableDefaultSrc`), `sudo-rs` (`dangerous_extend` for environment), `better-auth` (`advanced.disableCSRFCheck` and `disableOriginCheck`, inside the `advanced` block).

**Example**: `rustls` `rustls/src/client/config.rs:721-725` (Apache-2.0 / ISC / MIT)
```rust
    /// Access configuration options whose use is dangerous and requires
    /// extra care.
    pub fn dangerous(self) -> danger::DangerousClientConfigBuilder {
        danger::DangerousClientConfigBuilder { cfg: self }
    }
```

**Example**: `helmet` `middlewares/content-security-policy/index.ts:154-159` (MIT)
```ts
    if (rawDirectiveValue === null) {
      if (directiveName === "default-src") {
        throw new Error(
          "Content-Security-Policy needs a default-src but it was set to `null`. If you really want to disable it, set it to `contentSecurityPolicy.dangerouslyDisableDefaultSrc`.",
        );
      }
```

Why: no one disables a defense by accident if the name says what it does, and `grep dangerous` finds every spot that needs review.

### P5. Untrusted input has a limit, written as a constant with a reason (5/10)

Rule: everything coming from the outside has a maximum size or count. The limit is a named constant with a line explaining why that value. It is checked before allocating or processing.

Repos: `rustls` (handshake message at 64 KB instead of 16 MB), `jose` (`maxPBES2Count` at 10,000, `maxDecompressedLength`), `fastify` (`bodyLimit`, `content-length` check before reading), `sudo-rs` (`PAM_MAX_RESP_SIZE`, `MAX_LEN` for tokens), `better-auth` (`maxPasswordLength`).

**Example**: `rustls` `rustls/src/conn/receive.rs:989-992` (Apache-2.0 / ISC / MIT)
```rust
        /// TLS allows for handshake messages of up to 16MB.  We
        /// restrict that to 64KB to limit potential for denial-of-
        /// service.
        const MAX_HANDSHAKE_SIZE: usize = 0xffff;
```

**Example**: `jose` `src/lib/key_management.ts:324-327` (MIT)
```ts
      const p2cLimit = maxPBES2Count ?? 10_000

      if (joseHeader.p2c > p2cLimit)
        throw new JWEInvalid(`JOSE Header "p2c" (PBES2 Count) out is of acceptable bounds`)
```

**Example**: `fastify` `lib/content-type-parser.js:253-259` (MIT)
```js
  const limit = options.limit === null ? parser.bodyLimit : options.limit
  const contentLength = Number(request.headers['content-length'])

  if (contentLength > limit) {
    done(new FST_ERR_CTP_BODY_TOO_LARGE(), undefined)
    return
  }
```

Why: without a limit a single message can fill memory or spin the CPU for hours. The `p2c` value in a JWE token is chosen by the attacker.

### P6. At boundaries data is validated and everything not on the allowlist is rejected (6/10)

Rule: incoming data passes through a schema or an allowlist check. Unknown fields, dangerous schemes, or characters outside the list cause the request to fail. Input is not sanitized: it is rejected.

Repos: `rustsec` (`#[serde(deny_unknown_fields)]`), `better-auth` (Zod), `helmet` (directive name via regex, duplicates rejected), `sudo-rs` (`is_safe_tz`: only printable chars, no `..`), `jose` (type check on every header field), `fastify` (JSON schemas and option validation at startup).

**Example**: `sudo-rs` `src/sudo/env/environment.rs:151-154` (Apache-2.0 / MIT)
```rust
    !contains_subsequence(check_value, "..".as_bytes())
        && is_printable(check_value)
        && check_value.len() < PATH_MAX as usize
}
```

**Example**: `better-auth` `packages/core/src/utils/redirect-uri.ts:95-101` (MIT)
```ts
	if (DANGEROUS_URL_SCHEMES.includes(u.protocol)) {
		ctx.addIssue({
			code: "custom",
			message: "URL cannot use javascript:, data:, or vbscript: scheme",
		});
		return;
	}
```

**Example**: `rustsec` `cargo-audit/src/config.rs:21-23` (Apache-2.0 / MIT)
```rust
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AuditConfig {
```

**Why**: an unknown field is usually a typo that silently disables a protection. A `javascript:` URL saved today executes code when someone opens it tomorrow.

### P7. Programs launch with program and arguments, never with a shell string (Rust, 5/10)

Rule: `Command::new("program").arg(...)`. Never `sh -c` with text containing external data. Before a value coming from outside, put `--` so it cannot be read as an option.

Repo: `rustsec` (`cargo update` with `--`), `cargo-deny` (scripts and `git` calls), `sudo-rs` (`visudo` editor; `sh -c` appears only in tests with fixed text), `rustls` (benchmark tools), `RustCrypto/utils` (`zlint`).

**Example**: `sudo-rs` `src/visudo/mod.rs:281-285` (Apache-2.0 / MIT)
```rust
        Command::new(&editor_path.0)
            .args(&editor_path.1)
            .arg("--")
            .arg(tmp_path)
            .spawn()
```

**Example**: `rustsec` `rustsec/src/fixer.rs:59-64` (Apache-2.0 / MIT)
```rust
        // There can be more than one version of a given package in the
        // lockfile, so we need to iterate over all of them.
        //
        // Before we do, we need to add -- so that a lockfile entry starting
        // with -- isn't interpreted as a flag by cargo.
        command.arg("--");
```

**Why**: with a shell string a filename like `a; rm -rf ~` becomes a command. With separate arguments it stays a name.

### P8. Errors have a stable code and do not leak secrets or help attackers (4/10)

Rule: every error has a fixed type or code. The message does not contain keys, tokens, or internal paths. Where the difference would give information to an attacker (nonexistent user or wrong password, padding or tag), the message is the same.

Repo: `jose` (fixed `code` on every class, `JWEDecryptionFailed` same for every cause), `fastify` (`FST_ERR_...` with HTTP status), `better-auth` (`INVALID_EMAIL_OR_PASSWORD`), `rustls` (`PeerMisbehaved` and other enums, standard TLS alerts).

**Example**: `jose` `src/util/errors.ts:318-324` (MIT)
```ts
export class JWEDecryptionFailed extends JOSEError {
  /** @ignore */
  static override code: JOSEErrorCode | (string & {}) = 'ERR_JWE_DECRYPTION_FAILED'

  /** A unique error code for {@link JWEDecryptionFailed}. */
  override code: JOSEErrorCode | (string & {}) = 'ERR_JWE_DECRYPTION_FAILED'
```

**Example**: `fastify` `lib/errors.js:111-116` (MIT)
```js
  FST_ERR_CTP_BODY_TOO_LARGE: createRequestError(
    'FST_ERR_CTP_BODY_TOO_LARGE',
    'Request body is too large',
    413,
    RangeError
  ),
```

**Example**: `better-auth` `packages/core/src/error/codes.ts:26-26` (MIT)
```ts
	INVALID_EMAIL_OR_PASSWORD: "Invalid email or password",
```

**Why**: a different message for "nonexistent user" and "wrong password" allows discovering which emails are registered.

### P9. Every security rule has a test that proves rejection (10/10)

Rule: for every check there is at least one test that passes bad data and verifies it is rejected. The name says what is rejected: `rejects_...`, `..._invalid`, `..._too_long`. The edge case is also tested.

Repos with rejection-named tests, counted with `rg`: `rustls` 161, `sudo-rs` 79, `rustsec` 22, `cargo-deny` 18, `RustCrypto/utils` 10, `password-hashes` 10, `jose` 77, `helmet` 18, `fastify` 225, `better-auth` over a thousand.

**Example**: `rustls` `rustls/src/msgs/handshake_test.rs:43-48` (Apache-2.0 / ISC / MIT)
```rust
#[test]
fn rejects_short_random() {
    let bytes = [0x01; 31];
    let mut rd = Reader::new(&bytes);
    assert!(Random::read(&mut rd).is_err());
}
```

**Example**: `sudo-rs` `src/sudo/env/environment.rs:328-331` (Apache-2.0 / MIT)
```rust
            true
        );
        assert_eq!(is_safe_tz(b"/Europe/Amsterdam"), false);
        assert_eq!(is_safe_tz(b"/schaap/Europe/Amsterdam"), false);
```

Why: a check that no test tries to break can disappear in a refactor without anyone noticing.

### P10. CI has least privileges and pinned actions (8/10 permissions, 6/10 SHA)

Rule: every workflow declares `permissions` at the top, usually empty, and gives jobs only what they need. Third-party actions are pinned to a commit (40-char SHA) with the version in a comment. `checkout` uses `persist-credentials: false`. A dedicated workflow (`zizmor`) audits the other workflows.

Top-level permissions in most workflows: `rustls`, `RustCrypto/utils`, `rustsec`, `sudo-rs`, `jose`, `helmet`, `better-auth`, `fastify`. Actions pinned by SHA (nearly all): `rustsec` 66 of 68, `sudo-rs` 39 of 39, `jose` 33 of 34, `helmet` 3 of 3, `better-auth` 78 of 78, `fastify` 54 of 55. `persist-credentials: false`: `rustls`, `rustsec`, `sudo-rs`, `jose`, `better-auth`, `fastify`. `zizmor`: `sudo-rs`, `better-auth`.

**Example**: `sudo-rs` `.github/workflows/zizmor.yml:9-23` (Apache-2.0 / MIT)
```yaml
permissions: {}

jobs:
  zizmor:
    name: Run zizmor
    runs-on: ubuntu-latest
    permissions:
      security-events: write # Required for upload-sarif (used by zizmor-action) to upload SARIF files.
    steps:
      - name: Checkout repository
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Run zizmor
```

Why: a tag like `@v4` can move. If the action author is compromised, your workflow runs their code with your permissions.

### P11. Dependencies are checked in CI and updated by a bot (8/10 check, 9/10 bot)

Rule: CI runs an advisory and license check (`cargo deny`, `cargo audit`, `zizmor`, CodeQL) and a bot (Dependabot or Renovate) opens update PRs. The lockfile is in the repo and CI uses it (`--locked`, `npm ci`, `--frozen-lockfile`). In `deny.toml` allowed licenses and banned dependencies are written with the reason.

Repos with CI check: `rustls` (`cargo-deny-action`), `RustCrypto/utils` and `password-hashes` (`cargo audit`), `rustsec`, `cargo-deny`, `sudo-rs` (`zizmor`), `jose` (CodeQL), `better-auth` (`zizmor`). Bot: all except `cargo-deny`. `deny.toml`: `rustls` and `cargo-deny`.

**Example**: `cargo-deny` `deny.toml:13-20` (Apache-2.0 / MIT)
```toml
[advisories]
unmaintained = "all"
unsound = "all"
ignore = []

[bans]
multiple-versions = "deny"
wildcards = 'deny'
```

Why: most supply-chain attacks enter through a dependency. An advisory is only seen if someone looks for it daily, and the bot does that.

### P12. A `SECURITY.md` tells where to report privately (9/10)

Rule: the repo has `SECURITY.md` at root. It says not to open a public issue, points to a private channel (GitHub security page or email), lists what to include in the report and which versions receive fixes.

Repos: all except `rustsec` (which publishes advisories and has no page at root).

**Example**: `sudo-rs` `SECURITY.md:1-4` (Apache-2.0 / MIT)
```markdown
# Security policy
**Do not report security vulnerabilities through public GitHub issues.**

Instead, you can report them using [our security page](https://github.com/trifectatechfoundation/sudo-rs/security). Alternatively, you can also send them
```

Why: someone who finds a hole must not have a public issue as the only path.

### Seen in fewer than 3 repos: does not become a rule

- Fuzzing in CI: 2/10 (`rustls` with CIFuzz, `password-hashes` with `fuzz/`). Recommended for parsers, but the school does not mandate it.
- Cookie flags (`httpOnly`, `secure`, `sameSite`): 1/10 (`better-auth` is full of them). Here the source is the OWASP standard, not a repo sample.
- External audit in repo: 2/10 (`rustls` in `audit/`, `sudo-rs` in `docs/audit`).
- Path filtering with allowlist (path traversal): 1/10 (`sudo-rs`).
- Prototype pollution protection in JSON parser: 1/10 (`fastify`).

## 4. Anti-patterns: how not to write code

All examples in this section are ours, not from a repo.

**A1. `unwrap` on data coming from outside.** Our example, not from a repo.
```rust
let port: u16 = req.headers().get("x-port").unwrap().to_str().unwrap().parse().unwrap();
```
How to write it: dedicated type and typed error, with the limit in the type.
```rust
let port = parse_port(req.headers().get("x-port")).map_err(Error::BadPort)?;
```

**A2. Secret in a normal type that prints everything with `Debug`.** Our example, not from a repo.
```rust
#[derive(Debug, Clone)]
struct ApiKey(String);
tracing::info!(?key, "calling provider");
```
How to write it: type that zeroes on drop and hand-written `Debug` that does not show the value (P2). Never in logs.

**A3. Token compared with `==`.** Our example, not from a repo.
```ts
if (req.headers.get("authorization") === `Bearer ${process.env.API_TOKEN}`) {
```
How to write it: `constantTimeEqual` or `timingSafeEqual` on bytes, after checking max length (P3).

**A4. Command built as a shell string.** Our example, not from a repo.
```rust
Command::new("sh").arg("-c").arg(format!("git clone {url} {dir}"));
```
How to write it: `Command::new("git").arg("clone").arg("--").arg(url).arg(dir)`, and `url` validated first (P6, P7).

**A5. Body read without limit.** Our example, not from a repo.
```ts
const body = await req.text();
```
How to write it: check `content-length`, read in chunks up to the limit and respond 413 if exceeded (P5).

**A6. Error message that distinguishes user and password.** Our example, not from a repo.
```ts
if (!user) return fail("No such user");
if (!ok) return fail("Wrong password");
```
How to write it: single message and single code, `INVALID_EMAIL_OR_PASSWORD` (P8). Same response time in both cases.

**A7. Option that disables verification with an innocuous name.** Our example, not from a repo.
```ts
const client = makeClient({ verify: false });
```
How to write it: `makeClient({ dangerouslyDisableTlsVerification: true })`, allowed only in tests and with a comment explaining why (P4).

**A8. Third-party action on a moving tag and broad permissions.** Our example, not from a repo.
```yaml
permissions: write-all
steps:
  - uses: someone/deploy-action@main
```
How to write it: `permissions: {}`, permissions granted to the job, action pinned by SHA with version in comment (P10).

**A9. `unsafe` that "just works".** Our example, not from a repo.
```rust
unsafe { std::str::from_utf8_unchecked(&buf) }
```
How to write it: `std::str::from_utf8(&buf)?`. If `unsafe` is truly needed, `// SAFETY:` with the invariant and a test that exercises the edge case (P1).

**A10. JWT token read without algorithm allowlist.** Our example, not from a repo.
```ts
const claims = await verify(token, key);
```
How to write it: `jwtVerify(token, key, { algorithms: ["EdDSA"], issuer, audience, maxTokenAge: "5m" })`, with the key of the correct type. The algorithm is not taken from the token header.

**A11. Secret in a file or in a commit.** Our example, not from a repo.
```env
OPENAI_API_KEY=sk-live-...
```
How to write it: secret in `autcir-secrets`, in code only the variable name. The `gitleaks` check before every push remains mandatory.

## 5. Proposed Automated Checks

Each row measures our code against the school. "Available" means the tool is already installed on this PC as of 4/12/2026 (`command -v`). Where the tool is missing, the row is a proposal and requires Ciro's approval before installing anything.

| Code | What it measures | Tool | Threshold | Where it runs | Status |
|---|---|---|---|---|---|
| SE-01 | `unsafe` forbidden by default (P1) | `-Dunsafe_code` in `.cargo/config.toml` or `[lints.rust] unsafe_code = "forbid"` | 0 `unsafe` outside a written exception list | pre-commit and gate | available (clippy, rustc) |
| SE-02 | every `unsafe` has `// SAFETY` (P1) | `clippy::undocumented_unsafe_blocks = "warn"` with `-D warnings` in CI | 0 blocks without comment | gate | available (clippy) |
| SE-03 | no `unwrap`/`expect`/`panic` in production code | `clippy::unwrap_used`, `expect_used`, `panic`, `unwrap_in_result` | 0 outside tests | gate | available (clippy) |
| SE-04 | secrets with dedicated type (P2) | `rg 'struct .*(Key\|Secret\|Token\|Password)'` and check that type has `Drop` with `zeroize` and manual `Debug` | 100% of secret types | review and script | available (rg); `zeroize` crate needs prior approval |
| SE-05 | constant-time comparisons (P3) | `rg '(token\|secret\|signature\|hmac\|digest).*(==\|!=)'` on Rust and TS | 0 found outside tests | pre-commit | available (rg) |
| SE-06 | dangerous options with explicit name (P4) | `rg -i 'verify: *false\|rejectUnauthorized: *false\|danger_accept_invalid\|disable.*(csrf\|tls\|verif)'` | 0 without `dangerous` in name and a comment | pre-commit | available (rg) |
| SE-07 | limits on untrusted input (P5) | guided review: every `req.text()`, `req.json()`, `read_to_end`, `read_to_string` has a limit | 0 without limit | review and CI | available (rg + review) |
| SE-08 | schemas at boundaries (P6) | `rg '#\[derive\(.*Deserialize'` without `deny_unknown_fields` on config types; in TS `rg 'JSON.parse'` without Zod in next 3 lines | 0 on configs and routes | CI | available (rg) |
| SE-09 | no shell in subprocesses (P7) | `rg 'Command::new\("(sh\|bash)"\)'`; in TS `rg 'child_process.*exec\('` and `shell: true` | 0 in production | pre-commit and gate | available (rg) |
| SE-10 | errors without secrets (P8) | review of `format!`/templates inside errors and logs: no value of secret type | 0 | review | available (review) |
| SE-11 | rejection test for every check (P9) | `rg -c 'fn (rejects\|.*_invalid\|.*_too_long)'` per module with validation | at least 1 rejection test per check | gate | available (rg, cargo test, bun test) |
| SE-12 | workflows with minimal permissions and pinned actions (P10) | `rg 'uses: .*@(v?[0-9]\|main\|master)'` that are not 40-char SHA; `rg -L '^permissions:'` | 0 movable actions, all workflows with `permissions` | pre-commit | available (rg); `zizmor` is proposal, needs approval |
| SE-13 | licenses, advisories and forbidden deps (P11) | `cargo deny check` with a `deny.toml` like `cargo-deny`'s | 0 errors; `multiple-versions` and `wildcards` in `deny` | gate | `cargo-deny` available, `deny.toml` to write |
| SE-14 | JavaScript dependency advisories (P11) | `npm audit --omit=dev` and `bun pm` on lockfile; lockfile used with `--frozen-lockfile` | 0 high or critical advisories | CI | available (npm, bun) |
| SE-15 | secrets in files and commits | `gitleaks git . --redact` and `--pre-commit --staged` | 0 found | pre-commit and gate | available (gitleaks); already in er0s gate |
| SE-16 | update bot active (P11) | `.github/dependabot.yml` or `renovate.json` exists | 1 file | one-time review | available |
| SE-17 | `SECURITY.md` present (P12) | `test -f SECURITY.md` and check it contains a private channel | 1 file with address or link | CI | available |
| SE-18 | `unsafe` and memory in Rust with Miri | `cargo miri test` on modules with `unsafe` | 0 errors | nightly | `cargo-miri` available |
| SE-19 | fuzzing of parsers (seen in 2/10, not a rule) | `cargo-fuzz` | one target per parser of external input | nightly | proposal, needs approval (not installed) |
| SE-20 | GitHub workflow analysis | `zizmor` | 0 high advisories | CI | proposal, needs approval (not installed) |

Status note: as of 4/12/2026 in `er0s_harness` there are no `deny.toml`, `clippy.toml` nor `.github/dependabot.yml` (measured with `ls`, read-only). The gate already runs `gitleaks`. Therefore SE-13 and SE-16 are the two cheapest steps to do first, because `cargo-deny` is already installed.

## 6. Recommended Adoption Order

1. Immediately, no new tools: SE-01, SE-02, SE-03, SE-05, SE-06, SE-09, SE-12, SE-15 (clippy, rg, gitleaks).
2. With a config file to write: SE-13 (`deny.toml`) and SE-16.
3. After Ciro's approval: SE-19, SE-20.
