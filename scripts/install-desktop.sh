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

# Keep the desktop launcher and menus on the official vector mark, not an old cached icon.
icons_dir="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
for icon in "$root"/desktop/resources/icons/*.png; do
  size="$(basename "$icon" .png)"
  install -Dm644 "$icon" "$icons_dir/$size/apps/kepler.png"
done
install -Dm644 "$root/desktop/src/renderer/src/assets/kepler/application-icon.svg" "$icons_dir/scalable/apps/kepler.svg"
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$icons_dir" >/dev/null 2>&1 || true
fi
echo "Kepler installed in $target_dir (command: kepler-desktop)"
