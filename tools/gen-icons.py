# -*- coding: utf-8 -*-
"""从项目根目录的 logo.png 生成 Chrome 扩展图标（16/32/48/128）。

用法：python3 tools/gen-icons.py
依赖：Pillow（pip install Pillow）
"""
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / 'logo.png'
OUT = ROOT / 'src' / 'icons'
SIZES = (16, 32, 48, 128)

# 水彩字标居中于 2048x2048 画布，按图案边界取正方形并留 ~8% 余量
CROP = (0.177, 0.127, 0.861, 0.811)


def main():
    im = Image.open(SRC).convert('RGB')
    w, h = im.size
    box = tuple(round(v * (w if i % 2 == 0 else h)) for i, v in enumerate(CROP))
    im = im.crop(box)
    for size in SIZES:
        im.resize((size, size), Image.LANCZOS).save(OUT / f'icon{size}.png')
        print(f'icon{size}.png')


if __name__ == '__main__':
    main()
