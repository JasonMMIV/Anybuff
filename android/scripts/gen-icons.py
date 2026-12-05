#!/usr/bin/env python
"""Generate Android adaptive, legacy, and notification icons from desktop/resources/icon.png.

Uses the 2048x2048 Windows desktop icon (`desktop/resources/icon.png`) as the
single source of truth (user decision 2026-09-03, re-aligned 2026-12-05).

The Windows icon is a squircle badge featuring a vibrant diagonal dual-glow
mesh gradient (electric cyan blooms ~#03FCFF upper-right and ~#01FFFF lower-left
against deep royal blue ~#0125FD top-left and ~#000AFC bottom-right) and a
crisp white `>_*` glyph centered optically within the badge.

Outputs (into app/src/main/res):
  drawable-nodpi/ic_launcher_background.png  -- 432x432 opaque mesh gradient
                                                (72dp inner viewport matches
                                                desktop 1:1; 18dp bleed & glyph
                                                cutouts solved via multi-scale
                                                Laplace harmonic inpaint)
  drawable-nodpi/ic_launcher_foreground.png  -- 432x432 RGBA white `>_*` glyph
                                                supersampled 7.1x inside the
                                                inner 72dp viewport (strictly
                                                within 66dp safe zone)
  drawable-nodpi/ic_launcher_monochrome.png  -- 432x432 RGBA silhouette for
                                                Android 13+ themed icons
  drawable-*/ic_notification.png             -- aspect-preserved white `>_*`
                                                glyph (24..96px, 84% span)
  mipmap-*/ic_launcher.png                   -- legacy 48..192px rasters directly
                                                downsampled from clean RGBA source
  values/colors.xml                          -- ic_launcher_background (#0125FD)
"""

from __future__ import annotations

import os
import re

import numpy as np
from PIL import Image, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
RES = os.path.join(HERE, "..", "app", "src", "main", "res")
SOURCE = os.path.join(HERE, "..", "..", "desktop", "resources", "icon.png")

FG_SIZE = 432   # 108dp @ xxxhdpi (4x)
VIEW_SIZE = 288  # 72dp visible adaptive viewport
PAD = (FG_SIZE - VIEW_SIZE) // 2  # 72px (18dp) bleed per side
DEEP = (1, 37, 253)  # #0125FD royal blue fallback


def solve_harmonic(canvas: np.ndarray, known: np.ndarray) -> np.ndarray:
    """Solve discrete Laplace equation (nabla^2 u = 0) with Neumann outer edges
    using a coarse-to-fine multi-scale red-black SOR pyramid."""
    levels: list[tuple[np.ndarray, np.ndarray]] = [(canvas, known)]
    cur_img, cur_m = canvas, known
    while cur_img.shape[0] > 27:
        nh, nw = cur_img.shape[0] // 2, cur_img.shape[1] // 2
        m_f = cur_m.astype(np.float32)
        m2 = m_f.reshape(nh, 2, nw, 2).sum(axis=(1, 3))
        i2 = (cur_img * m_f[:, :, None]).reshape(nh, 2, nw, 2, 3).sum(axis=(1, 3))
        next_m = m2 > 0
        next_i = np.where(next_m[:, :, None], i2 / np.maximum(m2[:, :, None], 1.0), 0.0)
        levels.append((next_i, next_m))
        cur_img, cur_m = next_i, next_m

    u, m = levels[-1]
    u = u.copy()
    u[~m] = u[m].mean(axis=0)

    # Index 0 = finest (432x432), last index = coarsest (27x27).
    iters_by_lvl = [30, 50, 80, 120, 200]
    omega = 1.65
    for lvl in range(len(levels) - 1, -1, -1):
        target, m = levels[lvl]
        if lvl < len(levels) - 1:
            h, w = target.shape[:2]
            up = np.zeros((h, w, 3), dtype=np.float32)
            for c in range(3):
                up[:, :, c] = np.array(
                    Image.fromarray(u[:, :, c], mode="F").resize((w, h), Image.BILINEAR)
                )
            u = np.where(m[:, :, None], target, up)

        h, w = u.shape[:2]
        yy, xx = np.indices((h, w))
        red = ((yy + xx) % 2 == 0) & (~m)
        black = ((yy + xx) % 2 == 1) & (~m)
        iters = iters_by_lvl[lvl] if lvl < len(iters_by_lvl) else 200
        for _ in range(iters):
            for color_mask in (red, black):
                p = np.pad(u, ((1, 1), (1, 1), (0, 0)), mode="edge")
                avg = 0.25 * (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:])
                u[color_mask] = (1.0 - omega) * u[color_mask] + omega * avg[color_mask]

    return np.clip(u, 0.0, 255.0)


def main() -> None:
    # Load desktop/resources/icon.png (2048x2048). Note that it uses a PNG tRNS
    # color-key (206, 237, 220) for transparent corners; always mask by alpha > 128.
    src = Image.open(SOURCE).convert("RGBA")
    a = np.array(src, dtype=np.float32)
    alpha_src = a[:, :, 3] > 128

    # ── 1. Adaptive background (432x432 in drawable-nodpi/) ─────────────────
    alpha_eroded = (
        np.array(
            Image.fromarray((alpha_src.astype(np.uint8) * 255)).filter(
                ImageFilter.MinFilter(13)
            )
        )
        > 128
    )
    logo_dilated = (
        np.array(
            Image.fromarray(((a[:, :, 0] > 14) & alpha_src).astype(np.uint8) * 255).filter(
                ImageFilter.MaxFilter(33)
            )
        )
        > 128
    )
    known_2048 = (alpha_eroded & (~logo_dilated)).astype(np.float32)

    w288 = np.array(
        Image.fromarray(known_2048, mode="F").resize((VIEW_SIZE, VIEW_SIZE), Image.BOX)
    )
    rgb288 = np.zeros((VIEW_SIZE, VIEW_SIZE, 3), dtype=np.float32)
    for c in range(3):
        ch_sum = np.array(
            Image.fromarray(a[:, :, c] * known_2048, mode="F").resize(
                (VIEW_SIZE, VIEW_SIZE), Image.BOX
            )
        )
        rgb288[:, :, c] = np.where(w288 > 0.99, ch_sum / np.maximum(w288, 1e-6), 0.0)
    known288 = w288 > 0.99

    canvas = np.zeros((FG_SIZE, FG_SIZE, 3), dtype=np.float32)
    known = np.zeros((FG_SIZE, FG_SIZE), dtype=bool)
    canvas[PAD : PAD + VIEW_SIZE, PAD : PAD + VIEW_SIZE] = rgb288
    known[PAD : PAD + VIEW_SIZE, PAD : PAD + VIEW_SIZE] = known288

    bg_arr = solve_harmonic(canvas, known).round().astype(np.uint8)
    bg_img = Image.fromarray(bg_arr, mode="RGB")

    nodpi_dir = os.path.join(RES, "drawable-nodpi")
    os.makedirs(nodpi_dir, exist_ok=True)
    bg_path = os.path.join(nodpi_dir, "ic_launcher_background.png")
    bg_img.save(bg_path)
    print(f"background -> drawable-nodpi/ic_launcher_background.png ({FG_SIZE}x{FG_SIZE})")

    # ── 2. Adaptive foreground & monochrome (432x432 in drawable-nodpi/) ────
    logo_alpha_2048 = np.clip((a[:, :, 0] - 64.0) / (235.0 - 64.0), 0.0, 1.0) * alpha_src
    logo_alpha_u8_2048 = (logo_alpha_2048 * 255.0).round().astype(np.uint8)
    logo_alpha_288 = np.array(
        Image.fromarray(logo_alpha_u8_2048, mode="L").resize(
            (VIEW_SIZE, VIEW_SIZE), Image.LANCZOS
        )
    )

    fg_arr = np.zeros((FG_SIZE, FG_SIZE, 4), dtype=np.uint8)
    fg_arr[PAD : PAD + VIEW_SIZE, PAD : PAD + VIEW_SIZE, :3] = 255
    fg_arr[PAD : PAD + VIEW_SIZE, PAD : PAD + VIEW_SIZE, 3] = logo_alpha_288
    fg_img = Image.fromarray(fg_arr, mode="RGBA")

    fg_path = os.path.join(nodpi_dir, "ic_launcher_foreground.png")
    mono_path = os.path.join(nodpi_dir, "ic_launcher_monochrome.png")
    fg_img.save(fg_path)
    fg_img.save(mono_path)
    print(f"foreground -> drawable-nodpi/ic_launcher_foreground.png ({FG_SIZE}x{FG_SIZE})")
    print(f"monochrome -> drawable-nodpi/ic_launcher_monochrome.png ({FG_SIZE}x{FG_SIZE})")

    # ── 3. Clean up legacy unqualified drawable/ic_launcher_*.png ───────────
    legacy_drawable_dir = os.path.join(RES, "drawable")
    for fname in (
        "ic_launcher_background.png",
        "ic_launcher_foreground.png",
        "ic_launcher_monochrome.png",
    ):
        old_path = os.path.join(legacy_drawable_dir, fname)
        if os.path.exists(old_path):
            os.remove(old_path)
            print(f"removed legacy {old_path}")
    if os.path.isdir(legacy_drawable_dir) and not os.listdir(legacy_drawable_dir):
        os.rmdir(legacy_drawable_dir)
        print("removed empty drawable/ directory")

    # ── 4. colors.xml fallback color ────────────────────────────────────────
    deep_hex = "#{:02X}{:02X}{:02X}".format(*DEEP)
    colors_xml = os.path.join(RES, "values", "colors.xml")
    with open(colors_xml, encoding="utf-8") as f:
        colors = f.read()
    new_colors = re.sub(
        r'<color name="ic_launcher_background">[^<]*</color>',
        f'<color name="ic_launcher_background">{deep_hex}</color>',
        colors,
    )
    if "ic_launcher_background" not in new_colors:
        new_colors = new_colors.replace(
            "</resources>",
            f'    <color name="ic_launcher_background">{deep_hex}</color>\n</resources>',
        )
    if new_colors != colors:
        with open(colors_xml, "w", encoding="utf-8") as f:
            f.write(new_colors)
        print(f"ic_launcher_background color -> {deep_hex}")
    else:
        print(f"ic_launcher_background color already {deep_hex}")

    # ── 5. Notification small icon (aspect-preserved white glyph) ───────────
    logo_alpha_img = Image.fromarray(logo_alpha_u8_2048, mode="L")
    bbox = logo_alpha_img.getbbox()
    if bbox is None:
        raise RuntimeError("Failed to locate white logo bounding box in source icon.")
    cropped_alpha = logo_alpha_img.crop(bbox)
    cw, ch = cropped_alpha.size

    notif_sizes = {"mdpi": 24, "hdpi": 36, "xhdpi": 48, "xxhdpi": 72, "xxxhdpi": 96}
    for density, size in notif_sizes.items():
        out_dir = os.path.join(RES, f"drawable-{density}")
        os.makedirs(out_dir, exist_ok=True)
        target_max = max(1, round(size * 0.84))
        scale = target_max / max(cw, ch)
        nw = max(1, round(cw * scale))
        nh = max(1, round(ch * scale))
        resized_alpha = cropped_alpha.resize((nw, nh), Image.LANCZOS)

        glyph = Image.new("RGBA", (nw, nh), (255, 255, 255, 0))
        glyph.putalpha(resized_alpha)
        canvas_notif = Image.new("RGBA", (size, size), (255, 255, 255, 0))
        canvas_notif.alpha_composite(glyph, ((size - nw) // 2, (size - nh) // 2))
        canvas_notif.save(os.path.join(out_dir, "ic_notification.png"))
    print("notification glyph -> drawable-*/ic_notification.png")

    # ── 6. Legacy launcher PNGs (pre-26): clean RGBA downsample ─────────────
    src_clean = a.copy()
    src_clean[src_clean[:, :, 3] == 0, :3] = 0.0
    src_clean_img = Image.fromarray(src_clean.round().astype(np.uint8), mode="RGBA")

    legacy_sizes = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
    for density, size in legacy_sizes.items():
        out_dir = os.path.join(RES, f"mipmap-{density}")
        os.makedirs(out_dir, exist_ok=True)
        src_clean_img.resize((size, size), Image.LANCZOS).save(
            os.path.join(out_dir, "ic_launcher.png")
        )
    print("legacy launcher rasters -> mipmap-*/ic_launcher.png")
    print("done.")


if __name__ == "__main__":
    main()
