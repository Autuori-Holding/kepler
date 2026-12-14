#!/usr/bin/env bash
# Kepler on this machine: `start-local.sh api` or `start-local.sh ui`.
# Meant to be called by two systemd --user units, `kepler-api` and `kepler-ui`.
#
# No secret is written to disk: the database password is read from the container that owns it, and the
# credential shared by interface and API is created in XDG_RUNTIME_DIR (memory) at each login.
set -euo pipefail

root="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
container="${KEPLER_PG_CONTAINER:-kepler-local-pg}"
db_port="${KEPLER_PG_PORT:-55440}"
export PATH="$HOME/.local/share/mise/shims:$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:/usr/bin:$PATH"

runtime="${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR is not set}/kepler"
mkdir -p "$runtime"
chmod 700 "$runtime"
credential="$runtime/credential"
if [[ ! -s "$credential" ]]; then
  fresh="$(umask 077 && mktemp "$runtime/new.XXXXXX")"
  head -c 32 /dev/urandom | base64 >"$fresh"
  # `ln` is atomic: if the other service got there first, its credential wins.
  ln "$fresh" "$credential" 2>/dev/null || true
  rm -f "$fresh"
fi
KEPLER_DESKTOP_CREDENTIAL="$(<"$credential")"
export KEPLER_DESKTOP_CREDENTIAL

db_variable() {
  docker inspect "$container" --format '{{range .Config.Env}}{{println .}}{{end}}' | sed -n "s/^$1=//p"
}

case "${1:-}" in
  api)
    docker start "$container" >/dev/null
    user="$(db_variable POSTGRES_USER)"
    password="$(db_variable POSTGRES_PASSWORD)"
    export DATABASE_URL="postgres://${user:-postgres}:$password@127.0.0.1:$db_port/${KEPLER_PG_DATABASE:-kepler}"
    export KEPLER_HOST=127.0.0.1 KEPLER_PORT=18080
    export KEPLER_MODEL_BASE_URL="${KEPLER_MODEL_BASE_URL:-http://127.0.0.1:1919/v1}"
    export KEPLER_MODEL="${KEPLER_MODEL:-nvidia/nemotron-3-ultra-550b-a55b}"
    export KEPLER_WORKER_MODEL="${KEPLER_WORKER_MODEL:-opencode/openvidia/moonshotai/kimi-k3.1-pro,opencode/openvidia/nvidia/nemotron-3-ultra-550b-a55b,opencode/openvidia/minimaxai/minimax-m3.1-flash}"
    # The reviewer must not be the model that wrote the change.
    export KEPLER_REVIEW_MODEL="${KEPLER_REVIEW_MODEL:-opencode/openvidia/nvidia/nemotron-3-ultra-550b-a55b}"
    cd "$HOME"
    exec "$root/target/debug/kepler-api"
    ;;
  ui)
    export KEPLER_CONTROL_PLANE_URL=http://127.0.0.1:18080
    cd "$root/desktop"
    # Loopback only: this is what allows a local folder to be connected.
    exec node node_modules/tsx/dist/cli.mjs server.ts --host 127.0.0.1 --port 3000
    ;;
  *)
    echo "usage: $0 api|ui" >&2
    exit 2
    ;;
esac
