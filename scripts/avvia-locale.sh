#!/usr/bin/env bash
# Kepler su questa macchina: `avvia-locale.sh api` oppure `avvia-locale.sh ui`.
# Lo chiamano le unità systemd --user `kepler-api` e `kepler-ui`.
#
# Nessun segreto su disco: la password del database si legge dal container che la possiede e la
# credenziale fra interfaccia e API nasce in XDG_RUNTIME_DIR (memoria) a ogni accesso.
set -euo pipefail

radice="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
contenitore="${KEPLER_PG_CONTAINER:-kepler-local-pg}"
porta_db="${KEPLER_PG_PORT:-55440}"
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:$PATH"

cartella="${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR non impostata}/kepler"
mkdir -p "$cartella"
chmod 700 "$cartella"
if [[ ! -s "$cartella/credenziale" ]]; then
  nuova="$(umask 077 && mktemp "$cartella/nuova.XXXXXX")"
  head -c 32 /dev/urandom | base64 >"$nuova"
  # `ln` è atomico: se l'altro servizio è arrivato prima, vale la sua.
  ln "$nuova" "$cartella/credenziale" 2>/dev/null || true
  rm -f "$nuova"
fi
KEPLER_DESKTOP_CREDENTIAL="$(<"$cartella/credenziale")"
export KEPLER_DESKTOP_CREDENTIAL

variabile_db() {
  docker inspect "$contenitore" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n "s/^$1=//p"
}

case "${1:-}" in
  api)
    docker start "$contenitore" >/dev/null
    utente="$(variabile_db POSTGRES_USER)"
    password="$(variabile_db POSTGRES_PASSWORD)"
    export DATABASE_URL="postgres://${utente:-postgres}:$password@127.0.0.1:$porta_db/${KEPLER_PG_DATABASE:-kepler}"
    export KEPLER_HOST=127.0.0.1 KEPLER_PORT=18080
    export KEPLER_MODEL_BASE_URL="${KEPLER_MODEL_BASE_URL:-http://127.0.0.1:1919/v1}"
    export KEPLER_MODEL="${KEPLER_MODEL:-nvidia/nemotron-3-ultra-550b-a55b}"
    export KEPLER_WORKER_MODEL="${KEPLER_WORKER_MODEL:-opencode/openvidia/moonshotai/kimi-k3.1-pro}"
    # Chi controlla non deve essere lo stesso modello che ha scritto.
    export KEPLER_REVIEW_MODEL="${KEPLER_REVIEW_MODEL:-opencode/openvidia/nvidia/nemotron-3-ultra-550b-a55b}"
    cd "$HOME"
    exec "$radice/target/debug/kepler-api"
    ;;
  ui)
    export KEPLER_CONTROL_PLANE_URL=http://127.0.0.1:18080
    cd "$radice/desktop"
    # Solo dalla macchina stessa: è ciò che permette di collegare una cartella locale.
    exec node node_modules/tsx/dist/cli.mjs server.ts --host 127.0.0.1 --port 3000
    ;;
  *)
    echo "uso: $0 api|ui" >&2
    exit 2
    ;;
esac
