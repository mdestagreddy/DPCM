#!/usr/bin/env python3
"""Generate Tauri icon set (png/ico/icns) with only the stdlib.

Design: dark rounded square with a blue->violet waveform (bars), matching
the in-app brand mark. Run: python3 scripts/gen-icons.py
Output: src-tauri/icons/{32x32,128x128,128x128@2x,icon}.png, icon.ico, icon.icns
"""
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "src-tauri" / "icons"
OUT.mkdir(parents=True, exist_ok=True)

BG = (20, 26, 36)          # #141a24
BAR_A = (77, 171, 247)     # #4dabf7
BAR_B = (151, 117, 250)    # #9775fa
HEIGHTS = [0.34, 0.62, 0.96, 0.54, 0.80, 0.40, 0.88, 0.30]


def lerp(a, b, t):
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


def render(size: int) -> bytes:
    """RGBA pixel buffer, row-major."""
    px = bytearray(size * size * 4)
    radius = size * 0.22
    # bar geometry
    n = len(HEIGHTS)
    inner_w = size * 0.68
    x0 = (size - inner_w) / 2
    gap = inner_w * 0.045
    bar_w = (inner_w - gap * (n - 1)) / n
    cy = size / 2
    max_h = size * 0.56

    def inside_rounded(x, y):
        # distance to corners
        cx = min(max(x, radius), size - radius)
        cy_c = min(max(y, radius), size - radius)
        # inside central cross region?
        if (radius <= x <= size - radius) or (radius <= y <= size - radius):
            if radius <= x <= size - radius and radius <= y <= size - radius:
                return True
            if radius <= x <= size - radius and 0 <= y < size:
                return True
            if radius <= y <= size - radius and 0 <= x < size:
                return True
        dx = x - cx
        dy = y - cy_c
        return dx * dx + dy * dy <= radius * radius

    def in_bar(x, y):
        for i, hfrac in enumerate(HEIGHTS):
            bx = x0 + i * (bar_w + gap)
            if not (bx <= x < bx + bar_w):
                continue
            bh = max_h * hfrac
            top = cy - bh / 2
            bot = cy + bh / 2
            r = bar_w / 2
            if bx + r <= x <= bx + bar_w - r and top <= y <= bot:
                return i
            # rounded caps
            for (ccx, ccy) in ((bx + r, top + r), (bx + r, bot - r)):
                if top <= y <= bot and (x - (bx + r)) ** 2 + (y - ccy) ** 2 <= r * r:
                    return i
            if top + r <= y <= bot - r:
                return i
        return -1

    for y in range(size):
        for x in range(size):
            idx = (y * size + x) * 4
            if not inside_rounded(x + 0.5, y + 0.5):
                px[idx:idx + 4] = b"\x00\x00\x00\x00"
                continue
            # subtle vertical gradient on bg
            t = y / max(1, size - 1)
            bg = lerp(BG, (26, 34, 48), t)
            bi = in_bar(x + 0.5, y + 0.5)
            col = lerp(BAR_A, BAR_B, bi / max(1, n - 1)) if bi >= 0 else bg
            px[idx:idx + 4] = bytes((*col, 255))
    return bytes(px)


def png_bytes(size: int, rgba: bytes) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = bytearray()
    stride = size * 4
    for y in range(size):
        raw.append(0)
        raw += rgba[y * stride:(y + 1) * stride]
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
            + chunk(b"IEND", b""))


def ico_bytes(images: dict[int, bytes]) -> bytes:
    header = struct.pack("<HHH", 0, 1, len(images))
    entries = b""
    blobs = b""
    offset = len(header) + 16 * len(images)
    for size in sorted(images):
        data = images[size]
        entries += struct.pack(
            "<BBBBHHII", size if size < 256 else 0, size if size < 256 else 0,
            0, 0, 1, 32, len(data), offset,
        )
        blobs += data
        offset += len(data)
    return header + entries + blobs


def icns_bytes(images: dict[bytes, int]) -> bytes:
    body = b""
    for tag, size in images.items():
        data = png_bytes(size, render(size))
        body += tag + struct.pack(">I", len(data) + 8) + data
    return b"icns" + struct.pack(">I", len(body) + 8) + body


def main() -> None:
    sizes_png = {32: "32x32.png", 128: "128x128.png", 256: "128x128@2x.png", 512: "icon.png"}
    rendered = {}
    for size, name in sizes_png.items():
        rgba = render(size)
        rendered[size] = rgba
        (OUT / name).write_bytes(png_bytes(size, rgba))
        print(f"wrote {name} ({size}x{size})")
    ico_images = {}
    for size in (16, 24, 32, 48, 64, 128, 256):
        ico_images[size] = png_bytes(size, rendered.get(size) or render(size))
    (OUT / "icon.ico").write_bytes(ico_bytes(ico_images))
    print("wrote icon.ico")
    icns = icns_bytes({b"ic07": 128, b"ic08": 256, b"ic09": 512, b"ic10": 1024})
    (OUT / "icon.icns").write_bytes(icns)
    print("wrote icon.icns")


if __name__ == "__main__":
    main()
