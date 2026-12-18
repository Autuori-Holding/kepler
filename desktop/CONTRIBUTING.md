# Contributing to Kepler

Kepler ships a desktop beta for Arch and Omarchy. Windows and other Linux builds are previews. The phone app isn't part of the open-source release.

Use Node.js 24 or newer and the pnpm version pinned in `package.json`.

```sh
git clone https://github.com/StudioCentOS/kepler.git
cd kepler
pnpm install --frozen-lockfile
pnpm dev:electron
```

Run `pnpm typecheck`, `pnpm test`, and `pnpm build:electron` before opening a pull request. For UI changes, exercise the actual desktop flow and attach reproducible steps. If dependencies change, regenerate the notices with `pnpm notices`. Keep credentials and project data out of fixtures and screenshots.

Describe the behavior change and verification in English. Include the relevant issue and sign off each commit with `git commit -s` under the [Developer Certificate of Origin](https://developercertificate.org/).

Read [AGENTS.md](AGENTS.md) for mission execution and review. Use the private channel in [SECURITY.md](SECURITY.md) for vulnerability reports.
