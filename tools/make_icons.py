"""
从 Gemini 设计稿生成插件图标。

设计稿是一张 1152×864 的品牌板（左边 App Icon、右边文字标、下方三张预览图）。
这张脚本负责把板子上的 App Icon 抠出来，做成透明底的主图，
再派生 Chrome / Edge 需要的 16 / 32 / 48 / 128 四个尺寸。

产物：
  icons/logo-master.png     512×512 透明底主图（唯一真源，可反复重新生成）
  icons/icon16.png
  icons/icon32.png
  icons/icon48.png
  icons/icon128.png
  docs/screenshots/3-brand.png   整张品牌板（README 用）

用法：
  python tools/make_icons.py            # 用仓库里的 logo-master.png 重新导出四档尺寸
  python tools/make_icons.py --extract <设计稿路径>   # 从设计稿重新抠主图后再导出

抠图原理：
  设计稿背景是接近纯白的浅色渐变，图标本体是饱和的蓝紫青色渐变圆角方块。
  所以从画面四边向内做「低饱和」漫延就能把背景整片剔掉；
  内部的高饱和像素和被包住的白色气泡都不会被误伤。
"""

import os
import sys
from collections import deque

from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ICONS_DIR = os.path.join(ROOT, "icons")
DOCS_DIR = os.path.join(ROOT, "docs", "screenshots")

MASTER = os.path.join(ICONS_DIR, "logo-master.png")
SIZES = (16, 32, 48, 128)

# 设计稿上 App Icon 的位置（1152×864 版式里实测出来的）
BOARD_BOX = (230, 248, 473, 490)

# 「低饱和」判定：低于这个值算背景
SAT_BG = 0.18


def _sat(p):
    mx, mn = max(p), min(p)
    return 0 if mx == 0 else (mx - mn) / mx


def extract_master(board_path, out_path):
    """从设计稿里抠出透明底的 App Icon 主图"""
    board = Image.open(board_path).convert("RGB")
    im = board.crop(BOARD_BOX)
    W, H = im.size
    px = im.load()

    # 1) 从四边向内漫延，只走低饱和像素
    visited = [[False] * W for _ in range(H)]
    q = deque()
    for x in range(W):
        for y in (0, H - 1):
            if not visited[y][x]:
                visited[y][x] = True
                q.append((x, y))
    for y in range(H):
        for x in (0, W - 1):
            if not visited[y][x]:
                visited[y][x] = True
                q.append((x, y))

    bg = [[False] * W for _ in range(H)]
    while q:
        x, y = q.popleft()
        if _sat(px[x, y]) > SAT_BG:
            continue
        bg[y][x] = True
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nx, ny = x + dx, y + dy
            if 0 <= nx < W and 0 <= ny < H and not visited[ny][nx]:
                visited[ny][nx] = True
                q.append((nx, ny))

    alpha = [[255] * W for _ in range(H)]
    for y in range(H):
        for x in range(W):
            if bg[y][x]:
                alpha[y][x] = 0

    # 2) 抹掉抗锯齿留下的 1px 灰边：低饱和且紧挨透明区的一并去掉
    for _ in range(2):
        drop = []
        for y in range(H):
            for x in range(W):
                if alpha[y][x] == 0 or _sat(px[x, y]) > 0.30:
                    continue
                for dx in (-1, 0, 1):
                    for dy in (-1, 0, 1):
                        nx, ny = x + dx, y + dy
                        if 0 <= nx < W and 0 <= ny < H and alpha[ny][nx] == 0:
                            drop.append((x, y))
                            break
                    else:
                        continue
                    break
        for x, y in drop:
            alpha[y][x] = 0

    out = im.convert("RGBA")
    op = out.load()
    for y in range(H):
        for x in range(W):
            p = px[x, y]
            op[x, y] = (p[0], p[1], p[2], alpha[y][x])

    bbox = out.getchannel("A").getbbox()
    if bbox:
        out = out.crop(bbox)

    os.makedirs(ICONS_DIR, exist_ok=True)
    out.save(out_path, "PNG")
    print(f"master -> {out_path} ({out.size[0]}x{out.size[1]})")
    return out


def save_board(board_path):
    """整张品牌板存一份，README 用"""
    os.makedirs(DOCS_DIR, exist_ok=True)
    dst = os.path.join(DOCS_DIR, "3-brand.png")
    Image.open(board_path).convert("RGB").save(dst, "PNG")
    print(f"brand  -> {dst}")


def export_sizes(master_path):
    master = Image.open(master_path).convert("RGBA")
    # 主图先补到正方形，居中，避免不同宽高导致拉伸
    w, h = master.size
    side = max(w, h)
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    canvas.alpha_composite(master, ((side - w) // 2, (side - h) // 2))

    for size in SIZES:
        img = canvas.resize((size, size), Image.LANCZOS)
        path = os.path.join(ICONS_DIR, f"icon{size}.png")
        img.save(path, "PNG")
        print(f"generated {path} ({size}x{size})")


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "--extract":
        board_path = sys.argv[2]
        extract_master(board_path, MASTER)
        save_board(board_path)
    elif not os.path.isfile(MASTER):
        sys.exit(
            "icons/logo-master.png 不存在。\n"
            "先跑一次：python tools/make_icons.py --extract <设计稿路径>"
        )
    export_sizes(MASTER)
