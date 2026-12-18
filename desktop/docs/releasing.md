# Releasing Kepler

Official Mac builds are signed with a Developer ID, notarized by Apple, and published on GitHub Releases. Installed Mac copies update themselves from there. The same release carries unsigned **previews** for Windows and Linux, with update behavior described in [Windows and Linux previews](#windows-and-linux-previews).

A release happens in two places:

- **The maintainer's Mac** tags the release as the maintainer when a sync pull request merges (`pnpm release:tag`). Later it signs and notarizes the Mac build and attaches it to the draft release (`pnpm release:mac`, `scripts/release-mac.sh`), then publishes it (`pnpm release:publish`).
- **GitHub Actions** builds everything from the tag, unsigned, with no secrets (`.github/workflows/release.yml`), and wakes the maintainer's Mac when main moves (`.github/workflows/release-notify.yml`). The Developer ID certificate and the notary key live only there. They never go into GitHub: not into the `release` environment, and not into any repository secret or variable.

One maintainer runs releases. Merging a sync pull request is the one step they take: every sync pull request already carries the version its merge releases, and everything after the merge can run unattended.

## One-time setup

Every installed copy trusts whatever a published release carries, so the repository settings below are part of the release, not optional hardening. A repository admin sets them once, before the first tag.

1. **Immutable releases.** Settings → General → Releases: turn on **Enable release immutability**. A published release's assets and tag can then never be replaced, so nobody can swap `latest-mac.yml` or the zip of a release that installed copies already trust. The workflow and `pnpm release:mac` also refuse to upload to a release that is already published. Immutability doesn't stop a *new* release: whoever can publish one could put an older signed build in it under a higher version, and installed Macs would take it. Only the tag rulesets below and the checks in `pnpm release:publish` stand in the way of that.
2. **The `release` environment.** Settings → Environments → New environment → `release`:
   - **No required reviewers.** The maintainer's merge of a sync pull request is the approval: only maintainers can create a `v*` tag, `pnpm release:tag` tags only those merges, and main takes nothing without a reviewed pull request. Leave **Allow administrators to bypass configured protection rules** off.
   - **Deployment branches and tags:** choose **Selected branches and tags** and add one rule, of type tag, with the pattern `v*`. Add no branch rule. A run from a branch, including a manual run on one, then never reaches the job that makes the draft.
   - Add no secrets or variables. The workflow needs none.
3. **Tag rulesets.** Settings → Rules → Rulesets, two tag rulesets targeting `v*`, enforcement **Active**:
   - one with **Restrict updates** and **Restrict deletions** and an empty bypass list, so no tag ever moves;
   - one with **Restrict creations**, whose bypass list holds only the maintainers. No bot or app, the sync App included, may create a `v*` tag.
4. **The `release-notify` environment**, which wakes the maintainer's Mac. Settings → Environments → New environment → `release-notify`: **Deployment branches and tags** → **Selected branches and tags**, one branch rule, `main`. Add the secret `RELEASE_READY_WEBHOOK`, the URL release-notify.yml posts `{repository, sha}` to after each push to main. Then set the repository variable `RELEASE_ON_MERGE` to `true`. Until then the workflow is skipped, and merges release nothing on their own.
5. **The maintainer's Mac.** It needs Xcode's command line tools, Node and pnpm, `gh` signed in with write access to the repository, and a **release keychain**: a keychain of its own that holds the **Developer ID Application** certificate and its private key, the **App Store Connect API key** (`AuthKey_XXXX.p8`, Developer role or higher, which notarytool signs in with) and the values in the table below. Nothing else on the Mac keeps a copy: not the login keychain, not a file, not a shell profile.

   The release keychain stays locked and off the keychain search list, and it locks itself after 30 minutes unused and when the Mac sleeps. `pnpm release:mac` opens it only around the two steps that sign and notarize, after dependencies are installed and with the packager run in between closed. Opening it unlocks it, puts it on the search list, where codesign looks for the identity, and writes the notary key to a file in a temporary directory only the maintainer's account can read. Closing it deletes that file, takes the keychain off the search list and locks it. A trap closes it on every exit, error, interrupt and hangup.

   To run unattended, the script needs the keychain's password. It's a random one that nobody types, kept in the **login** keychain as the item `kepler-release-unlock`, which trusts only `/usr/bin/security`. The script reads it there and hands it to `security -i` on standard input, so it never appears on a command line, in an environment or in a log. Set all of it up once, at the Mac:

   ```sh
   kc=~/Library/Keychains/kepler-release.keychain-db
   login=~/Library/Keychains/login.keychain-db
   # security -i reads each command on its standard input, so no password below reaches a command line.
   pw=$(openssl rand -hex 32)
   printf 'create-keychain -p %s "%s"\n' "$pw" "$kc" | security -i
   printf 'add-generic-password -s kepler-release-unlock -a %s -T /usr/bin/security -w %s "%s"\n' "$USER" "$pw" "$login" | security -i
   # create-keychain adds the keychain to the search list; take it off again.
   security list-keychains -d user | grep -v kepler-release.keychain | xargs security list-keychains -d user -s
   security set-keychain-settings -l -u -t 1800 "$kc"
   # Apple's Developer ID intermediate certificate (public), so codesign can build the chain from any keychain.
   curl -fsSLO https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer && security import DeveloperIDG2CA.cer -k "$login"
   security import DeveloperID.p12 -k "$kc" -x -T /usr/bin/codesign   # asks for the .p12's password
   printf 'set-key-partition-list -S apple-tool:,apple:,codesign: -s -k %s "%s"\n' "$pw" "$kc" | security -i
   printf 'add-generic-password -s kepler-release -a APPLE_API_KEY_P8 -T /usr/bin/security -w %s "%s"\n' "$(base64 < AuthKey_XXXX.p8 | tr -d '\n')" "$kc" | security -i
   for name in KEPLER_TEAM_ID KEPLER_SIGN_IDENTITY APPLE_API_KEY_ID APPLE_API_ISSUER; do
     read -r -p "$name: " value
     printf 'add-generic-password -s kepler-release -a %s -T /usr/bin/security -w "%s" "%s"\n' "$name" "$value" "$kc" | security -i
   done
   security lock-keychain "$kc"
   unset pw value
   security delete-identity -c "<KEPLER_SIGN_IDENTITY>" "$login"   # if the certificate was ever installed there
   rm DeveloperID.p12 AuthKey_XXXX.p8 DeveloperIDG2CA.cer
   ```

   `-x` makes the Developer ID's private key non-extractable, so even with the keychain unlocked it can be used on this Mac but not exported from it. `-T /usr/bin/codesign` lets codesign alone use that key, and `set-key-partition-list` lets it do so without a prompt. macOS counts `/usr/bin/codesign` in the `apple:` partition, so the list needs `apple-tool:,apple:,codesign:`; with `codesign:` alone, every signing run asks for the keychain password, and each generic password trusts only `/usr/bin/security`, which is how `pnpm release:mac` reads it. Keep the source copies of the .p12 and the .p8 where your team keeps secrets, not on this Mac.

   **What this protects, and what it doesn't.** Between releases, the signing key and the notary key can't be used or read by a process that only finds what's already unlocked, by anything that can read files but not run commands, or from a backup, and the private key can never leave the Mac. During a release, everything but the two signing steps runs with the keychain locked. But any process running as the maintainer while they're logged in can read `kepler-release-unlock` through `/usr/bin/security`, as the script does, then unlock the keychain and sign or notarize with it, at any time. A process that gets SIGKILL can't run its trap either; the keychain then locks itself after 30 minutes or when the Mac sleeps, and the next run puts the search list right. Only a password kept outside the Mac closes that gap, at the cost of someone at the Mac for every release.

   **Never ask a locked release keychain anything.** Any `security` command that reads the release keychain while it's locked, even one that only looks (`show-keychain-info`, `find-identity`, `find-generic-password`, `dump-keychain`), makes macOS ask for its password in a dialog on the Mac's screen, and an unattended run can't answer it. Unlock it first, from `kepler-release-unlock` on standard input as `pnpm release:mac` does, or don't touch it. Never add it to the search list by hand either: anything that searches the list would then find it, locked.

   **Attended instead.** To make every release wait for the maintainer, set `pw` with `read -r -s -p 'Release keychain password: ' pw` instead of `openssl`, and skip the `add-generic-password -s kepler-release-unlock` line. To switch later, read the current password with `security find-generic-password -s kepler-release-unlock -w`, change it with `security set-keychain-password "$kc"` and delete the item with `security delete-generic-password -s kepler-release-unlock "$login"`. Without the item, `pnpm release:mac` asks for the keychain's password at its terminal, keeps the keychain open until the run ends, and locks it. With no terminal, as in an unattended run, it stops at once with one line, and never asks macOS to show a dialog.

   `pnpm release:mac --check` checks all of it without a tag, says whether releases run unattended or attended, and leaves the keychain locked. It also fails while the login keychain still has the Developer ID or the release keychain doesn't lock on its own.

| Name | What it is |
| --- | --- |
| `KEPLER_TEAM_ID` | The 10-character Apple team id releases are signed with. Releases fail unless the identity and every signature (the app, the zip's app and the dmg) are on this team. |
| `KEPLER_SIGN_IDENTITY` | The certificate's full name as Keychain Access shows it, `Developer ID Application: Example Inc (TEAMID)`. It must end in `(KEPLER_TEAM_ID)`. |
| `APPLE_API_KEY_P8` | The App Store Connect API key (.p8) itself, base64 on one line. While the keychain is open, `pnpm release:mac` writes it to a file only the maintainer's account can read and passes that file's path to the signing steps as `APPLE_API_KEY`. |
| `APPLE_API_KEY_ID` | That key's id. |
| `APPLE_API_ISSUER` | The issuer id shown above the keys list in App Store Connect. |

Releases always ship as `com.firecrawl.kepler` (`RELEASE_APP_ID` in scripts/buildConfig.cjs). It's fixed in code so that nobody can change it from the settings: a new id resets each user's macOS permissions (microphone, notifications) and breaks updates for earlier installs. No other build may use that id, and the release certificate should never sign anything but releases. macOS installs an update only when its bundle id and team match the running app, so a build under the release id and team counts as an official update.

## Cutting a release

1. **Merge a sync pull request.** The sync sets each one's package.json `version` to the version its merge releases: the latest `v*` tag with its patch raised by one, unless the private repository asks for a higher one. Its first line names it, "Merging this releases v0.2.1". To merge one without a release, add the `no release` label first. A sync labelled `no release`, by KEPLER_SYNC_NO_RELEASE or because an open sync pull request already has the label, keeps main's version instead, so main never names a version with no release, and the next sync that releases still takes the latest tag plus one.
2. **release-notify.yml** tells the maintainer's Mac that main moved, and the Mac runs `pnpm release:tag <sha>` as the maintainer. It checks that the commit is a sync pull request's merge into main, without that label, and that the version in its package.json is above every `v*` tag. It then creates the tag `v0.2.1` through gh, which starts release.yml (a tag a person creates starts workflows; one made with a workflow's own token wouldn't). `--dry-run` prints what it would tag. If the version is taken, it fails and tags nothing: sync again, and the next sync pull request takes the next version. Running it again for a commit it already tagged changes nothing. A maintainer can also run release.yml by hand from the Actions tab: choose the tag, not a branch, under **Use workflow from**.
3. The **build** job checks that the run is on a `v*` tag, that the tag still points at the commit the run started from and that it matches package.json's version. Then it installs and builds the Mac app unsigned, checks its licence files, updater settings, bundle id, version and Electron fuses (`scripts/fuses.mjs`), and keeps it for a week as the `kepler-mac-unsigned` artifact.
4. Beside it, the **windows** and **linux** jobs build the previews the same way, and check their licence files, their updater settings and their Electron fuses. None of the three jobs has a secret or the `release` environment, and each has a read-only token.
5. The **draft** job creates a **draft** release for the tag, with generated notes, and attaches the previews, each also under a version-free name (below). It installs nothing, runs no repository code and is given no secret. The previews also stay on the workflow run as artifacts for a week, for `pnpm release:publish` to check the draft against.
6. On the maintainer's Mac, sign the Mac build and publish. See [Signing the Mac build](#signing-the-mac-build).
7. Installed copies only see published releases. Once published, the release can't change: the workflow and `pnpm release:mac` refuse to upload to it, and to fix a release you cut a new version.

Each release also carries `kepler-mac-arm64.dmg`, `kepler-win-x64-setup.exe`, `kepler-linux-x86_64.AppImage`, `kepler-linux-amd64.deb` and `kepler-linux-x86_64.rpm`, copies of its downloads without the version in their names. `https://github.com/firecrawl/yoji/releases/latest/download/<name>` therefore always serves the release GitHub marks latest, whatever its tag, so a download page can link it once and never change. The Mac feed keeps naming the versioned files.

## Signing the Mac build

In a clean checkout of the repository at the tag, on the maintainer's Mac with the release keychain from [One-time setup](#one-time-setup):

```sh
git fetch --tags && git checkout v0.2.0
pnpm release:mac v0.2.0
pnpm release:publish v0.2.0
```

These run without anyone at the Mac. `RELEASE_READY_WEBHOOK` starts the job there that runs `pnpm release:tag`, waits for the draft, and runs these. If the Mac is asleep or offline, the release waits: untagged, or as a draft nobody sees. The unsigned app and the previews are kept for a week; after that, re-run the tag's workflow run to make them again, which replaces the draft's previews too.

`scripts/release-mac.sh` then:

1. Checks that the checkout is clean and is the tag's commit, that the tag matches package.json's version, and that the release is still a draft.
2. Compares the paths that decide what runs on the signing Mac (`scripts/release-mac.sh`, `scripts/sign.cjs`, `scripts/release-dmg.mjs`, `scripts/buildConfig.cjs`, `scripts/fuses.mjs`, `scripts/releaseAuto.mjs`, `electron-builder.cjs`, `package.json` apart from its version, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.npmrc` and `.pnpmfile.cjs`) with the previous `v*` tag. If any changed, or there is no earlier tag, it stops until someone has read the change: at a terminal it asks for the tag, and unattended it stops unless `KEPLER_RELEASE_PATHS_OK` is the tag's full commit sha. Unattended, it stops with one line that names the tag, the previous tag, the changed paths and the exact `KEPLER_RELEASE_PATHS_OK=<sha>` to run again with. The automation never sets `KEPLER_RELEASE_PATHS_OK` itself: it relays that line to the maintainer, who reads the change and then either sets it or tells the automation to go. A change to `release-mac.sh` itself can remove this check, so read that file's diff before anything else.
3. Downloads the unsigned app from the workflow run that built the tag, and checks its version.
4. Installs dependencies with `--ignore-scripts`, so no dependency's install script runs on the signing Mac. Only pnpm (pinned with its sha512 in package.json's `packageManager`), the packager and Kepler's own scripts run after that.
5. Opens the release keychain (see [One-time setup](#one-time-setup)), reads the signing values from it and passes them only to the two steps that sign and notarize. A signing value the shell exported is ignored.
6. Signs the app: `scripts/sign.cjs` signs every binary in it with the hardened runtime, checks that codesign reports `KEPLER_TEAM_ID`, and notarizes and staples it. Then it closes the keychain.
7. Packages the dmg and zip around the signed app with electron-builder, with the keychain closed. Then it opens the keychain again, `scripts/release-dmg.mjs` signs, notarizes and staples the dmg and updates `latest-mac.yml` to match it, and it closes the keychain.
8. Checks the app, the app inside the zip and the dmg with `codesign`, `spctl` and `stapler`, including their team and bundle id, and checks both apps for the release fuses.
9. Records the sha256 of the dmg, the zip, the zip's block map and `latest-mac.yml` in `dist/mac-digests.txt`, then attaches them to the draft, and the dmg again as `kepler-mac-arm64.dmg`.

It never publishes the release. If a step fails, fix the cause and run it again: it replaces what it attached before.

`pnpm release:publish` (`scripts/releaseAuto.mjs`) publishes it, from the same checkout, only when all of this holds:

- the release is still a draft, and holds exactly the files above, versioned and version-free, and nothing else;
- each preview has the sha256 of the file the tag's release workflow run built (it downloads the run's artifacts to compare) and was uploaded by `github-actions[bot]`;
- each Mac file has the sha256 `dist/mac-digests.txt` records and was uploaded by the maintainer: `KEPLER_RELEASE_MAINTAINER`, or the account `gh` is signed in as when that's unset;
- each version-free copy is the same file as the download it copies;
- its tag is the merge commit of a sync pull request into main, opened by the sync App (`KEPLER_SYNC_BOT`, `kepler-sync[bot]` unless set).

Then it marks it the latest release, checks that GitHub agrees, and checks the files once more. Until that one call, nothing is public. `pnpm release:tag` takes only the same kind of sync pull request.

## How updates work

The Mac app uses electron-updater against GitHub Releases. It checks at launch and every 6 hours, downloads in the background, and installs when you quit. macOS shows a notification once an update is ready.

electron-updater follows whichever release GitHub calls latest, whatever its tag. Kepler downloads an update only when that release's tag is `v` followed by the update's own version (`v0.2.1` for 0.2.1), so an update has to come from a tag the rulesets above protect (`src/main/updates.ts`).

Updates are on only in Mac release builds. The workflow builds them with `KEPLER_RELEASE=1`, which gives electron-builder a publish target, so the app ships `Contents/Resources/app-update.yml`. A build made any other way, such as `pnpm build:mac` on your own Mac, has no such file, never checks for updates, and can't be replaced by an official release.

A build without the updater can still be replaced on disk, by installing a newer build over it while Kepler runs. The running app keeps the code it opened at launch, so it compares its own build id with `Resources/build-id` (a fresh id each build, written outside `app.asar`) when a window gains focus and every 5 minutes. When they differ, the main window shows an Update available card, and the Kepler menu gains Restart to Update; either quits and reopens Kepler on the installed build (`src/main/bundle.ts`). Builds with `app-update.yml` leave this to the updater, and development runs never show it.

An update is checked twice: electron-updater compares the zip's sha512 with `latest-mac.yml`, and macOS refuses an app whose bundle id or team differs from the running one. The first proves only that the download is intact, since both files come from the same release. The second is what ties an update to its publisher: only the maintainer's Mac holds the Developer ID that signs releases, and no copy of it is in GitHub. Neither check compares versions, so a new release that carries an older signed build under a higher version would roll installed copies back. Immutable releases don't prevent that; who can create a `v*` tag and publish a release does.

## Building and notarizing locally

`pnpm build:mac` gives an ad-hoc build unless `KEPLER_SIGN_IDENTITY` names a Developer ID certificate in your keychain. To notarize a local build too, export `APPLE_API_KEY` (the path to the .p8 file), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER` before you build. scripts/sign.cjs then notarizes and staples the app after signing it. With `APPLE_API_KEY` unset, nothing is sent to Apple.

On the maintainer's Mac, the private build's Developer ID (private/build.json) lives only in the release keychain. When the identity a build signs with is a Developer ID that no keychain on the search list holds, and the release keychain exists, `pnpm build:mac` packages the app with the release keychain open for codesign alone, the same way `pnpm release:mac` opens it (unattended through `kepler-release-unlock`), and locks it again afterwards. It takes no notary key from it, so the build is notarized only when you export `APPLE_API_KEY` yourself. Every other build packages without touching the release keychain.

Don't set `KEPLER_RELEASE=1` for a local build. It turns updates on, and sign.cjs leaves such a build unsigned for `pnpm release:mac` to sign. `KEPLER_RELEASE=1 node scripts/sign.cjs <app>` signs only as `KEPLER_SIGN_IDENTITY` on team `KEPLER_TEAM_ID`, refuses the private build's team, and won't notarize unless codesign reports that team.

Mac builds are Apple Silicon only. `pnpm build:win` builds the Windows preview below on Windows (elsewhere it also needs Wine), and `pnpm build:linux` the Linux ones on any OS; the rpm needs `rpmbuild` (`apt-get install rpm` on Debian and Ubuntu).

## Windows and Linux previews

| File | What it is | Updates |
| --- | --- | --- |
| `Kepler-<version>-win-x64-setup.exe` | Per-user NSIS installer, unsigned | Off |
| `Kepler-<version>-linux-x86_64.AppImage` | Portable Linux build | Verified replacement for the per-user launcher |
| `kepler_<version>_amd64.deb` | Debian and Ubuntu package | Off |
| `kepler-<version>.x86_64.rpm` | Fedora and openSUSE package | Off |

The Windows installer isn't code-signed, and won't be: Kepler is open source, so you can read and build what you run. SmartScreen shows "Windows protected your PC" on the first run (More info, then Run anyway).

Windows, deb and rpm use manual downloads. Arch packages update through pacman. On Linux x86_64, Kepler can replace the per-user launcher AppImage at `~/.local/share/kepler/Kepler.AppImage` after GitHub CLI verifies both the immutable release and its selected asset. Kepler saves a backup before replacing the launcher file. A portable AppImage launched from another path updates manually.

The release fails unless every preview has the release fuses: no RunAsNode, no `NODE_OPTIONS`, no `--inspect`, the app loads only from its asar, and file:// pages get no extra privileges, plus embedded asar integrity on Windows. `scripts/sign.cjs` sets them.

## Kepler Linux release verification

Enable immutable releases on `StudioCentOS/kepler` before publishing. Restrict creation of release tags and access to the release environment to the maintainers. The release workflow attaches a signed GitHub build attestation to the published asset digest.

From a machine with an authenticated GitHub CLI, verify both the immutable release asset and its build provenance. Substitute the actual tag and filename.

```sh
tag=v0.1.5-beta.5
asset=Kepler-0.1.5-beta.5-linux-x86_64.AppImage
gh release verify "$tag" --repo StudioCentOS/kepler
gh release verify-asset "$tag" "$asset" --repo StudioCentOS/kepler
gh attestation verify "$asset" --repo StudioCentOS/kepler \
  --signer-workflow StudioCentOS/kepler/.github/workflows/release.yml \
  --source-ref "refs/tags/$tag" --deny-self-hosted-runners
```

The per-user AppImage updater runs these checks before replacing the launcher. An Arch package remains under pacman. Verify an upgrade with disposable application data before reviewer approval.
