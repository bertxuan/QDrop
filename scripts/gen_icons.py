"""QDrop 品牌图标透明圆角抠图与全套多尺寸生成工具。"""

from __future__ import annotations

import argparse
from collections import deque
from math import hypot
from pathlib import Path
from typing import Iterable

from PIL import Image, ImageChops

_PNG_TARGETS: tuple[tuple[str, int], ...] = (
    ("apps/desktop/src-tauri/icons/32x32.png", 32),
    ("apps/desktop/src-tauri/icons/128x128.png", 128),
    ("apps/desktop/src-tauri/icons/128x128@2x.png", 256),
    ("apps/desktop/src-tauri/icons/icon.png", 512),
    ("apps/desktop/public/qdrop-icon.png", 256),
    ("packages/mobile-web/public/icons/icon-192.png", 192),
    ("packages/mobile-web/public/icons/icon-512.png", 512),
    ("packages/mobile-web/public/icons/apple-touch-icon.png", 180),
)

_ICO_TARGET: str = "apps/desktop/src-tauri/icons/icon.ico"
_ICO_SIZES: tuple[tuple[int, int], ...] = (
    (16, 16),
    (24, 24),
    (32, 32),
    (48, 48),
    (64, 64),
    (128, 128),
    (256, 256),
)

_FEATHER_BRIGHTNESS_MIN: int = 205
_FEATHER_CHROMA_MAX: int = 45
_FEATHER_RANGE: float = float(255 - _FEATHER_BRIGHTNESS_MIN)


def _is_light_background(
    pixel: tuple[int, int, int, int],
    brightness_min: int = 232,
    chroma_max: int = 28,
) -> bool:
    """判断像素是否为近白/浅灰不透明外部背景。"""
    r, g, b, a = pixel
    if a < 16:
        return False
    high = max(r, g, b)
    low = min(r, g, b)
    return low >= brightness_min and (high - low) <= chroma_max


def _as_rgba(value: float | tuple[int, ...]) -> tuple[int, int, int, int]:
    """将 Pillow PixelAccess 读取值收窄为 RGBA 四元组。"""
    if isinstance(value, tuple) and len(value) >= 4:
        return (int(value[0]), int(value[1]), int(value[2]), int(value[3]))
    raise TypeError(f"预期的 RGBA 像素值格式无效: {value!r}")


def _corner_samples(img: Image.Image) -> list[tuple[int, int, int, int]]:
    """采样四角像素，用于判断是否需要执行外围泛洪去白底或圆角遮罩。"""
    w, h = img.size
    coords: tuple[tuple[int, int], ...] = (
        (0, 0),
        (w - 1, 0),
        (0, h - 1),
        (w - 1, h - 1),
    )
    pixels = img.load()
    assert pixels is not None
    return [_as_rgba(pixels[x, y]) for x, y in coords]


def _has_existing_transparency(img: Image.Image) -> bool:
    """判断源图本身是否已带有实质透明区域（如预先制作好的圆角/镂空图标）。"""
    corners = _corner_samples(img)
    transparent_corners = sum(1 for c in corners if c[3] < 200)
    if transparent_corners >= 3:
        return True
    alpha = img.getchannel("A")
    extrema = alpha.getextrema()
    if isinstance(extrema, tuple) and len(extrema) == 2:
        low_val = extrema[0]
        return isinstance(low_val, (int, float)) and low_val < 16
    return False


def remove_exterior_white_bg(img: Image.Image) -> Image.Image:
    """使用边界 BFS 泛洪移除外部白色背景，并保留图形内部与透明边缘白色元素。"""
    rgba = img.convert("RGBA")
    corners = _corner_samples(rgba)
    light_opaque_corners = sum(
        1 for c in corners if c[3] >= 200 and _is_light_background(c)
    )
    if light_opaque_corners < 3:
        return rgba

    w, h = rgba.size
    pixels = rgba.load()
    assert pixels is not None

    visited = bytearray(w * h)
    # 仅标记原图不透明且被 BFS 判为浅色背景的像素，避免羽化误伤原有透明 PNG 的白色前景边缘
    removed_bg = bytearray(w * h)
    queue: deque[tuple[int, int]] = deque()

    def _enqueue(x: int, y: int) -> None:
        idx = y * w + x
        if visited[idx]:
            return
        px = _as_rgba(pixels[x, y])
        if px[3] < 16:
            # 沿原有透明像素继续遍历外围，但不将其纳入 removed_bg 触发羽化
            visited[idx] = 1
            queue.append((x, y))
        elif _is_light_background(px):
            visited[idx] = 1
            removed_bg[idx] = 1
            queue.append((x, y))

    for x in range(w):
        _enqueue(x, 0)
        _enqueue(x, h - 1)
    for y in range(h):
        _enqueue(0, y)
        _enqueue(w - 1, y)

    while queue:
        cx, cy = queue.popleft()
        for nx, ny in ((cx - 1, cy), (cx + 1, cy), (cx, cy - 1), (cx, cy + 1)):
            if 0 <= nx < w and 0 <= ny < h:
                _enqueue(nx, ny)

    # 清理外围白底
    for y in range(h):
        row_offset = y * w
        for x in range(w):
            idx = row_offset + x
            if removed_bg[idx]:
                r, g, b, _ = _as_rgba(pixels[x, y])
                pixels[x, y] = (r, g, b, 0)

    # 仅对紧邻“被 BFS 移除的不透明背景”的浅色抗锯齿边缘做柔和羽化
    for y in range(h):
        row_offset = y * w
        for x in range(w):
            idx = row_offset + x
            if removed_bg[idx]:
                continue
            r, g, b, a = _as_rgba(pixels[x, y])
            if a == 0:
                continue
            touches_removed_bg = False
            for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                if 0 <= nx < w and 0 <= ny < h and removed_bg[ny * w + nx]:
                    touches_removed_bg = True
                    break
            if touches_removed_bg and _is_light_background(
                (r, g, b, a),
                brightness_min=_FEATHER_BRIGHTNESS_MIN,
                chroma_max=_FEATHER_CHROMA_MAX,
            ):
                whiteness = min(r, g, b)
                new_alpha = int(a * max(0.0, (255.0 - whiteness) / _FEATHER_RANGE))
                pixels[x, y] = (r, g, b, min(a, new_alpha))

    return rgba


def _crop_and_center(img: Image.Image, canvas_size: int = 1024, fill_ratio: float = 0.92) -> Image.Image:
    """裁切透明边距后居中铺放到高分辨率方形画布。"""
    alpha = img.getchannel("A")
    bbox = alpha.getbbox()
    if bbox is None:
        raise ValueError("处理后图像完全透明，无法生成有效图标（请检查源图是否为纯白或全透明图片）。")
    cropped = img.crop(bbox)

    cw, ch = cropped.size
    max_side = max(cw, ch, 1)
    target_box = int(round(canvas_size * fill_ratio))
    scale = target_box / max_side
    nw = max(1, int(round(cw * scale)))
    nh = max(1, int(round(ch * scale)))

    resized = cropped.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (canvas_size, canvas_size), (0, 0, 0, 0))
    offset_x = (canvas_size - nw) // 2
    offset_y = (canvas_size - nh) // 2
    canvas.paste(resized, (offset_x, offset_y), resized)
    return canvas


def build_sdf_rounded_mask(size: int, radius_ratio: float = 0.22, aa_width: float = 1.5) -> Image.Image:
    """使用有符号距离场 (SDF) 生成高质量抗锯齿圆角遮罩。"""
    half = size / 2.0
    radius = size * radius_ratio
    inner_half = half - radius

    mask = Image.new("L", (size, size), 255)
    pixels = mask.load()
    assert pixels is not None

    for y in range(size):
        dy = abs((y + 0.5) - half) - inner_half
        if dy <= -aa_width:
            continue
        for x in range(size):
            dx = abs((x + 0.5) - half) - inner_half
            if dx <= -aa_width and dy <= -aa_width:
                continue
            ox = dx if dx > 0.0 else 0.0
            oy = dy if dy > 0.0 else 0.0
            outside = hypot(ox, oy)
            inside = min(max(dx, dy), 0.0)
            dist = outside + inside - radius
            if dist <= -aa_width:
                alpha = 255
            elif dist >= aa_width:
                alpha = 0
            else:
                t = (dist + aa_width) / (2.0 * aa_width)
                alpha = int(round((1.0 - t) * 255.0))
            pixels[x, y] = alpha

    return mask


def prepare_master_icon(source_path: Path, master_size: int = 1024) -> Image.Image:
    """读取源图并生成透明抗锯齿圆角母版图标。"""
    with Image.open(source_path) as raw:
        raw_rgba = raw.convert("RGBA")
        # 若源图本身非纯不透明矩形（已有透明圆角或镂空形状），避免二次套用 SDF 圆角遮罩误裁边缘
        source_has_alpha_shape = _has_existing_transparency(raw_rgba)
        cleaned = remove_exterior_white_bg(raw_rgba)
        centered = _crop_and_center(cleaned, canvas_size=master_size, fill_ratio=0.92)
        if not source_has_alpha_shape:
            sdf_mask = build_sdf_rounded_mask(master_size, radius_ratio=0.22, aa_width=1.75)
            existing_alpha = centered.getchannel("A")
            merged_alpha = ImageChops.multiply(existing_alpha, sdf_mask)
            centered.putalpha(merged_alpha)
        return centered


def generate_all(source_path: Path, repo_root: Path) -> list[Path]:
    """输出全套桌面端 Tauri 与手机端 PWA 图标。"""
    master = prepare_master_icon(source_path)
    written: list[Path] = []

    for rel_path, dim in _PNG_TARGETS:
        out_path = repo_root / rel_path
        out_path.parent.mkdir(parents=True, exist_ok=True)
        resized = master.resize((dim, dim), Image.Resampling.LANCZOS)
        resized.save(out_path, format="PNG", optimize=True)
        written.append(out_path)
        print(f"[OK] {rel_path} ({dim}x{dim} RGBA)")

    ico_path = repo_root / _ICO_TARGET
    ico_path.parent.mkdir(parents=True, exist_ok=True)
    ico_base = master.resize((256, 256), Image.Resampling.LANCZOS)
    ico_base.save(ico_path, format="ICO", sizes=list(_ICO_SIZES))
    written.append(ico_path)
    sizes_text = ", ".join(f"{w}x{h}" for w, h in _ICO_SIZES)
    print(f"[OK] {_ICO_TARGET} ({sizes_text})")

    return written


def _parse_args(argv: Iterable[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="生成 QDrop 全套透明圆角图标")
    parser.add_argument("--source", required=True, help="源图标文件路径（PNG/JPG/WEBP 等）")
    parser.add_argument("--repo-root", required=True, help="QDrop-Next 仓库根目录")
    return parser.parse_args(list(argv) if argv is not None else None)


def main(argv: Iterable[str] | None = None) -> int:
    args = _parse_args(argv)
    source_path = Path(args.source).resolve()
    repo_root = Path(args.repo_root).resolve()

    if not source_path.is_file():
        raise FileNotFoundError(f"源图标文件不存在: {source_path}")
    if not repo_root.is_dir():
        raise FileNotFoundError(f"仓库根目录不存在: {repo_root}")

    written = generate_all(source_path, repo_root)
    print(f"\n共生成 {len(written)} 个图标资源。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
