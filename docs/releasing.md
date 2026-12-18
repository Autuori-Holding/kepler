# Releasing Kepler

One repository, one number, one Linux build on the self-hosted runner. Mac and Windows are built by hand on the maintainer's machine.

## Two pipelines, and only one of them runs here

| Pipeline | Files | Where it runs |
| --- | --- | --- |
| Kepler's release | `.github/workflows/release.yml` at the root | this repository, on `soliso-autcir-kepler` |
| The open-source export of `desktop/` as `firecrawl/yoji` | `desktop/.github/workflows/` | the exported repository, on GitHub-hosted runners |

GitHub only reads the root `.github` in `StudioCentOS/kepler`, so the files under `desktop/.github` never run here. They are not dead: the export publishes `desktop/` as the root of the public repository, where they are that repository's CI and release pipeline. Their tests (`desktop/scripts/release.test.ts`, `desktop/src/main/acknowledgements.test.ts`) guard them here, so they stay.

Everything below is Kepler's pipeline.

## One version, in one file

`package.json` at the root owns the number. Three files follow it: `web/package.json`, `desktop/package.json` and `Cargo.toml` (`[workspace.package]`).

```
node scripts/version.mjs            # print the four numbers, exit 1 when they disagree
node scripts/version.mjs --set 0.2.0
```

CI runs the check in the Web job, so a pull request that changes one manifest and not the others stops there. The release workflow runs it again on the tag: the tag has to equal `v` plus the root version, or nothing is built.

## Cutting a release

1. Merge everything on `main` and wait for CI to be green on that commit.
2. Raise the number in one pull request, `node scripts/version.mjs --set 0.2.0`, and merge it.
3. Tag the merge commit and push the tag. `git tag v0.2.0 <sha> && git push origin v0.2.0`. Only the maintainer tags.
4. `.github/workflows/release.yml` builds the Linux packages on `soliso-autcir-kepler`, checks them and puts them in a draft release named after the tag.
5. Build Mac and Windows by hand on the maintainer's machine, and attach them to that draft. The commands are the ones in the workflow, with the same verify steps, from a checkout of the tag.
6. Download the AppImage from the draft and prove it answers, on this machine, before publishing:

   ```bash
   GEMINI_API_KEY="$(autcir-secrets get GEMINI_API_KEY)" \
     ./scripts/prove-appimage.mjs ~/Downloads/Kepler-0.1.2-linux-x86_64.AppImage
   ```

   The script starts an `Xvnc` display in the 600-899 range, runs the downloaded AppImage on it,
   clicks the composer, types a turn and presses Ctrl+Enter, then reads the answer the app stored in
   its own SQLite file. It exits 0 only when an `assistant` turn with text follows our `user` turn;
   `Not Found`, a missing provider, a blank window or a timeout are failures. It writes three
   screenshots to the profile directory (or to `KEPLER_PROOF_SHOTS`). The debugger is not used: a
   packaged build refuses `--remote-debugging-port` on purpose (`guard.ts`), because the console
   would reach the bridge as a signed-in user.

7. Read the draft, publish it. Publishing is the maintainer's decision, not the workflow's.

The Linux job refuses to build when the tag does not match the version, when the manifests disagree, or when an unsigned package carries `app-update.yml`. An unsigned build must not install its own updates.

## What the runner has to provide

The runner is an Arch Linux machine with the labels `self-hosted`, `soliso`, `autcir`, `kepler`. The
workflow installs pnpm and the Node dependencies; one system package is required beyond a base Arch
install:

- `libxcrypt-compat`. The `fpm` that electron-builder bundles carries a portable Ruby linked against
  the legacy `libcrypt.so.1`; Arch ships only `libcrypt.so.2`, so without the compat package the deb
  step dies with exit 127 (`ruby: error while loading shared libraries: libcrypt.so.1`). The AppImage
  is built before the deb and is unaffected. Install it once: `sudo pacman -S libxcrypt-compat`.

Ciro approved that package on 2026-12-10, after the v0.1.0 run stopped exactly there.

## What is automatic and what is not

| Step | Where | Automatic |
| --- | --- | --- |
| Linux AppImage and deb | self-hosted runner `soliso-autcir-kepler` | yes, on the tag |
| Draft release | same runner, after the build | yes, empty until the maintainer publishes |
| Mac zip and dmg | maintainer's Mac | no |
| Windows installer | maintainer's machine | no |
| Signing and notarisation | certificates held by the maintainer | no, and never in a repository secret |
| Publishing | maintainer | no |

The GitHub-hosted runners are blocked on this account by a billing lock, which is why the Linux build runs on our own machine and why Mac and Windows are manual.

`desktop/scripts/releaseAuto.mjs` (`pnpm release:tag`, `pnpm release:publish`) and the `ossSync` scripts belong to the export: they expect a sync App that opens pull requests and bots that tag them. On this side the tag and the publication are the maintainer's two commands above.

## Rolling back

A published release never changes. To withdraw one, delete the release and its tag, then cut the next version. A draft can be deleted at any time and nothing is lost except the uploaded files, which the runner can build again.

## What a 0.1.0 does not do

The desktop app talks to its own TypeScript backend on Express with SQLite. The Rust control plane in `crates/` is the canonical owner for the web client and is being migrated for the desktop (ADR 0006). Release notes for 0.1.0 say this in one line: two backends, one moving.
