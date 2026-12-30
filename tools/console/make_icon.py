#!/usr/bin/env python3
"""Create the myPSN2 launcher tile (512x512 PNG) from simple vector shapes.

Derived from the upstream freedom-network `client-native/tools/make_freedom_icon.py`
(Copyright (C) 2026 BlackBearReloaded, GPL-3.0-or-later). The upstream script hard-coded
a Windows font path; this variant takes the font as an argument so the same generator
runs on Linux CI.

SPDX-License-Identifier: GPL-3.0-or-later
"""
from pathlib import Path
import argparse

root = Path(__file__).resolve().parents[2]

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--font", type=Path, required=True,
                    help="TTF font you are licensed to redistribute as console artwork")
parser.add_argument("--label", default="MYPSN2",
                    help="Short mark drawn under the glyph (default: MYPSN2)")
parser.add_argument("--output", type=Path,
                    default=root / "build" / "client-native" / "sce_sys" / "icon0.png")
args = parser.parse_args()

from PIL import Image, ImageDraw, ImageFont

image = Image.new("RGB", (512, 512), (6, 18, 48))
draw = ImageDraw.Draw(image)
for y in range(512):
    draw.line((0, y, 511, y), fill=(6 + y // 70, 18 + y // 35, 48 + y // 20))
draw.rounded_rectangle((35, 35, 477, 477), radius=65, outline=(170, 221, 255), width=5)
draw.polygon([(104, 125), (336, 125), (292, 166), (145, 166)], fill="white")
draw.polygon([(145, 190), (290, 190), (247, 231), (185, 231)], fill="white")
draw.polygon([(185, 255), (246, 255), (185, 318)], fill="white")

label = args.label[:10]
font = ImageFont.truetype(str(args.font), 47)
box = draw.textbbox((0, 0), label, font=font)
draw.text(((512 - (box[2] - box[0])) // 2 - box[0], 370), label,
          fill=(211, 234, 255), font=font)

args.output.parent.mkdir(parents=True, exist_ok=True)
image.save(args.output, optimize=True)
print(args.output)
