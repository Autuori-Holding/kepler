#!/usr/bin/env bash
# Puts an input firewall on this machine, with an automatic rollback if the machine stops answering.
#
# Run once with sudo, over SSH or a private network, not from a local console: the test that matters
# is that the machine still answers AFTER the rules are applied.
#
#   sudo ./scripts/firewall-guard.sh            apply, with 150 seconds to confirm
#   sudo ./scripts/firewall-guard.sh --revert   drop the table and disable the unit
#
# If the session dies or nobody confirms, the rules go back to what they were after 180 seconds: no
# table on a first run, the previously confirmed table on a later one.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
source_dir="$root/deploy/nftables"
table="inet kepler_guard"
unit="kepler-guard.service"
# Root owned and cleared at boot. Both settings exist for the test; sudo drops them.
state="${KEPLER_GUARD_STATE:-/run/kepler-guard}"
seconds="${KEPLER_GUARD_SECONDS:-180}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Root is required. Run: sudo $0 ${1:-}" >&2
  exit 1
fi

if ! command -v nft >/dev/null 2>&1; then
  echo "nft is missing. On Arch: pacman -S nftables" >&2
  exit 1
fi

if [[ "${1:-}" == "--revert" ]]; then
  systemctl disable --now "$unit" 2>/dev/null || true
  nft delete table $table 2>/dev/null || true
  rm -f "$state/pending" "/etc/systemd/system/$unit" /etc/nftables/kepler-guard.nft
  systemctl daemon-reload
  echo "Guard removed. ufw and Docker rules were not touched."
  exit 0
fi

echo "1/4  Checking the syntax without applying anything"
nft -c -f "$source_dir/kepler-guard.nft"

echo
echo "2/4  Ports listening now (the ones the drop policy covers):"
ss -tulpnH | awk '{print "     " $1, $5, $7}' | sort -u | sed -n 1,20p

echo
echo "3/4  Applying the table. You have $((seconds - 30)) seconds to confirm."
echo "     Try from another window: SSH, the private network, or a page in the browser."
mkdir -p -m 0700 "$state"
# An earlier run that never got an answer is undone first, so it is not taken for the starting point.
if [[ -f "$state/pending" ]]; then
  nft -f "$state/restore-$(cat "$state/pending").nft"
fi
run="$$.$(date +%s)"
restore="$state/restore-$run.nft"
# Declaring, deleting and listing in one file puts back exactly what is there now, in one step.
{
  printf 'table %s\ndelete table %s\n' "$table" "$table"
  nft list table $table 2>/dev/null || true
} >"$restore"
echo "$run" >"$state/pending"
# The delayed rollback acts only while this run is the unanswered one.
setsid sh -c "sleep $seconds; [ \"\$(cat '$state/pending' 2>/dev/null)\" = '$run' ] && nft -f '$restore' && rm -f '$state/pending'" >/dev/null 2>&1 &
nft -f "$source_dir/kepler-guard.nft"
nft list table $table | sed -n 1,5p

echo
echo "4/4  Does the machine still answer? Say no, or nothing, and it rolls back."
answer=""
read -r -t "$((seconds - 30))" -p "     Still answering? [y/N] " answer || true
if [[ "$(cat "$state/pending" 2>/dev/null)" != "$run" ]]; then
  echo "     Another run or the rollback took over: nothing was installed." >&2
  exit 1
fi
rm -f "$state/pending"
if [[ "$answer" != "y" && "$answer" != "Y" ]]; then
  nft -f "$restore"
  echo "     Cancelled: the rules are back to what they were."
  exit 1
fi

install -D -m 0644 "$source_dir/kepler-guard.nft" /etc/nftables/kepler-guard.nft
install -m 0644 "$source_dir/$unit" "/etc/systemd/system/$unit"
systemctl daemon-reload
systemctl enable --now "$unit"

echo
echo "Done. The guard comes back at every boot:"
nft list table $table | sed -n 1,8p
echo
echo "To remove it: sudo $0 --revert"
