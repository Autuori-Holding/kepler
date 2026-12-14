#!/usr/bin/env bash
# Copies the desktop build just made into ~/.local/opt/kepler, where `kepler-desktop` looks for it.
# No secret is stored: the launcher reads the model key at start.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
source_dir="$root/desktop/dist/linux-unpacked"
target_dir="${KEPLER_HOME:-$HOME/.local/opt/kepler}"

if [[ ! -x "$source_dir/kepler" ]]; then
  echo "Missing $source_dir/kepler: run 'pnpm build:electron' and 'electron-builder --linux dir' first." >&2
  exit 1
fi

mkdir -p "$target_dir"
# --delete removes files that the new build no longer has.
rsync -a --delete "$source_dir/" "$target_dir/"
# The launcher lives in the repository and is installed from here, never copied by hand.
install -Dm755 "$root/scripts/kepler-desktop" "$HOME/.local/bin/kepler-desktop"
echo "Kepler installed in $target_dir (command: kepler-desktop)"
