#!/usr/bin/env bash
# Lo stack locale dell'Orchestrator: PostgreSQL di prova, kepler-api e il modello.
#
# Serve per usare Kepler stasera sul PC: il control plane tiene il thread dell'Orchestrator in
# Postgres e parla un endpoint OpenAI-compatible. OpenVidia (localhost:1919) e' l'endpoint libero.
#
# Non e' la forma definitiva (decisione 0006: il sidecar lo avvia il desktop, con una credenziale
# per lancio). Questo script e' la scorciatoia locale, e la credenziale sta in
# ~/.config/KEPLER/control-plane.env con permessi 600: non entra nel repo e non si stampa.
set -euo pipefail

radice="$(cd "$(dirname "$0")/.." && pwd)"
conf_dir="$HOME/.config/KEPLER"
conf="$conf_dir/control-plane.env"
container="kepler-local-pg"
porta_pg=55440
porta_api=18080
modello="${KEPLER_MODEL:-nvidia/nemotron-3-ultra-550b-a55b}"
modello_base="${KEPLER_MODEL_BASE_URL:-http://127.0.0.1:1919/v1}"

mkdir -p "$conf_dir"
if [[ ! -f "$conf" ]]; then
  credenziale="$(openssl rand -hex 24)"
  umask 077
  printf 'KEPLER_DESKTOP_CREDENTIAL=%s\nKEPLER_CONTROL_PLANE_URL=http://127.0.0.1:%s\n' "$credenziale" "$porta_api" > "$conf"
  chmod 600 "$conf"
  unset credenziale
  echo "credenziale locale creata in $conf (600)"
fi
# shellcheck disable=SC1090
. "$conf"

if ! docker ps --format '{{.Names}}' | grep -qx "$container"; then
  if docker ps -a --format '{{.Names}}' | grep -qx "$container"; then
    docker start "$container" >/dev/null
  else
    docker run -d --name "$container" \
      -e POSTGRES_USER=kepler -e POSTGRES_PASSWORD=kepler -e POSTGRES_DB=kepler \
      -p "127.0.0.1:$porta_pg:5432" postgres:16-alpine >/dev/null
  fi
fi
for _ in $(seq 1 60); do
  docker exec "$container" pg_isready -h 127.0.0.1 -U kepler >/dev/null 2>&1 && break
  sleep 1
done

if ! curl -fsS "http://127.0.0.1:$porta_api/health" >/dev/null 2>&1; then
  binario="$radice/target/debug/kepler-api"
  if [[ ! -x "$binario" ]]; then
    echo "Manca $binario: lancia prima 'cargo build -p kepler-control-plane --bin kepler-api'." >&2
    exit 1
  fi
  # Un'unit effimera invece di una scheda del terminale: la regola del PC vale anche qui.
  systemctl --user reset-failed kepler-orchestrator-local.service >/dev/null 2>&1 || true
  # Chi sceglie il modello degli operai quando l'ordine dice `model: auto`.
  scelta=()
  if command -v teamswarm >/dev/null; then
    scelta=(--setenv="KEPLER_WORKER_CHOOSER=$(command -v teamswarm) --scegli file")
  fi
  systemd-run --user --unit kepler-orchestrator-local --collect \
    "${scelta[@]}" \
    --setenv="PATH=$PATH" \
    --setenv="DATABASE_URL=postgres://kepler:kepler@127.0.0.1:$porta_pg/kepler" \
    --setenv="KEPLER_HOST=127.0.0.1" \
    --setenv="KEPLER_PORT=$porta_api" \
    --setenv="KEPLER_DESKTOP_CREDENTIAL=$KEPLER_DESKTOP_CREDENTIAL" \
    --setenv="KEPLER_MODEL_BASE_URL=$modello_base" \
    --setenv="KEPLER_MODEL=$modello" \
    "$binario" >/dev/null
fi

for _ in $(seq 1 60); do
  curl -fsS "http://127.0.0.1:$porta_api/health" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://127.0.0.1:$porta_api/health" >/dev/null || { echo "kepler-api non risponde su $porta_api" >&2; exit 1; }

if curl -fsS --max-time 3 "$modello_base/models" >/dev/null 2>&1; then
  echo "Orchestrator pronto: http://127.0.0.1:$porta_api, modello $modello"
else
  echo "Orchestrator pronto su $porta_api, ma il modello ($modello_base) non risponde: l'invio rispondera' 501." >&2
fi
