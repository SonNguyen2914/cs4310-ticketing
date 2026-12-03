#!/usr/bin/env python3
"""Writes the tab icons into web/public: favicon.svg, favicon-32.png,
favicon.ico and apple-touch-icon.png. No dependencies.

    python3 web/tools/make-icons.py

The icon is the small form of the logo: three checkers and two speed lines on
the logo's purple. It is drawn here from the same shapes as the SVG, with 4x4
supersampling, so the PNGs match the vector file.
"""
import os
import struct
import zlib

PURPLE = (0x5B, 0x54, 0xE8)
SQUARES = [(18, 7), (12, 13), (18, 19)]          # 6x6 checkers, in a 32-unit box
LINES = [((5, 10), (12, 10)), ((5, 22), (12, 22))]  # speed lines, width 3, round caps, 80% white
SVG = ("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'>"
       "<rect width='32' height='32' rx='8' fill='#5b54e8'/>"
       "<g fill='#fff'>" + "".join(f"<rect x='{x}' y='{y}' width='6' height='6'/>" for x, y in SQUARES) + "</g>"
       "<g stroke='#fff' stroke-width='3' stroke-linecap='round' opacity='.8'>"
       + "".join(f"<line x1='{a[0]}' y1='{a[1]}' x2='{b[0]}' y2='{b[1]}'/>" for a, b in LINES) + "</g></svg>\n")


def sample(x, y, rounded):
    """Colour (r, g, b, a) of the icon at a point in the 32-unit box."""
    if rounded:
        cx = min(max(x, 8), 24)
        cy = min(max(y, 8), 24)
        if (x - cx) ** 2 + (y - cy) ** 2 > 64:
            return (0, 0, 0, 0)
    for sx, sy in SQUARES:
        if sx <= x < sx + 6 and sy <= y < sy + 6:
            return (255, 255, 255, 255)
    for (x1, y1), (x2, y2) in LINES:
        t = min(1, max(0, (x - x1) / (x2 - x1)))
        if (x - (x1 + t * (x2 - x1))) ** 2 + (y - y1) ** 2 <= 2.25:
            return tuple(round(0.8 * 255 + 0.2 * c) for c in PURPLE) + (255,)
    return PURPLE + (255,)


def png(size, rounded=True, ss=4):
    rows = bytearray()
    for py in range(size):
        rows.append(0)
        for px in range(size):
            acc = [0, 0, 0, 0]
            for j in range(ss):
                for i in range(ss):
                    r, g, b, a = sample((px + (i + 0.5) / ss) * 32 / size, (py + (j + 0.5) / ss) * 32 / size, rounded)
                    acc[0] += r * a; acc[1] += g * a; acc[2] += b * a; acc[3] += a
            a = acc[3] / (ss * ss)
            rows += bytes([round(acc[0] / acc[3]) if acc[3] else 0, round(acc[1] / acc[3]) if acc[3] else 0,
                           round(acc[2] / acc[3]) if acc[3] else 0, round(a)])

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(rows), 9)) + chunk(b"IEND", b""))


def ico(png_bytes, size):
    return struct.pack("<HHH", 0, 1, 1) + struct.pack("<BBBBHHII", size, size, 0, 0, 1, 32, len(png_bytes), 22) + png_bytes


out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public")
p32 = png(32)
files = {"favicon.svg": SVG.encode(), "favicon-32.png": p32, "favicon.ico": ico(p32, 32),
         "apple-touch-icon.png": png(180, rounded=False)}
for name, data in files.items():
    with open(os.path.join(out, name), "wb") as f:
        f.write(data)
    print(name, len(data), "bytes")
