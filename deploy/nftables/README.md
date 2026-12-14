# Input Firewall (K-1)

The PC has no active firewall: `nftables.service` is off and `/etc/nftables.conf` is not applied.
The existing file is a drop policy with only ssh and icmp, and enabling it as-is would cut off Tailscale and
Docker. For this reason the guard lives in a **separate table**, `inet kepler_guard`: it applies, is
tested, and is removed without touching ufw and Docker rules.

## What it keeps and what it drops

| keeps | why |
| --- | --- |
| `lo` | desktop talks to its worker on 127.0.0.1 |
| `tailscale0` | management channel: cutting it means losing the machine |
| `ct state established,related` | replies to outbound traffic |
| DHCP v4/v6 and ICMPv6 ND | without them, the machine loses address or IPv6 neighbors |
| `docker0`, `br-*` | containers reaching a port published by Docker |
| `tcp/22` | operator path; remove to keep SSH only on the tailnet |
| `udp/41641` | Tailscale direct connections, otherwise everything goes through relay |

Everything else inbound is dropped and counted, including AnyDesk on 7070 from the internet and LAN.
CUPS (631), mDNS (5353), samba and VNC are not open: uncomment only if needed.

## How to close it

From an SSH session or the tailnet, not from a local console:

```bash
sudo ./scripts/firewall-guard.sh
```

The script checks syntax with `nft -c` before applying, shows listening ports, applies the
table and leaves **180 seconds** to confirm the machine responds. If the session drops or the
reply does not arrive, it removes the table by itself: the machine returns to how it was.
Confirming installs `/etc/nftables/kepler-guard.nft` and the `kepler-guard.service` unit,
which reapplies the file at every boot.

To revert: `sudo ./scripts/firewall-guard.sh --revert`.

## What has been tested, and what has not

Tested in a private network namespace (`unshare -rn`): the table loads, `nft list table`
shows it and loopback keeps working.

Not tested: traffic from internet and LAN, because this machine has no second interface.
The real test is the confirmation after application, and that is why the script rolls back
by itself.

K-1 remains **open** until the owner runs the script and confirms.
