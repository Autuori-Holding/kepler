#!/usr/bin/env python3
"""Builds every Kepler icon from the two masters in this folder.

    python3 brand/build.py            # writes the files listed in OUTPUTS
    python3 brand/build.py --check    # exits 1 if a file on disk differs from what would be written

Masters: kepler-mark.svg (detailed, for 192 px and larger) and kepler-mark-small.svg (reduced,
for everything smaller). Needs `rsvg-convert` (librsvg). No Python packages.
"""
import re, struct, subprocess, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BRAND = Path(__file__).resolve().parent
TILE = "#0f131f"
FULL = (BRAND / "kepler-mark.svg").read_text()
SMALL = (BRAND / "kepler-mark-small.svg").read_text()


def inner(svg: str) -> str:
    return re.sub(r"^.*?<svg[^>]*>|</svg>\s*$", "", svg, flags=re.S)


def uniq(svg: str, tag: str) -> str:
    """Prefix ids so two marks can sit in one SVG."""
    ids = re.findall(r'id="([^"]+)"', svg)
    for i in ids:
        svg = svg.replace(f'id="{i}"', f'id="{tag}{i}"').replace(f"url(#{i})", f"url(#{tag}{i})")
    return svg


def tile_svg(mark: str, share: float, radius: int = 112) -> str:
    size = 512 * share
    off = (512 - size) / 2
    body = f'<svg x="{off:.2f}" y="{off:.2f}" width="{size:.2f}" height="{size:.2f}" viewBox="0 0 512 512">{inner(mark)}</svg>'
    rect = f'<rect width="512" height="512" rx="{radius}" fill="{TILE}"/>'
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">{rect}{body}</svg>\n'


def tile_for(size: int, radius: int = 112, share_full: float = 1.0, share_small: float = 0.76) -> str:
    return tile_svg(FULL, share_full, radius) if size >= 192 else tile_svg(SMALL, share_small, radius)


MONO = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <defs><mask id="b" maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512"><rect width="512" height="512" fill="#fff"/><circle cx="256" cy="256" r="142" fill="#000"/></mask></defs>
  <g transform="rotate(-28 256 256)" fill="none" stroke="#000" stroke-linecap="round" stroke-width="34"><path mask="url(#b)" d="M41 256A215 78 0 0 1 471 256"/></g>
  <circle cx="256" cy="256" r="116" fill="none" stroke="#000" stroke-width="40"/>
  <path fill="#000" d="M256 168 280 232 344 256 280 280 256 344 232 280 168 256 232 232Z"/>
  <g transform="rotate(-28 256 256)" fill="none" stroke="#000" stroke-linecap="round" stroke-width="34"><path d="M471 256A215 78 0 0 1 41 256"/></g>
</svg>
"""


def raster(svg: str, size: int) -> bytes:
    with tempfile.NamedTemporaryFile("w", suffix=".svg") as f:
        f.write(svg); f.flush()
        return subprocess.run(["rsvg-convert", "-w", str(size), "-h", str(size), f.name], check=True, capture_output=True).stdout


def ico(images: list[tuple[int, bytes]]) -> bytes:
    head = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    entries, data = b"", b""
    for size, png in images:
        entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(png), offset + len(data))
        data += png
    return head + entries + data


def icns(images: dict[str, bytes]) -> bytes:
    chunks = b"".join(t.encode() + struct.pack(">I", 8 + len(p)) + p for t, p in images.items())
    return b"icns" + struct.pack(">I", 8 + len(chunks)) + chunks


def outputs() -> dict[str, bytes]:
    o: dict[str, bytes] = {}
    t = lambda p, s: o.__setitem__(p, s.encode() if isinstance(s, str) else s)
    small_uniq = SMALL

    # Plain marks: SVG that other pages load as an image.
    for path in ("landing/src/favicon.svg", "landing/src/logo.svg", "docs/assets/logo.svg", "web/public/favicon.svg",
                 "desktop/src/renderer/src/assets/kepler/symbol-small.svg"):
        t(path, small_uniq)
    for path in ("web/public/kepler-icon-transparent.svg", "desktop/src/renderer/src/assets/kepler/symbol.svg"):
        t(path, FULL)
    t("desktop/src/renderer/src/assets/kepler/application-icon.svg", tile_svg(FULL, 1.0))
    t("desktop/packaging/arch/kepler.svg", tile_svg(SMALL, 0.76))
    t("brand/kepler-app-icon.svg", tile_svg(FULL, 1.0))
    t("brand/kepler-tray.svg", MONO)
    t("desktop/docs/trayGlyph.svg", MONO)

    # Favicons: the reduced mark on a transparent ground.
    fav = {s: raster(SMALL, s) for s in (16, 32, 48, 96)}
    for s, png in fav.items():
        t(f"web/public/favicon-{s}x{s}.png", png)
    t("web/public/favicon.ico", ico([(s, fav[s]) for s in (16, 32, 48)]))
    t("landing/src/favicon.ico", ico([(s, fav[s]) for s in (16, 32, 48)]))
    t("desktop/src/renderer/public/favicon-32x32.png", fav[32])
    t("desktop/src/renderer/public/favicon.ico", ico([(s, fav[s]) for s in (16, 32, 48)]))

    # Installed-app icons: a tile with the mark. Apple and Windows round or mask them themselves.
    flat = lambda size: tile_for(size, radius=0, share_full=0.9, share_small=0.66)
    for s in (152, 167, 180):
        name = "apple-touch-icon.png" if s == 180 else f"apple-touch-icon-{s}x{s}.png"
        t(f"web/public/{name}", raster(flat(s), s))
    t("web/public/mstile-150x150.png", raster(flat(150), 150))
    t("landing/src/apple-touch-icon.png", raster(flat(180), 180))
    t("desktop/src/renderer/public/apple-touch-icon.png", raster(flat(180), 180))
    for s in (72, 96, 128, 144, 152, 192, 384, 512):
        t(f"web/public/icons/icon-{s}x{s}.png", raster(tile_for(s), s))
    for s in (192, 512):  # maskable: the whole square is the tile, the mark stays inside the safe circle
        t(f"web/public/icons/icon-maskable-{s}x{s}.png", raster(tile_svg(FULL, 0.86, 0), s))

    # Desktop app icons.
    for s in (16, 24, 32, 48, 64, 128, 256, 512):
        t(f"desktop/resources/icons/{s}x{s}.png", raster(tile_for(s), s))
    for p in ("desktop/resources/icon.png", "desktop/resources/vdo.png",
              "desktop/src/renderer/src/assets/app-icon.png", "desktop/src/renderer/src/assets/logo.png"):
        t(p, raster(tile_for(512), 512))
    t("desktop/resources/icon.ico", ico([(s, raster(tile_for(s), s)) for s in (16, 24, 32, 48, 64, 128, 256)]))
    t("desktop/resources/icon.icns", icns({
        "icp4": raster(tile_for(16), 16), "icp5": raster(tile_for(32), 32), "icp6": raster(tile_for(64), 64),
        "ic07": raster(tile_for(128), 128), "ic08": raster(tile_for(256), 256),
        "ic09": raster(tile_for(512), 512), "ic10": raster(tile_for(1024), 1024)}))
    t("desktop/resources/trayGlyph.png", raster(MONO, 16))
    t("desktop/resources/trayGlyph@2x.png", raster(MONO, 32))
    return o


def main() -> int:
    check = "--check" in sys.argv
    stale = []
    for rel, data in outputs().items():
        path = ROOT / rel
        if check:
            if not path.exists() or path.read_bytes() != data:
                stale.append(rel)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
    if check and stale:
        print("out of date:", *stale, sep="\n  ")
        return 1
    print("brand: ok" if check else "brand: written")
    return 0


if __name__ == "__main__":
    sys.exit(main())
