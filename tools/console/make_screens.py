#!/usr/bin/env python3
"""Render myPSN2 console sign-in backgrounds at the native renderer's coordinates.

The public Freedom snapshot did not include the captured web screenshots from
which its original backgrounds were made. These are original myPSN2 artwork,
drawn around the fixed rectangles in ``client-native/src/main.cpp``. The native
renderer draws the selection outline and entered ASCII values on top of these
images; labels and instructions are rasterized here with Pillow.

SPDX-License-Identifier: GPL-3.0-or-later
"""
from pathlib import Path
import argparse

root = Path(__file__).resolve().parents[2]
width, height = 1920, 1080

# Keep these rectangles synchronized with login_rects/register_rects in
# vendor/freedom-network/client-native/src/main.cpp.
LOGIN = [
    (1072, 337, 711, 92, "input", "Online ID"),
    (1072, 485, 711, 75, "input", "Пароль"),
    (1072, 645, 711, 77, "button", "ВОЙТИ"),
    (1072, 742, 711, 77, "secondary", "ДОПОЛНИТЕЛЬНО"),
    (1072, 849, 711, 65, "button", "РЕГИСТРАЦИЯ"),
]
REGISTER = [
    (1072, 308, 711, 92, "input", "Online ID"),
    (1072, 461, 711, 77, "input", "Пароль"),
    (1072, 602, 711, 77, "input", "Приглашение"),
    (1072, 765, 711, 77, "button", "СОЗДАТЬ АККАУНТ"),
    (1072, 855, 711, 70, "secondary", "НАЗАД КО ВХОДУ"),
]

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--font", type=Path, required=True)
parser.add_argument("--network-name", default="myPSN2")
parser.add_argument("--output-directory", type=Path,
                    default=root / "build" / "console-frames")
args = parser.parse_args()

from PIL import Image, ImageDraw, ImageFont


def centered_text(draw, box, text, font, fill):
    left, top, right, bottom = box
    bounds = draw.textbbox((0, 0), text, font=font)
    text_width = bounds[2] - bounds[0]
    text_height = bounds[3] - bounds[1]
    draw.text((left + (right - left - text_width) // 2 - bounds[0],
               top + (bottom - top - text_height) // 2 - bounds[1]),
              text, font=font, fill=fill)


def render(spec, rows):
    image = Image.new("RGBA", (width, height), (6, 16, 44, 255))
    draw = ImageDraw.Draw(image)
    for y in range(height):
        draw.line((0, y, width, y), fill=(6 + y // 90, 16 + y // 45, 44 + y // 22, 255))

    title_font = ImageFont.truetype(str(args.font), 54)
    heading_font = ImageFont.truetype(str(args.font), 38)
    label_font = ImageFont.truetype(str(args.font), 25)
    small_font = ImageFont.truetype(str(args.font), 23)
    button_font = ImageFont.truetype(str(args.font), 27)

    draw.rectangle((0, 0, width, 120), fill=(10, 24, 58, 255))
    draw.text((80, 30), args.network_name, font=title_font, fill=(190, 220, 255, 255))
    draw.text((1450, 48), "PS5 · independent network", font=small_font,
              fill=(120, 160, 210, 255))

    # Left-side explanatory panel; the native keyboard overlays the right side.
    draw.rounded_rectangle((90, 170, 900, 900), radius=24,
                           fill=(10, 25, 60, 255), outline=(55, 83, 130, 255), width=2)
    draw.text((140, 215), args.network_name, font=title_font, fill=(226, 238, 255, 255))
    draw.text((140, 295), "SIGN IN / ACCOUNT", font=heading_font, fill=(92, 190, 235, 255))
    instructions = [
        "Своя база аккаунтов и профили.",
        "",
        "D-Pad — выбрать поле или кнопку.",
        "Cross — открыть клавиатуру / подтвердить.",
        "R1 — сменить раскладку клавиатуры.",
        "Triangle или Circle — назад.",
        "",
        "Для входа нужен локальный пользователь PS5.",
        "Аккаунт создаётся на вашем сервере myPSN2.",
    ]
    for index, line in enumerate(instructions):
        draw.text((140, 390 + index * 48), line, font=small_font,
                  fill=(155, 185, 225, 255))

    # The right-hand controls use the exact native hit rectangles. Input labels
    # sit above each box so they never cover the value drawn by native_auth.
    for x, y, w, h, kind, label in rows:
        box = (x, y, x + w, y + h)
        if kind == "input":
            draw.rounded_rectangle(box, radius=12, fill=(20, 40, 88, 255),
                                   outline=(70, 96, 140, 255), width=2)
            draw.text((x, y - 36), label, font=label_font, fill=(155, 185, 225, 255))
        else:
            fill = (35, 105, 165, 255) if kind == "button" else (20, 40, 88, 255)
            outline = (92, 190, 235, 255) if kind == "button" else (70, 96, 140, 255)
            draw.rounded_rectangle(box, radius=12, fill=fill, outline=outline, width=2)
            centered_text(draw, box, label, button_font,
                          (235, 245, 255, 255) if kind == "button" else (155, 185, 225, 255))

    draw.text((1072, 970), "myPSN2 · не серверы Sony", font=small_font,
              fill=(90, 120, 165, 255))
    return image


args.output_directory.mkdir(parents=True, exist_ok=True)
for name, rows in (("login", LOGIN), ("register", REGISTER)):
    path = args.output_directory / f"console-{name}.png"
    render(name, rows).save(path, optimize=True)
    print(path)
