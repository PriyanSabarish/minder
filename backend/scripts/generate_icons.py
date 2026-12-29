"""Generate crisp dark-editorial PWA PNG icons using pure Python stdlib (zlib + struct).

Creates:
  - frontend/public/icon-192.png (192x192)
  - frontend/public/icon-512.png (512x512)
  - frontend/public/apple-touch-icon.png (180x180)
"""

from __future__ import annotations

import math
import struct
import zlib
from pathlib import Path

# 7x7 dot-matrix "M" emblem (1 = white dot, 2 = coral roast accent dot)
DOT_MATRIX = [
    [1, 0, 0, 0, 0, 0, 1],
    [1, 1, 0, 0, 0, 1, 1],
    [1, 0, 1, 0, 1, 0, 1],
    [1, 0, 0, 2, 0, 0, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, 0, 1],
]

BG_DARK = (10, 10, 12)       # #0A0A0C matte charcoal
BG_OUTER = (0, 0, 0)         # #000000 pure black outside rounded card
BORDER_COL = (36, 36, 40)    # subtle dark hairline rim
DOT_WHITE = (242, 242, 244)  # crisp editorial off-white
DOT_CORAL = (255, 69, 58)    # #FF453A roast coral accent


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    chunk = chunk_type + data
    crc = zlib.crc32(chunk) & 0xFFFFFFFF
    return struct.pack("!I", len(data)) + chunk + struct.pack("!I", crc)


def _blend(
    base: tuple[int, int, int],
    over: tuple[int, int, int],
    alpha: float,
) -> tuple[int, int, int]:
    a = max(0.0, min(1.0, alpha))
    return (
        int(round(base[0] * (1.0 - a) + over[0] * a)),
        int(round(base[1] * (1.0 - a) + over[1] * a)),
        int(round(base[2] * (1.0 - a) + over[2] * a)),
    )


def _rounded_rect_sdf(px: float, py: float, half: float, radius: float) -> float:
    qx = abs(px) - (half - radius)
    qy = abs(py) - (half - radius)
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    inside = min(max(qx, qy), 0.0)
    return outside + inside - radius


def render_icon_png(size: int, *, full_bleed: bool = False) -> bytes:
    """Render an RGB PNG byte buffer of the Minder dot-matrix emblem."""
    rows: list[bytes] = []
    half = size / 2.0
    card_half = half if full_bleed else size * 0.46
    card_radius = 0.0 if full_bleed else size * 0.22
    border_width = max(1.0, size * 0.008)

    grid_n = len(DOT_MATRIX)
    grid_span = size * 0.50
    cell_step = grid_span / (grid_n - 1)
    start_xy = half - grid_span / 2.0
    dot_radius = cell_step * 0.34

    # Precompute active dot centers
    dots: list[tuple[float, float, tuple[int, int, int]]] = []
    for r in range(grid_n):
        for c in range(grid_n):
            val = DOT_MATRIX[r][c]
            if val == 0:
                continue
            cx = start_xy + c * cell_step
            cy = start_xy + r * cell_step
            color = DOT_CORAL if val == 2 else DOT_WHITE
            dots.append((cx, cy, color))

    for y in range(size):
        py = (y + 0.5) - half
        row = bytearray(1 + size * 3)
        row[0] = 0  # PNG filter type None
        for x in range(size):
            px = (x + 0.5) - half

            if full_bleed:
                color = BG_DARK
            else:
                sdf = _rounded_rect_sdf(px, py, card_half, card_radius)
                # Anti-aliased rounded square card over pure black
                if sdf >= 1.0:
                    color = BG_OUTER
                elif sdf <= -border_width - 1.0:
                    color = BG_DARK
                else:
                    # Inside border band or outer anti-aliased edge
                    fill_alpha = max(0.0, min(1.0, 0.5 - sdf))
                    card_col = _blend(BG_OUTER, BG_DARK, fill_alpha)
                    border_dist = abs(sdf + border_width * 0.5) - border_width * 0.5
                    border_alpha = max(0.0, min(1.0, 0.5 - border_dist))
                    color = _blend(card_col, BORDER_COL, border_alpha * 0.9)

            # Subtle warm radial sheen near center
            radial = math.hypot(px, py) / half
            if radial < 0.75:
                sheen = (1.0 - radial / 0.75) ** 2 * 0.06
                color = _blend(color, (255, 255, 255), sheen)

            # Composite dot-matrix M dots with anti-aliasing
            fx = x + 0.5
            fy = y + 0.5
            for cx, cy, dcol in dots:
                dx = fx - cx
                dy = fy - cy
                if abs(dx) > dot_radius + 1.5 or abs(dy) > dot_radius + 1.5:
                    continue
                dist = math.hypot(dx, dy) - dot_radius
                if dist < 1.0:
                    alpha = max(0.0, min(1.0, 0.5 - dist))
                    color = _blend(color, dcol, alpha)

            idx = 1 + x * 3
            row[idx] = color[0]
            row[idx + 1] = color[1]
            row[idx + 2] = color[2]
        rows.append(bytes(row))

    raw_image = b"".join(rows)
    ihdr = struct.pack("!IIBBBBB", size, size, 8, 2, 0, 0, 0)  # 8-bit RGB
    idat = zlib.compress(raw_image, level=9)

    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", ihdr)
        + _png_chunk(b"IDAT", idat)
        + _png_chunk(b"IEND", b"")
    )


def main() -> None:
    repo_root = Path(__file__).resolve().parents[2]
    public_dir = repo_root / "frontend" / "public"
    public_dir.mkdir(parents=True, exist_ok=True)

    targets = [
        ("icon-192.png", 192, False),
        ("icon-512.png", 512, False),
        ("apple-touch-icon.png", 180, True),
    ]
    for filename, size, full_bleed in targets:
        out_path = public_dir / filename
        out_path.write_bytes(render_icon_png(size, full_bleed=full_bleed))
        print(f"Wrote {out_path} ({size}x{size}, {out_path.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
