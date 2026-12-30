"""Build a compact grayscale ASCII atlas for native controller text entry."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
import argparse

root = Path(__file__).resolve().parents[1]
cell_width, cell_height = 24, 40
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("font", type=Path,
                    help="Path to a font you are licensed to use and redistribute as an atlas")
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
out = root / "assets" / "font.bin"
out.parent.mkdir(parents=True, exist_ok=True)
out.write_bytes(atlas)
print(out, len(atlas))
