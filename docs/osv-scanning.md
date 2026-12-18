# OSV lockfile scanning

`scripts/osv-scan.mjs` produces a dependency vulnerability report from `Cargo.lock` (crates.io)
and `desktop/pnpm-lock.yaml` (npm) using the free, keyless OSV batch API. It is an optional report job:
Kepler's core makes no network call to OSV and keeps working offline.

```bash
node scripts/osv-scan.mjs                 # human report on stdout
node scripts/osv-scan.mjs --json --out osv-report.json
node scripts/osv-scan.mjs --fail-on-vulns  # exit 1 when findings exist (CI optional)
node scripts/osv-scan.mjs --cargo Cargo.lock --pnpm desktop/pnpm-lock.yaml
```

Each finding includes the package (`ecosystem/name@version`), OSV id, aliases, summary, severity
and the advisory source URL (the first `ADVISORY` reference, an advisory page, or the OSV entry
URL). Queries are sent in batches of at most 500 without an API key. Local/workspace Cargo
packages without a crates.io source are skipped; pnpm package and snapshot keys are deduplicated.

Tests (`scripts/osv-scan.test.mjs`, run by the CI hygiene job) use fixtures and a fake transport;
they never call the real service. Run the real scan from time to time or in a scheduled job outside
the core test gate.
