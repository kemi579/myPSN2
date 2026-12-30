"""Convert the Freedom sign-in artwork to the PS5 VideoOut tiled surface."""
from pathlib import Path
from PIL import Image, ImageDraw
import zlib

width, height = 1920, 1080
frame_bytes = 0x1000000
project = Path(__file__).resolve().parents[2]
for name in ("login", "register"):
    source = project / "build" / f"console-{name}.png"
    destination = project / "client-native" / "assets" / f"{name}.tiled.deflate"
    image = Image.open(source).convert("RGBA")
    focus_box = (765, 242, 1265, 302) if name == "login" else (765, 223, 1265, 285)
    ImageDraw.Draw(image).rounded_rectangle(focus_box, radius=15,
        fill=(26, 43, 77, 255), outline=(92, 111, 148, 255), width=2)
    image = image.resize((width, height), Image.Resampling.LANCZOS)
    # The prototype clock was static artwork; cover it with the page's dark header.
    pixels = image.load()
    for y in range(30, 125):
        for x in range(1680, 1900):
            pixels[x, y] = (6, 16, 44, 255)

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
    destination.write_bytes(b"FDT1" + zlib.adler32(surface).to_bytes(4, "little") + packed)
    print(destination, len(surface), "->", destination.stat().st_size)
