#!/usr/bin/env bash
# Puts an input firewall on this machine, with an automatic rollback if the machine stops answering.
#
# Run once with sudo, over SSH or a private network, not from a local console: the test that matters
# is that the machine still answers AFTER the rules are applied.
#
#   sudo ./scripts/firewall-guard.sh            apply, with 180 seconds to confirm
#   sudo ./scripts/firewall-guard.sh --revert   drop the table and disable the unit
#
# If the session dies or nobody confirms within 180 seconds, the table is deleted and the machine is
# back as it was.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
source_dir="$root/deploy/nftables"
table="inet kepler_guard"
unit="kepler-guard.service"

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
  nft delete table "$table" 2>/dev/null || true
  rm -f "/etc/systemd/system/$unit" /etc/nftables/kepler-guard.nft
  systemctl daemon-reload
  echo "Guard removed. ufw and Docker rules were not touched."
  exit 0
fi

echo "1/4  Checking the syntax without applying anything"
nft -c -f "$source_dir/kepler-guard.nft"

echo
echo "2/4  Ports listening now (the ones the drop policy covers):"
ss -tulpnH | awk '{print "     " $1, $5, $7}' | sort -u | head -20

echo
echo "3/4  Applying the table. You have 180 seconds to confirm."
echo "     Try from another window: SSH, the private network, or a page in the browser."
# The marker exists only after a confirmation, in a directory no other user can write to.
marker="$(mktemp -d)/confirmed"
setsid sh -c "sleep 180; [ -f '$marker' ] || nft delete table $table" >/dev/null 2>&1 &
nft -f "$source_dir/kepler-guard.nft"
nft list table "$table" | head -5

echo
echo "4/4  Does the machine still answer? Say no, or nothing for 180 seconds, and it rolls back."
answer=""
read -r -p "     Still answering? [y/N] " answer || true
if [[ "$answer" != "y" && "$answer" != "Y" ]]; then
  nft delete table "$table"
  echo "     Cancelled: the table was deleted, the machine is as before."
  exit 1
fi

touch "$marker"
install -D -m 0644 "$source_dir/kepler-guard.nft" /etc/nftables/kepler-guard.nft
install -m 0644 "$source_dir/$unit" "/etc/systemd/system/$unit"
systemctl daemon-reload
systemctl enable --now "$unit"

echo
echo "Done. The guard comes back at every boot:"
nft list table "$table" | head -8
echo
echo "To remove it: sudo $0 --revert"
