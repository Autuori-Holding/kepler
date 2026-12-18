# Security policy

## Supported versions

Kepler is pre-1.0. Security fixes land on `main` and are included in the next tagged release.
Only the latest release line is supported.

## Reporting a vulnerability

Use GitHub private vulnerability reporting:

<https://github.com/StudioCentOS/kepler/security/advisories/new>

Do not open a public issue, and do not include tokens, personal data or private repository
contents in a report. You will get an acknowledgement, a severity assessment and a remediation
plan. Please allow time for a fix before disclosure.

## Threat model

Kepler is designed to run on a machine or private network controlled by its operator.

Trusted:

- The operator and the local machine.
- The PostgreSQL instance and its credentials.
- The Rust control plane process.

Untrusted:

- Browser input and API payloads.
- Repository content, agent output and tool output.
- External integrations such as GitHub or MCP servers.

Out of scope for the day-zero release:

- Hosting Kepler as a public multi-tenant service.
- Running untrusted agent code in the browser.
- Protecting a machine that is already compromised.

## Current controls

- Argon2id password hashing.
- Random 256-bit session tokens, stored as SHA-256 hashes.
- Bearer authentication on every product endpoint.
- Organization-scoped project and run access checks.
- Role checks for project creation and membership management.
- Typed request bodies and one JSON error shape.
- CORS allowlist through `KEPLER_CORS_ORIGIN`.
- SQLx parameterised queries; no string-built SQL with user input.
- Security headers and a same-origin API proxy in the nginx image.
- Docker services published on `127.0.0.1` by default.

## Known limitations

- The web client stores the bearer token in `sessionStorage`. A cross-site scripting defect in the
  client could read it. The planned fix is an HttpOnly, Secure, SameSite cookie with CSRF
  protection, while API clients keep bearer tokens. See `docs/decisions/0003-session-transport.md`.
- There is no login rate limiting yet.
- There is no audit log for authentication events yet.
- The control plane trusts the operator's network for database access.

## Operator guidance

- Change `POSTGRES_PASSWORD` and keep `.env` out of version control.
- Put Kepler behind TLS when it is reachable beyond localhost.
- Set `KEPLER_CORS_ORIGIN` to the exact web origin; do not use `*`.
- Run the API as a non-root user and keep the database port closed to the network.
- Back up the PostgreSQL volume before upgrading.
- Rotate any token that may have appeared in a log or screenshot.
