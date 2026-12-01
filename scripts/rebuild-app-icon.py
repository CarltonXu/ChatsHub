#!/usr/bin/env python3
"""Rebuild build/ChatsHub.icns on macOS (requires Pillow and iconutil)."""

import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT / "build"


def small_icon(size):
    # Simplified ChatsHub artwork: sharper chat lines, orbit and star at 1×.
    scale = 4
    canvas = Image.new("RGBA", (64 * scale, 64 * scale))
    draw = ImageDraw.Draw(canvas)

    def rect(box, radius, fill):
        draw.rounded_rectangle(tuple(x * scale for x in box), radius * scale, fill=fill)

    def points(coords):
        return [(x * scale, y * scale) for x, y in coords]

    rect((2, 2, 62, 62), 14, "#d8ede7")
    draw.ellipse((9 * scale, 11 * scale, 53 * scale, 54 * scale), fill="#087957")
    draw.polygon(points([(40, 44), (55, 55), (52, 36)]), fill="#087957")
    # Orbit is intentionally thicker than in the large artwork.
    orbit = Image.new("RGBA", canvas.size)
    ImageDraw.Draw(orbit).ellipse((6 * scale, 23 * scale, 58 * scale, 43 * scale),
                                  outline="#043f40", width=5 * scale)
    canvas.alpha_composite(orbit.rotate(38, resample=Image.Resampling.BICUBIC))
    rect((16, 18, 43, 41), 8, "#edfff7")
    draw.polygon(points([(23, 36), (21, 45), (31, 39)]), fill="#edfff7")
    rect((21, 24, 37, 28), 1.5, "#087957")
    rect((21, 31, 34, 35), 1.5, "#087957")
    draw.polygon(points([(50, 7), (53, 14), (60, 17), (53, 20), (50, 27),
                         (47, 20), (40, 17), (47, 14)]), fill="#073f3f")
    draw.polygon(points([(50, 11), (52, 15), (56, 17), (52, 19), (50, 23),
                         (48, 19), (44, 17), (48, 15)]), fill="#edfff7")
    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def main():
    large = Image.open(BUILD / "icon.png").convert("RGBA")
    with tempfile.TemporaryDirectory(prefix="chatshub-icon-") as tmp:
        iconset = Path(tmp) / "ChatsHub.iconset"
        iconset.mkdir()
        for base in (16, 32, 128, 256, 512):
            for factor in (1, 2):
                size = base * factor
                image = small_icon(size) if size <= 32 else large.resize(
                    (size, size), Image.Resampling.LANCZOS
                )
                suffix = "@2x" if factor == 2 else ""
                image.save(iconset / f"icon_{base}x{base}{suffix}.png")
        output = Path(tmp) / "ChatsHub.icns"
        # Use Apple's compiler so non-Retina and Retina representations use
        # the matching native container formats.
        subprocess.run(["/usr/bin/iconutil", "-c", "icns", str(iconset), "-o", str(output)], check=True)
        (BUILD / "ChatsHub.icns").write_bytes(output.read_bytes())


if __name__ == "__main__":
    main()
