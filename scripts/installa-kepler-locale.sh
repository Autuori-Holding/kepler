#!/usr/bin/env bash
# Copia la build fatta ora in ~/.local/opt/kepler, dove il comando `kepler-desktop` la trova.
# Nessun segreto: la chiave la mette il launcher al lancio, leggendola dalla cassaforte.
set -euo pipefail

radice="$(cd "$(dirname "$0")/.." && pwd)"
sorgente="$radice/desktop/dist/linux-unpacked"
destinazione="${KEPLER_HOME:-$HOME/.local/opt/kepler}"

if [[ ! -x "$sorgente/kepler" ]]; then
  echo "Manca $sorgente/kepler: lancia prima 'pnpm build:electron' e 'electron-builder --linux dir'." >&2
  exit 1
fi

mkdir -p "$destinazione"
# rsync lascia i file vecchi che non esistono più nella build? No: --delete confronta con la nuova.
rsync -a --delete "$sorgente/" "$destinazione/"
# Il comando di avvio vive nel repo: installato qui, non copiato a mano.
install -Dm755 "$radice/scripts/kepler-desktop" "$HOME/.local/bin/kepler-desktop"
echo "Kepler installato in $destinazione (comando: kepler-desktop)"
