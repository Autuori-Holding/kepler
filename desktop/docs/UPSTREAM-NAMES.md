# Upstream names kept on purpose

The desktop app is a fork of yoji by Firecrawl (Apache-2.0). Every internal name now says Kepler:
the preload bridge (`window.kepler`), storage keys (`kepler.*`), environment variables
(`KEPLER_*`), build defines (`__KEPLER_*__`), the `app://kepler/` host and the card markers
(`kepler:ship`, `kepler:ask`, `kepler:close`).

The name yoji stays only where it points at the upstream project or at something we do not own:

- Attribution files: `README.md`, `NOTICE`, `LICENSE`, `THIRD_PARTY_NOTICES.md`, `TRADEMARKS.md`, `CHANGELOG.md`.
- Upstream addresses: `firecrawl/yoji` (the repository the OSS sync scripts publish to) and the `yoji.sh`, `yoji.dev`, `yoji.io` domains.

No user data exists under the old names: the app was renamed before it first ran as Kepler.
