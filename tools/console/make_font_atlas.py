#!/usr/bin/env python3
"""Build the compact grayscale ASCII atlas used by the native controller keyboard.

Derived from the upstream freedom-network `client-native/tools/make_font_atlas.py`
(Copyright (C) 2026 BlackBearReloaded, GPL-3.0-or-later). The font is an explicit
argument so CI can use a freely redistributable system font.

SPDX-License-Identifier: GPL-3.0-or-later
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
import argparse

root = Path(__file__).resolve().parents[2]
cell_width, cell_height = 24, 40
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--font", type=Path, required=True,
                    help="TTF font you are licensed to redistribute as an atlas")
parser.add_argument("--output", type=Path,
                    default=root / "build" / "client-native" / "assets" / "font.bin")
args = parser.parse_args()

font = ImageFont.truetype(str(args.font), 32)
atlas = bytearray()
for code in range(32, 127):
    glyph = Image.new("L", (cell_width, cell_height))
    draw = ImageDraw.Draw(glyph)
    box = draw.textbbox((0, 0), chr(code), font=font)
    x = (cell_width - (box[2] - box[0])) // 2 - box[0]
    y = (cell_height - (box[3] - box[1])) // 2 - box[1]
    draw.text((x, y), chr(code), font=font, fill=255)
    atlas.extend(glyph.tobytes())
args.output.parent.mkdir(parents=True, exist_ok=True)
args.output.write_bytes(atlas)
print(args.output, len(atlas))
