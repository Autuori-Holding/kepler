#!/usr/bin/env bash
# Signs and notarizes a release's Mac build on the maintainer's Mac and attaches it to the draft release. The release
# workflow (.github/workflows/release.yml) builds the app unsigned from the tag and makes the draft with the Windows and
# Linux previews; no Apple signing key is ever given to it. This script takes that unsigned app from the workflow run,
# signs and notarizes it with the Developer ID in this Mac's keychain (scripts/sign.cjs), packages the dmg and zip, signs
# and notarizes the dmg (scripts/release-dmg.mjs), checks all of it and attaches it to the draft. docs/releasing.md has
# the steps around it.
#
#   pnpm release:mac v0.2.0
#   pnpm release:mac --check    checks this Mac can sign and notarize, without a tag, and changes nothing
#   bash scripts/release-mac.sh --build    what build:mac runs after building: packages a local build (below)
#
# Run it from a clean checkout of the release repository at the tag, with gh signed in with write access to the
# repository. The Developer ID, the App Store Connect key and the values that name them live only in the release
# keychain (docs/releasing.md, One-time setup), which stays locked and off the keychain search list. This script opens it
# only around the steps that sign and notarize, after dependencies are installed, and closes it again on every exit.
#
# If the tag changes a path that decides what runs here with the signing key since the previous v* tag, it stops until
# someone has read the change: at a terminal it asks, and otherwise it runs only with KEPLER_RELEASE_PATHS_OK set to the
# tag's commit. It never publishes the release; pnpm release:publish does that, after checking the draft's Mac files
# against dist/mac-digests.txt, which this script writes.
set -euo pipefail
# No trace and no automatic export, whatever the caller's shell set: the keychain's password must never be printed or
# reach a child's environment.
set +ax

tag=${1:-}
repo=${KEPLER_RELEASE_REPO:-StudioCentOS/kepler}
# --build hands the caller's own build settings to the packager. Nothing else here uses them.
[ "$tag" != --build ] || build_env=(KEPLER_SIGN_IDENTITY="${KEPLER_SIGN_IDENTITY:-}" APPLE_API_KEY="${APPLE_API_KEY:-}"
  APPLE_API_KEY_ID="${APPLE_API_KEY_ID:-}" APPLE_API_ISSUER="${APPLE_API_ISSUER:-}")
secrets=(KEPLER_TEAM_ID KEPLER_SIGN_IDENTITY APPLE_API_KEY_ID APPLE_API_ISSUER)
# The signing values come only from the release keychain. Nothing the shell exported is used or passed on.
unset "${secrets[@]}" APPLE_API_KEY
fail() {
  echo "release-mac: $*" >&2
  exit 1
}

# The release keychain. It holds the Developer ID (its key usable by codesign alone), the App Store Connect key and the
# values in secrets, stays locked and off the user's keychain search list at rest, and locks itself after 30 minutes
# unused and when the Mac sleeps. open_keychain unlocks it, puts it on the search list, where codesign and sign.cjs look
# for the identity, and writes the notary key to a file in this run's private directory. close_keychain undoes all
# three, and runs on every exit. Unattended, the keychain's password comes from the login keychain item
# kepler-release-unlock and reaches security only on its standard input, never on a command line or in an environment.
# Without that item, the run asks for the password at its terminal, keeps the keychain open until it ends, and stops at
# once when there is no terminal. Nothing here ever runs a security command that could make macOS show a prompt: no read
# reaches the release keychain before it is unlocked.
kc=$HOME/Library/Keychains/kepler-release.keychain-db
login_kc=$HOME/Library/Keychains/login.keychain-db
work=$(mktemp -d)
opened=
listed=
others=()
reopen=
at_terminal() { [ -t 0 ]; }

# open_keychain codesign opens it for codesign alone, without writing the notary key.
open_keychain() {
  local password line keychains was=$opened
  [ -f "$kc" ] || fail "there is no release keychain at ~/Library/Keychains/kepler-release.keychain-db (docs/releasing.md, One-time setup)."
  opened=1
  if password=$(security find-generic-password -s kepler-release-unlock -a "$USER" -w "$login_kc" 2> /dev/null); then
    [[ $password =~ ^[0-9a-f]{64}$ ]] || fail "the login keychain's kepler-release-unlock item isn't 64 hex characters (docs/releasing.md, One-time setup)."
    reopen=1
    printf 'unlock-keychain -p %s "%s"\n' "$password" "$kc" | security -i > /dev/null 2>&1 ||
      fail "the login keychain's kepler-release-unlock item doesn't unlock the release keychain (docs/releasing.md, One-time setup)."
  elif [ -z "$was" ]; then
    at_terminal || fail "there is no kepler-release-unlock item, so the release keychain opens only with its password typed at a terminal. Run this at the Mac (docs/releasing.md, One-time setup)."
    security unlock-keychain "$kc" || fail "the release keychain is still locked."
  fi
  password=
  keychains=$(security list-keychains -d user) || fail "can't read the keychain search list."
  others=()
  while IFS= read -r line; do
    line=${line#*\"}
    line=${line%\"}
    [ -z "$line" ] || [ "$line" = "$kc" ] || others+=("$line")
  done <<< "$keychains"
  listed=1
  security list-keychains -d user -s ${others[@]+"${others[@]}"} "$kc"
  [ "${1:-}" != codesign ] || return 0
  (umask 077 && security find-generic-password -s kepler-release -a APPLE_API_KEY_P8 -w "$kc" 2> /dev/null | base64 --decode > "$work/notary.p8") ||
    fail "store APPLE_API_KEY_P8 in the release keychain (docs/releasing.md, One-time setup)."
}

# Locks the release keychain again, unless no stored password could reopen it before the run ends.
close_keychain() {
  local status=0
  rm -f "$work/notary.p8"
  if [ -n "$listed" ]; then
    security list-keychains -d user -s ${others[@]+"${others[@]}"} ||
      { echo "release-mac: couldn't take the release keychain off the search list." >&2; status=1; }
    listed=
  fi
  if [ -n "$opened" ] && { [ -n "$reopen" ] || [ "${1:-}" = end ]; }; then
    security lock-keychain "$kc" ||
      { echo "release-mac: couldn't lock the release keychain. Lock it with security lock-keychain ~/Library/Keychains/kepler-release.keychain-db." >&2; status=1; }
    opened=
  fi
  return $status
}

trap 'close_keychain end; rm -rf "$work"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Reads the values that name the identity and the notary key, while the release keychain is open.
read_secrets() {
  local name value
  for name in "${secrets[@]}"; do
    if value=$(security find-generic-password -s kepler-release -a "$name" -w "$kc" 2> /dev/null); then
      printf -v "$name" %s "$value"
    fi
    [ -n "${!name:-}" ] || fail "store $name in the release keychain (docs/releasing.md, One-time setup)."
  done
}

# The paths that decide what runs on this Mac with the signing key. package.json's version changes every release, so
# that line alone doesn't count.
release_paths=(scripts/release-mac.sh scripts/sign.cjs scripts/release-dmg.mjs scripts/buildConfig.cjs scripts/fuses.mjs
  scripts/releaseAuto.mjs electron-builder.cjs package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc .pnpmfile.cjs)
check_release_paths() {
  local previous changed why answer
  previous=$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$sha^" 2> /dev/null) || previous=
  if [ -n "$previous" ]; then
    changed=$(git diff --numstat -I '^  "version": ' "$previous" "$sha" -- "${release_paths[@]}" |
      awk '$1 != 0 || $2 != 0 { printf "%s%s", sep, $3; sep = ", " }')
    [ -n "$changed" ] || return 0
    why="release-critical paths changed since $previous ($changed)"
  else
    why="there is no earlier v* tag to compare its release-critical paths with"
  fi
  [ "${KEPLER_RELEASE_PATHS_OK:-}" = "$sha" ] && return 0
  # Unattended, this one line is what the automation relays to the maintainer.
  [ -t 0 ] || fail "stopped before signing $tag: $why. Read them, then run again with KEPLER_RELEASE_PATHS_OK=$sha to sign $tag."
  echo "release-mac: $why." >&2
  read -r -p "Type $tag to sign it anyway: " answer
  [ "$answer" = "$tag" ] || fail "stopped: $tag isn't signed."
}

[[ $tag =~ ^v[0-9] || $tag = --check || $tag = --build ]] || fail "usage: pnpm release:mac v<version>, or pnpm release:mac --check"
[ "$(uname -s) $(uname -m)" = "Darwin arm64" ] || fail "run this on an Apple Silicon Mac."
cd "$(dirname "$0")/.."

if [ "$tag" = --check ]; then
  open_keychain
  read_secrets
  [[ $KEPLER_SIGN_IDENTITY == *"($KEPLER_TEAM_ID)" ]] || fail "KEPLER_SIGN_IDENTITY doesn't end in ($KEPLER_TEAM_ID)."
  settings=$(security show-keychain-info "$kc" 2>&1)
  [[ $settings == *lock-on-sleep* && $settings == *timeout=* ]] || fail "the release keychain doesn't lock on its own. Run security set-keychain-settings -l -u -t 1800 ~/Library/Keychains/kepler-release.keychain-db."
  identities=$(security find-identity -v -p codesigning "$kc")
  [[ $identities == *"\"$KEPLER_SIGN_IDENTITY\""* ]] || fail "the release keychain has no valid \"$KEPLER_SIGN_IDENTITY\"."
  identities=$(security find-identity -p codesigning "$login_kc")
  [[ $identities != *"\"$KEPLER_SIGN_IDENTITY\""* ]] || fail "the login keychain still has \"$KEPLER_SIGN_IDENTITY\". Delete it there once it's in the release keychain (docs/releasing.md)."
  # A headless shell can't answer a keychain prompt, so the identity has to sign without one.
  cp /usr/bin/true "$work/probe"
  codesign --force --sign "$KEPLER_SIGN_IDENTITY" --timestamp=none "$work/probe" 2> /dev/null || fail "codesign can't use \"$KEPLER_SIGN_IDENTITY\" without a prompt. Allow it once with security set-key-partition-list (docs/releasing.md)."
  xcrun notarytool history --key "$work/notary.p8" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER" > /dev/null || fail "notarytool doesn't accept the App Store Connect key."
  close_keychain
  [ "$(gh api "repos/$repo" --jq .permissions.push)" = true ] || fail "gh isn't signed in with write access to $repo."
  if [ -n "$reopen" ]; then
    echo "release-mac: this Mac is ready to sign and notarize releases of $repo as $KEPLER_SIGN_IDENTITY, unattended. The release keychain is locked again."
  else
    echo "release-mac: this Mac is ready to sign and notarize releases of $repo as $KEPLER_SIGN_IDENTITY, once someone unlocks the release keychain at the Mac before each run. It is locked again."
  fi
  exit 0
fi

# build:mac packages what it just built. A build whose Developer ID is only in the release keychain (scripts/buildConfig.cjs)
# is packaged with the keychain open for codesign alone: no notary key from it, and locked again afterwards. Any other
# build is packaged as before, without touching the release keychain.
if [ "$tag" = --build ]; then
  [ "${KEPLER_RELEASE:-}" != 1 ] || fail "build:mac doesn't build releases. Unset KEPLER_RELEASE (docs/releasing.md)."
  identity=$(env "${build_env[@]}" node -p "require('./scripts/buildConfig.cjs').signIdentity")
  if [[ $identity == "Developer ID Application: "* ]] && [ -f "$kc" ] && ! security find-identity -p codesigning | grep -qF "\"$identity\""; then
    open_keychain codesign
    env "${build_env[@]}" pnpm exec electron-builder --mac --arm64
    close_keychain
  else
    env "${build_env[@]}" pnpm exec electron-builder --mac --arm64
  fi
  exit 0
fi

version=$(node -p "require('./package.json').version")
[ "$tag" = "v$version" ] || fail "$tag doesn't match package.json version $version. Check out $tag first."
sha=$(gh api "repos/$repo/commits/$tag" --jq .sha) || fail "$repo has no tag $tag."
[ "$(git rev-parse HEAD)" = "$sha" ] || fail "this checkout isn't $tag of $repo ($sha)."
[ -z "$(git status --porcelain)" ] || fail "this checkout has changes. Sign from a clean checkout of $tag."
check_release_paths

assert_draft() {
  local draft
  draft=$(gh release view "$tag" -R "$repo" --json isDraft --jq .isDraft) || fail "$repo has no draft release $tag yet. Wait for the release workflow's draft job first."
  [ "$draft" = true ] || fail "release $tag is already published, and published releases don't change. Cut a new version."
}
assert_draft

run=$(gh run list -R "$repo" --workflow release.yml --commit "$sha" --status success --json databaseId,headBranch \
  --jq "[.[] | select(.headBranch == \"$tag\")][0].databaseId // empty")
[ -n "$run" ] || fail "no successful release workflow run for $tag."

echo "release-mac: taking the unsigned app from run $run"
gh run download "$run" -R "$repo" -n kepler-mac-unsigned -D "$work"
tar -C "$work" -xf "$work/kepler-app.tar"
app="$work/Kepler.app"
[ "$(plutil -extract CFBundleShortVersionString raw "$app/Contents/Info.plist")" = "$version" ] || fail "run $run built another version."

# No dependency's install script runs on the signing Mac. Only the packager and Kepler's own signing scripts run below.
pnpm install --frozen-lockfile --ignore-scripts
rm -rf dist

open_keychain
read_secrets
signing=(KEPLER_TEAM_ID="$KEPLER_TEAM_ID" KEPLER_SIGN_IDENTITY="$KEPLER_SIGN_IDENTITY" APPLE_API_KEY="$work/notary.p8"
  APPLE_API_KEY_ID="$APPLE_API_KEY_ID" APPLE_API_ISSUER="$APPLE_API_ISSUER")
export KEPLER_RELEASE=1 KEPLER_RELEASE_REPO="$repo"
env "${signing[@]}" node scripts/sign.cjs "$app"
close_keychain
# The packager runs with the release keychain locked and off the search list.
pnpm exec electron-builder --mac --arm64 --prepackaged "$app" --publish never
open_keychain
env "${signing[@]}" node scripts/release-dmg.mjs
close_keychain

# The zip is what installed copies update from, so its app is checked as well as the one the dmg was made from.
mkdir "$work/zip"
ditto -x -k dist/*-mac.zip "$work/zip"
zipped="$work/zip/Kepler.app"
release_id=$(node -p "require('./scripts/buildConfig.cjs').RELEASE_APP_ID")
for bundle in "$app" "$zipped"; do
  codesign --verify --deep --strict --verbose=2 "$bundle"
  spctl --assess --type execute --verbose "$bundle"
  xcrun stapler validate "$bundle"
  test -f "$bundle/Contents/Resources/app-update.yml" || fail "$bundle has no app-update.yml."
  for f in LICENSE NOTICE THIRD_PARTY_NOTICES.md THIRD_PARTY_LICENSES.txt LGPL-3.0.txt GPL-3.0.txt Inter-OFL.txt GeistMono-OFL.txt; do
    test -s "$bundle/Contents/Resources/licenses/$f" || fail "$bundle is missing licenses/$f (kepler › Acknowledgements)."
  done
  [ "$(plutil -extract CFBundleIdentifier raw "$bundle/Contents/Info.plist")" = "$release_id" ] || fail "$bundle isn't $release_id."
  node scripts/fuses.mjs "$bundle/Contents/Frameworks/Electron Framework.framework/Electron Framework" --asar-integrity
done
xcrun stapler validate dist/*.dmg
for signed in "$app" "$zipped" dist/*.dmg; do
  team=$(codesign -dv --verbose=2 "$signed" 2>&1 | sed -n 's/^TeamIdentifier=//p')
  [ "$team" = "$KEPLER_TEAM_ID" ] || fail "$signed is signed by team ${team:-none}, not KEPLER_TEAM_ID."
done

# pnpm release:publish checks the draft's Mac files against these.
(cd dist && shasum -a 256 *.dmg *-mac.zip *-mac.zip.blockmap latest-mac.yml) > dist/mac-digests.txt
assert_draft
gh release upload "$tag" -R "$repo" --clobber dist/*.dmg dist/*-mac.zip dist/*-mac.zip.blockmap dist/latest-mac.yml
# The same dmg under a version-free name, so releases/latest/download/kepler-mac-arm64.dmg always serves the newest.
cp dist/*.dmg "$work/kepler-mac-arm64.dmg"
gh release upload "$tag" -R "$repo" --clobber "$work/kepler-mac-arm64.dmg"
echo "release-mac: the signed Mac build is on the draft $tag. Read the notes on https://github.com/$repo/releases, then publish it from this checkout with pnpm release:publish $tag."
