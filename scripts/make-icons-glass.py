#!/usr/bin/env python3
"""Значок «стеклянная плитка + призрак + ключ» (Fox 30.09.2026) — настольный мессенджер и Android.

Исходник — brand/prizrak-icon-glass-source.png (512×512, уже с прозрачным фоном; ключ выходит за плитку слева
снизу). Сайт, Google Play (play-assets) и настольные Server/Drive/Node этот скрипт НЕ трогает.

Раскладывает:
  • десктоп (packages/desktop): build/icon.png 1024 по сетке macOS (значок в 824 из 1024), icon.icns (11 размеров),
    icon.ico (16–256), icon-256.png, renderer/appicon.png (уведомления, бейдж, эмблема в QR), трей 16/32;
  • Android (res/mipmap-*, 5 плотностей): адаптивная — фон графитовый радиальный под цвет плитки, значок на 56 %
    холста (целиком внутри безопасной зоны); legacy — как есть; round — на графитовом круге; src/assets/qr-logo.png.
Запуск из корня репозитория: python3 scripts/make-icons-glass.py   (детерминированный)
"""
import io, math, os, struct
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'brand', 'prizrak-icon-glass-source.png')
BG_IN, BG_OUT = (92, 106, 126), (34, 40, 52)   # графит: светлее в центре, темнее к краю (цвет самой плитки)

def badge_square():
    im = Image.open(SRC).convert('RGBA'); im = im.crop(im.getbbox())
    s = max(im.size); sq = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    sq.alpha_composite(im, ((s - im.size[0]) // 2, (s - im.size[1]) // 2)); return sq

def graphite(size, cy=.40, rad=.78):
    im = Image.new('RGB', (size, size)); p = im.load()
    for y in range(size):
        for x in range(size):
            d = min(1.0, math.hypot(x - size / 2, y - cy * size) / (rad * size)); t = d * d * (3 - 2 * d)
            p[x, y] = tuple(round(BG_IN[i] + (BG_OUT[i] - BG_IN[i]) * t) for i in range(3))
    return im.convert('RGBA')

def fit(badge, size, frac=1.0, canvas=None):
    c = canvas.copy() if canvas is not None else Image.new('RGBA', (size, size), (0, 0, 0, 0))
    s = max(1, round(size * frac)); b = badge.resize((s, s), Image.LANCZOS)
    c.alpha_composite(b, ((size - s) // 2, (size - s) // 2)); return c

def circle(im):
    m = Image.new('L', im.size, 0); ImageDraw.Draw(m).ellipse([0, 0, im.size[0] - 1, im.size[1] - 1], fill=255)
    o = im.copy(); a = o.getchannel('A'); o.putalpha(Image.composite(a, Image.new('L', a.size, 0), m)); return o

def save(im, rel):
    p = os.path.join(ROOT, rel)
    if not os.path.isdir(os.path.dirname(p)): print(f'  · пропуск (нет папки): {rel}'); return
    im.save(p); print(f'  ✓ {rel}  {im.size[0]}×{im.size[1]}')

def write_icns(master1024, rel):
    chunks = b''
    for typ, px in [('icp4', 16), ('icp5', 32), ('icp6', 64), ('ic07', 128), ('ic08', 256), ('ic09', 512),
                    ('ic10', 1024), ('ic11', 32), ('ic12', 64), ('ic13', 256), ('ic14', 512)]:
        buf = io.BytesIO(); master1024.resize((px, px), Image.LANCZOS).save(buf, 'PNG'); data = buf.getvalue()
        chunks += typ.encode() + struct.pack('>I', len(data) + 8) + data
    open(os.path.join(ROOT, rel), 'wb').write(b'icns' + struct.pack('>I', len(chunks) + 8) + chunks); print(f'  ✓ {rel}  (11 размеров)')

def main():
    badge = badge_square()
    save(badge.resize((1024, 1024), Image.LANCZOS), 'brand/prizrak-icon-glass.png')
    D = 'packages/desktop'
    mac = fit(badge, 1024, 824 / 1024)
    save(mac, f'{D}/build/icon.png'); write_icns(mac, f'{D}/build/icon.icns')
    save(fit(badge, 256, .96), f'{D}/build/icon-256.png')
    fit(badge, 256, .96).save(os.path.join(ROOT, D, 'build', 'icon.ico'), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]); print(f'  ✓ {D}/build/icon.ico  (16–256)')
    save(fit(badge, 256, .96), f'{D}/renderer/appicon.png')
    save(fit(badge, 32, 1.0), f'{D}/renderer/tray.png')
    save(fit(badge, 32, 1.0), f'{D}/renderer/tray-32.png')
    save(fit(badge, 16, 1.0), f'{D}/renderer/tray-16.png')
    RES = 'packages/mobile/android/app/src/main/res'
    for d, (leg, ad) in {'mdpi': (48, 108), 'hdpi': (72, 162), 'xhdpi': (96, 216), 'xxhdpi': (144, 324), 'xxxhdpi': (192, 432)}.items():
        save(graphite(ad).convert('RGB'), f'{RES}/mipmap-{d}/ic_launcher_background.png')
        save(fit(badge, ad, .56), f'{RES}/mipmap-{d}/ic_launcher_foreground.png')
        save(fit(badge, leg, .96), f'{RES}/mipmap-{d}/ic_launcher.png')
        save(circle(fit(badge, leg, .72, graphite(leg))), f'{RES}/mipmap-{d}/ic_launcher_round.png')
    save(fit(badge, 192, .96), 'packages/mobile/src/assets/qr-logo.png')

if __name__ == '__main__':
    main()
