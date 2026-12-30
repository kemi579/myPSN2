#!/usr/bin/env python3
"""Convert myPSN2 console sign-in frames to the PS5 VideoOut tiled surface.

Derived from the upstream freedom-network `client-native/tools/make_login_surface.py`
(Copyright (C) 2026 BlackBearReloaded, GPL-3.0-or-later). Paths are repointed at the
myPSN2 repository layout: frames come from `build/console-frames/` and the tiled
surfaces are written to `build/client-native/assets/<name>.tiled.deflate`.

SPDX-License-Identifier: GPL-3.0-or-later
"""
from pathlib import Path
from PIL import Image
import argparse
import zlib

width, height = 1920, 1080
frame_bytes = 0x1000000
root = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--source-directory", type=Path,
                    default=root / "build" / "console-frames")
parser.add_argument("--output-directory", type=Path,
                    default=root / "build" / "client-native" / "assets")
args = parser.parse_args()

for name in ("login", "register"):
    source = args.source_directory / f"console-{name}.png"
    destination = args.output_directory / f"{name}.tiled.deflate"
    image = Image.open(source).convert("RGBA")
    if image.size != (width, height):
        raise SystemExit(f"{source} must be {width}x{height}, got {image.size}")
    pixels = image.load()

    surface = bytearray(frame_bytes)
    blocks_per_row = (width + 127) >> 7
    for y in range(height):
        for x in range(width):
            offset = (((y << 4) & 0x70) ^ ((y << 5) & 0xF00) ^
                      ((y << 9) & 0x1000) ^ ((y << 8) & 0x4000) ^
                      ((x << 2) & 0xC) ^ ((x << 5) & 0x380) ^
                      ((x << 4) & 0x400) ^ ((x << 6) & 0x800) ^
                      ((x << 9) & 0xA000))
            offset += (((y >> 7) * blocks_per_row) + (x >> 7)) << 16
            surface[offset:offset + 4] = bytes(pixels[x, y])
    destination.parent.mkdir(parents=True, exist_ok=True)
    compressor = zlib.compressobj(level=6, wbits=-15)
    packed = compressor.compress(surface) + compressor.flush()
    if zlib.decompress(packed, -15) != surface:
        raise SystemExit(f"tiled surface round-trip failed for {name}")
    destination.write_bytes(b"FDT1" + zlib.adler32(surface).to_bytes(4, "little") + packed)
    print(destination, len(surface), "->", destination.stat().st_size)
