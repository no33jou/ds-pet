"""
Turns the fish's static sticker art into animated stickers: frames for `encode.swift`.

Sunny plays a sticker whose file is an MP4 (as the Sunny iOS client makes them): H.264, no alpha,
so the art sits on white like the client's own GIF imports.

Each drawing is rigged like a paper puppet: a few soft-edged regions (head, tail, hands, the
marks already drawn beside her) that turn, slide or swell on their own while the rest stays put,
plus a slow wave through the hair. Nothing is drawn on top — only the art itself moves. Eyes are
left alone: pressing them shut by warping smears the lashes and the fringe. Every
motion runs a whole number of cycles per loop, so the last frame meets the first.

Coordinates are fractions of the square the art is fitted into (bottom-centred), x right, y down.

usage: python3 ops/stickers/animate.py <art dir> <out dir> [name …]
  writes <out>/<name>/000.png … and <out>/<name>.png (the poster frame, also the thumbnail)
"""
import math
import sys
from pathlib import Path
from PIL import Image

SIDE = 360  # the Sunny iOS client's animated sticker resolution
WORK = SIDE * 2  # warped at 2× and shrunk, for clean edges
GRID = 48  # mesh cells per side
ROOM = 0.9  # the art's share of the frame; the rest is room to move
FPS = 24
TAU = math.tau


def smooth(x):
    x = max(0.0, min(1.0, x))
    return x * x * (3 - 2 * x)


def weight(p, centre, radius, core=0.5):
    """1 inside the core of an ellipse, easing to 0 at its edge."""
    d = math.hypot((p[0] - centre[0]) / radius[0], (p[1] - centre[1]) / radius[1])
    return smooth((1 - d) / (1 - core))


# A bone is a function p → (dx, dy): how far the point at p moves in this frame.
def turn(centre, radius, pivot, degrees, core=0.5):
    cos, sin = math.cos(math.radians(degrees)), math.sin(math.radians(degrees))

    def bone(p):
        w = weight(p, centre, radius, core)
        if w == 0:
            return 0.0, 0.0
        x, y = p[0] - pivot[0], p[1] - pivot[1]
        return w * (x * cos - y * sin - x), w * (x * sin + y * cos - y)

    return bone


def slide(centre, radius, dx, dy, core=0.5):
    def bone(p):
        w = weight(p, centre, radius, core)
        return w * dx, w * dy

    return bone


def swell(centre, radius, sx, sy=None, pivot=None, core=0.5):
    sy = sx if sy is None else sy
    pivot = pivot or centre

    def bone(p):
        w = weight(p, centre, radius, core)
        return w * (p[0] - pivot[0]) * (sx - 1), w * (p[1] - pivot[1]) * (sy - 1)

    return bone


def hair(t, amount=0.006, top=0.55, cycles=1):
    """A sideways wave running down the hair below `top`, stronger toward the tips and the sides."""

    def bone(p):
        depth = smooth((p[1] - top) / (1 - top))
        side = smooth(abs(p[0] - 0.5) / 0.35)
        return amount * depth * (0.4 + 0.6 * side) * math.sin(TAU * (cycles * t - 1.4 * p[1])), 0.0

    return bone


def everything(dx=0.0, dy=0.0):
    return lambda p: (dx, dy)


def breathe(t, cycles=1, amount=0.012):
    """Shoulders rise and fall; the floor stays where it is."""
    return swell((0.5, 0.9), (0.6, 0.45), 1.0, 1 + amount * math.sin(TAU * cycles * t), pivot=(0.5, 1.0), core=0.3)


def wave(t, cycles=1, phase=0.0):
    return math.sin(TAU * (cycles * t + phase))


def beat(t, at, width):
    """A single bump 0→1→0 centred on `at` (fractions of the loop), `width` wide; wraps around."""
    d = abs((t - at + 0.5) % 1 - 0.5) / (width / 2)
    return 0.5 + 0.5 * math.cos(math.pi * d) if d < 1 else 0.0


# name → (source art, seconds, rig(t) → bones). t runs 0…1 over the loop.

def rig_cheer(t):  # 冲鸭：握拳往上顶两下，星星跟着亮
    pump = max(0.0, wave(t, 2)) ** 1.5
    return [
        slide((0.385, 0.755), (0.11, 0.12), 0, -0.035 * pump),
        slide((0.635, 0.75), (0.11, 0.12), 0, -0.035 * pump),
        turn((0.47, 0.4), (0.52, 0.42), (0.5, 0.74), 2.0 * wave(t, 2), core=0.6),
        everything(dy=-0.012 * pump),
        turn((0.87, 0.6), (0.13, 0.15), (0.83, 0.74), 9 * wave(t, 2, 0.1)),
        swell((0.15, 0.44), (0.09, 0.11), 1 + 0.3 * wave(t, 2)),
        swell((0.875, 0.42), (0.06, 0.07), 1 + 0.35 * wave(t, 2, 0.5)),
        hair(t, 0.005, cycles=2),
    ]


def rig_sleepy(t):  # 打哈欠：头慢慢垂下去，猛地一醒
    droop = smooth(t / 0.7) if t < 0.7 else 1 - smooth((t - 0.7) / 0.12) if t < 0.82 else 0.0
    return [
        turn((0.5, 0.42), (0.52, 0.42), (0.52, 0.76), 6 * droop, core=0.6),
        everything(dy=0.012 * droop),
        breathe(t, 2, 0.014),
        turn((0.865, 0.68), (0.13, 0.15), (0.83, 0.8), 5 * wave(t, 1)),
        hair(t, 0.004),
        swell((0.585, 0.68), (0.07, 0.07), 1 + 0.12 * droop),
    ]


def rig_yay(t):  # 蹦起来：举着手左右摇
    sway = wave(t, 2)
    hop = abs(wave(t, 2))
    return [
        turn((0.5, 0.45), (0.62, 0.5), (0.5, 0.95), 3.5 * sway, core=0.7),
        slide((0.1, 0.46), (0.12, 0.13), 0, -0.03 * hop),
        slide((0.9, 0.44), (0.12, 0.13), 0, -0.03 * hop),
        everything(dy=-0.02 * hop),
        turn((0.9, 0.66), (0.11, 0.14), (0.87, 0.8), 10 * wave(t, 2, 0.15)),
        swell((0.135, 0.33), (0.06, 0.07), 1 + 0.35 * wave(t, 2)),
        swell((0.855, 0.37), (0.05, 0.06), 1 + 0.35 * wave(t, 2, 0.5)),
        hair(t, 0.006, cycles=2),
    ]


def rig_sob(t):  # 呜呜：一抽一抽，眼泪往下滑
    sniff = beat(t, 0.25, 0.22) + beat(t, 0.75, 0.22)
    tear = (t * 2) % 1
    return [
        everything(dy=-0.012 * sniff),
        swell((0.5, 0.86), (0.5, 0.3), 1.0, 1 + 0.03 * sniff, pivot=(0.5, 1.0), core=0.3),
        turn((0.47, 0.42), (0.52, 0.42), (0.5, 0.74), 1.5 * wave(t, 1), core=0.6),
        everything(dx=0.003 * wave(t, 8) * sniff),
        slide((0.652, 0.625), (0.035, 0.045), 0, 0.022 * tear),
        turn((0.9, 0.6), (0.12, 0.14), (0.87, 0.74), -6 * sniff),
        hair(t, 0.004),
    ]


def rig_busy(t):  # 赶工：两只手轮流敲，汗珠往下滑
    tap = wave(t, 6)
    return [
        slide((0.425, 0.945), (0.06, 0.05), 0, 0.01 * max(0.0, tap)),
        slide((0.565, 0.95), (0.06, 0.05), 0, 0.01 * max(0.0, -tap)),
        turn((0.5, 0.45), (0.52, 0.42), (0.5, 0.78), 1.2 * wave(t, 2), core=0.6),
        everything(dy=0.004 * wave(t, 6)),
        slide((0.672, 0.705), (0.03, 0.04), 0, 0.02 * t),
        turn((0.9, 0.67), (0.12, 0.15), (0.88, 0.8), 6 * wave(t, 1)),
        hair(t, 0.003),
    ]


def rig_roger(t):  # 遵命：敬礼，利落地点一下头
    nod = beat(t, 0.3, 0.3)
    return [
        turn((0.5, 0.45), (0.55, 0.45), (0.52, 0.78), 5 * nod, core=0.65),
        everything(dy=0.014 * nod),
        turn((0.9, 0.67), (0.12, 0.15), (0.87, 0.8), 8 * wave(t, 2)),
        breathe(t, 1),
        hair(t, 0.004),
    ]


def rig_angry(t):  # 气鼓鼓：腮帮子一鼓一鼓，青筋直跳
    puff = 0.5 + 0.5 * wave(t, 2)
    return [
        swell((0.5, 0.63), (0.26, 0.16), 1 + 0.05 * puff, 1 + 0.02 * puff),
        everything(dx=0.004 * wave(t, 10)),
        swell((0.815, 0.35), (0.1, 0.11), 1 + 0.28 * wave(t, 4)),
        turn((0.815, 0.35), (0.1, 0.11), (0.815, 0.35), 10 * wave(t, 2)),
        swell((0.5, 0.88), (0.5, 0.3), 1.0, 1 + 0.02 * puff, pivot=(0.5, 1.0), core=0.3),
        turn((0.865, 0.68), (0.12, 0.15), (0.83, 0.8), 14 * wave(t, 4)),
        hair(t, 0.004, cycles=2),
    ]


def rig_thanks(t):  # 鞠躬：低头，爱心飘一下
    bow = beat(t, 0.35, 0.5)
    return [
        turn((0.5, 0.45), (0.55, 0.45), (0.5, 0.8), 7 * bow, core=0.65),
        everything(dy=0.02 * bow),
        swell((0.745, 0.415), (0.09, 0.1), 1 + 0.25 * wave(t, 2)),
        slide((0.745, 0.415), (0.1, 0.11), 0, -0.02 * wave(t, 1)),
        turn((0.9, 0.68), (0.12, 0.15), (0.87, 0.8), 7 * wave(t, 2)),
        hair(t, 0.004),
    ]


def rig_hug(t):  # 蹭蹭：脸贴着玩偶来回蹭
    rub = wave(t, 2)
    return [
        turn((0.5, 0.42), (0.58, 0.45), (0.52, 0.78), 3.5 * rub, core=0.65),
        turn((0.63, 0.74), (0.17, 0.15), (0.63, 0.8), -5 * rub),
        slide((0.63, 0.74), (0.17, 0.15), 0, -0.012 * max(0.0, rub)),
        swell((0.775, 0.585), (0.07, 0.09), 1 + 0.3 * wave(t, 2, 0.25)),
        slide((0.775, 0.585), (0.08, 0.1), 0, -0.012 * wave(t, 1)),
        turn((0.9, 0.62), (0.1, 0.13), (0.88, 0.74), 8 * wave(t, 2, 0.2)),
        breathe(t, 1),
        hair(t, 0.005, cycles=2),
    ]


STICKERS = {
    "冲鸭": ("加油", 1.5, rig_cheer),
    "打哈欠": ("困了", 3.0, rig_sleepy),
    "蹦起来": ("好耶", 1.5, rig_yay),
    "呜呜": ("委屈", 2.0, rig_sob),
    "赶工": ("忙碌中", 2.0, rig_busy),
    "遵命": ("收到", 2.0, rig_roger),
    "气鼓鼓": ("生气", 1.5, rig_angry),
    "鞠躬": ("谢谢", 2.5, rig_thanks),
    "蹭蹭": ("贴贴", 2.0, rig_hug),
}


def stage(art):
    """The art on a transparent square canvas, bottom-centred, with room around it to move."""
    box = round(WORK * ROOM)
    side = max(art.size)
    square = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    square.alpha_composite(art, ((side - art.width) // 2, side - art.height))
    canvas = Image.new("RGBA", (WORK, WORK), (0, 0, 0, 0))
    canvas.alpha_composite(square.resize((box, box), Image.LANCZOS), ((WORK - box) // 2, WORK - box - round(WORK * (1 - ROOM) / 3)))
    return canvas


def to_art(point):
    """Canvas fraction → the art square's fraction, where the rigs are written."""
    left = (1 - ROOM) / 2
    top = 1 - ROOM - (1 - ROOM) / 3
    return (point[0] - left) / ROOM, (point[1] - top) / ROOM


def frame(staged, bones):
    # Each mesh vertex looks up where its pixel comes from: itself, minus how far the puppet moved there.
    def source(i, j):
        p = to_art((i / GRID, j / GRID))
        dx = dy = 0.0
        for bone in bones:
            x, y = bone(p)
            dx += x
            dy += y
        return (i / GRID - dx * ROOM) * WORK, (j / GRID - dy * ROOM) * WORK

    points = [[source(i, j) for j in range(GRID + 1)] for i in range(GRID + 1)]
    cell = WORK / GRID
    mesh = []
    for i in range(GRID):
        for j in range(GRID):
            box = (round(i * cell), round(j * cell), round((i + 1) * cell), round((j + 1) * cell))
            mesh.append((box, (*points[i][j], *points[i][j + 1], *points[i + 1][j + 1], *points[i + 1][j])))
    warped = staged.transform((WORK, WORK), Image.MESH, mesh, Image.BICUBIC)
    canvas = Image.new("RGBA", (WORK, WORK), (255, 255, 255, 255))
    canvas.alpha_composite(warped)
    return canvas.resize((SIDE, SIDE), Image.LANCZOS).convert("RGB")


def main():
    art_dir, out_dir = Path(sys.argv[1]), Path(sys.argv[2])
    only = set(sys.argv[3:])
    for name, (source, seconds, rig) in STICKERS.items():
        if only and name not in only:
            continue
        staged = stage(Image.open(art_dir / f"{source}.png").convert("RGBA"))
        frames_dir = out_dir / name
        frames_dir.mkdir(parents=True, exist_ok=True)
        for old in frames_dir.glob("*.png"):
            old.unlink()
        count = round(seconds * FPS)
        for index in range(count):
            frame(staged, rig(index / count)).save(frames_dir / f"{index:03d}.png")
        frame(staged, []).save(out_dir / f"{name}.png")
        print(f"{name}: {count} frames from {source}.png")


if __name__ == "__main__":
    main()
