"""Create the Freedom Sign In tile artwork from simple vector shapes."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

root = Path(__file__).resolve().parents[1]
image = Image.new("RGB", (512, 512), (6, 18, 48))
draw = ImageDraw.Draw(image)
for y in range(512):
    draw.line((0, y, 511, y), fill=(6 + y // 70, 18 + y // 35, 48 + y // 20))
draw.rounded_rectangle((35, 35, 477, 477), radius=65, outline=(170, 221, 255), width=5)
draw.polygon([(104, 125), (336, 125), (292, 166), (145, 166)], fill="white")
draw.polygon([(145, 190), (290, 190), (247, 231), (185, 231)], fill="white")
draw.polygon([(185, 255), (246, 255), (185, 318)], fill="white")
font_path = Path("C:/Windows/Fonts/segoeuib.ttf")
font = ImageFont.truetype(str(font_path), 47)
draw.text((100, 370), "SIGN IN", fill=(211, 234, 255), font=font)
image.save(root / "sce_sys" / "icon0.png", optimize=True)
