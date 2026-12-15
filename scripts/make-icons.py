#!/usr/bin/env python3
# make-icons.py — ВСЕ иконки Призрака из одного исходника.
#
# Исходник — brand/prizrak-icon-source.* (картинка значка на белом фоне, как её прислал Fox
# 19.09.2026) или уже вырезанный PNG с прозрачностью. Отсюда же, и только отсюда, собираются
# иконки мобилки, десктопа, сайта и Google Play. Поменять значок = положить новый исходник и
# запустить скрипт из корня репозитория:
#
#     python3 scripts/make-icons.py
#
# Что делает:
#   1) вырезает сам значок (скруглённый квадрат-«сквиркл») из белого фона. Форму не угадываем
#      заливкой — у значка светлая кромка и мягкая тень, заливка съела бы край или оставила
#      белую бахрому. Край находим по пикселям, форму подгоняем суперэллипсом и режем
#      сглаженной маской (4× суперсэмплинг) чуть внутрь кромки;
#   2) кладёт результат в brand/prizrak-icon.png — это и есть мастер;
#   3) раскладывает производные по всем местам, где у нас бывают иконки.
#
# Раньше были make-icon.py и make-android-icons.py — они рисовали ПРЕЖНИЙ значок и при
# случайном запуске вернули бы его. Их место заняла эта одна программа.
import math, os, struct, sys, io
from PIL import Image, ImageDraw
import numpy as np

ROOT = os.getcwd()
BRAND = os.path.join(ROOT, 'brand')

def find_source():
    for n in ('prizrak-icon-source.png', 'prizrak-icon-source.jpg', 'prizrak-icon-source.jpeg'):
        p = os.path.join(BRAND, n)
        if os.path.exists(p): return p
    sys.exit('нет исходника: положите brand/prizrak-icon-source.(png|jpg)')

# ── 1. Вырезка значка из фона ────────────────────────────────────────────────
def cut_badge(path):
    src = Image.open(path)
    if src.mode == 'RGBA' and src.getextrema()[3][0] < 250:      # уже с прозрачностью
        return src.crop(src.getbbox())
    rgb = src.convert('RGB'); W, H = rgb.size
    a = np.array(rgb).astype(int)
    body = a[:, :, 0] < 150                                        # тело значка темнее фона и ореола
    mid = range(int(H * .3), int(H * .7))
    rows = [np.where(body[y])[0] for y in mid]
    cols = [np.where(body[:, x])[0] for x in range(int(W * .3), int(W * .7))]
    x0 = np.median([r.min() for r in rows if len(r)]); x1 = np.median([r.max() for r in rows if len(r)])
    y0 = np.median([c.min() for c in cols if len(c)]); y1 = np.median([c.max() for c in cols if len(c)])

    def err(r, n):
        e = []
        for (cx, cy, sx, sy) in [(x0 + r, y0 + r, -1, -1), (x1 - r, y0 + r, 1, -1), (x0 + r, y1 - r, -1, 1), (x1 - r, y1 - r, 1, 1)]:
            for t in np.linspace(.05, .95, 40):
                dy = t * r; y = int(round(cy + sy * dy))
                if not (0 <= y < H): continue
                row = np.where(body[y])[0]
                if not len(row): continue
                obs = row.min() if sx < 0 else row.max()
                e.append(obs - (cx + sx * r * (1 - (dy / r) ** n) ** (1 / n)))
        e = np.array(e); return float(np.sqrt((e ** 2).mean())) if len(e) else 1e9
    side = min(x1 - x0, y1 - y0)
    best = min((err(r, n), r, n) for r in range(int(side * .12), int(side * .5), 4) for n in np.arange(2.0, 7.01, .25))
    _, r, n = min((err(rr, nn), rr, nn) for rr in range(best[1] - 4, best[1] + 5) for nn in np.arange(best[2] - .25, best[2] + .26, .05))
    print(f'  значок: {int(x1 - x0 + 1)}×{int(y1 - y0 + 1)} px, угол — суперэллипс r={r} n={n:.2f}')

    INSET, SS = 0.9, 4                        # чуть внутрь кромки — без белой бахромы от ореола
    L, R, T, B = x0 - .5 + INSET, x1 + .5 - INSET, y0 - .5 + INSET, y1 + .5 - INSET
    rr = r - INSET
    ys, xs = np.mgrid[0:H * SS, 0:W * SS]
    px, py = (xs + .5) / SS, (ys + .5) / SS
    inside = (px >= L) & (px <= R) & (py >= T) & (py <= B)
    cxL, cxR, cyT, cyB = L + rr, R - rr, T + rr, B - rr
    dx = np.where(px < cxL, cxL - px, np.where(px > cxR, px - cxR, 0))
    dy = np.where(py < cyT, cyT - py, np.where(py > cyB, py - cyB, 0))
    inside &= ~((dx > 0) & (dy > 0)) | (((dx / rr) ** n + (dy / rr) ** n) <= 1)
    alpha = Image.fromarray((inside.reshape(H, SS, W, SS).mean(axis=(1, 3)) * 255).round().astype('uint8'))
    out = rgb.convert('RGBA'); out.putalpha(alpha)
    return out.crop((int(math.floor(L)), int(math.floor(T)), int(math.ceil(R)), int(math.ceil(B))))

# ── 2. Строительные блоки ────────────────────────────────────────────────────
NAVY_IN, NAVY_OUT = (24, 56, 98), (8, 17, 34)   # тон подложки под цвет самого значка

def navy(size, cy=.38, rad=.80):
    im = Image.new('RGB', (size, size)); p = im.load()
    for y in range(size):
        for x in range(size):
            d = min(1.0, math.hypot(x - size / 2, y - cy * size) / (rad * size)); t = d * d * (3 - 2 * d)
            p[x, y] = tuple(round(NAVY_IN[i] + (NAVY_OUT[i] - NAVY_IN[i]) * t) for i in range(3))
    return im.convert('RGBA')

def fit(badge, size, frac=1.0, canvas=None):
    """Значок шириной frac от холста size×size, по центру, на прозрачном (или данном) фоне."""
    c = canvas.copy() if canvas is not None else Image.new('RGBA', (size, size), (0, 0, 0, 0))
    s = max(1, round(size * frac)); b = badge.resize((s, s), Image.LANCZOS)
    c.alpha_composite(b, ((size - s) // 2, (size - s) // 2)); return c

def circle(im):
    m = Image.new('L', im.size, 0); ImageDraw.Draw(m).ellipse([0, 0, im.size[0] - 1, im.size[1] - 1], fill=255)
    o = im.copy(); o.putalpha(Image.fromarray(np.minimum(np.array(o.getchannel('A')), np.array(m)))); return o

def save(im, rel, fmt=None):
    p = os.path.join(ROOT, rel)
    if not os.path.isdir(os.path.dirname(p)):
        print(f'  · пропуск (нет папки): {rel}'); return
    im.save(p, fmt) if fmt else im.save(p); print(f'  ✓ {rel}  {im.size[0]}×{im.size[1]}')

def write_icns(master1024, rel):
    p = os.path.join(ROOT, rel)
    if not os.path.isdir(os.path.dirname(p)): return
    chunks = b''
    for typ, px in [('icp4', 16), ('icp5', 32), ('icp6', 64), ('ic07', 128), ('ic08', 256), ('ic09', 512),
                    ('ic10', 1024), ('ic11', 32), ('ic12', 64), ('ic13', 256), ('ic14', 512)]:
        buf = io.BytesIO(); master1024.resize((px, px), Image.LANCZOS).save(buf, 'PNG'); data = buf.getvalue()
        chunks += typ.encode() + struct.pack('>I', len(data) + 8) + data
    open(p, 'wb').write(b'icns' + struct.pack('>I', len(chunks) + 8) + chunks); print(f'  ✓ {rel}  (11 размеров)')

# ── 3. Раскладка ─────────────────────────────────────────────────────────────
def main():
    src = find_source(); print('исходник:', os.path.relpath(src, ROOT))
    badge = cut_badge(src)
    save(badge, 'brand/prizrak-icon.png')

    print('Android:')
    RES = 'packages/mobile/android/app/src/main/res'
    for d, (leg, ad) in {'mdpi': (48, 108), 'hdpi': (72, 162), 'xhdpi': (96, 216), 'xxhdpi': (144, 324), 'xxxhdpi': (192, 432)}.items():
        # адаптивная (8+): лаунчер режет центр 72 из 108 кругом или сквирклом. Значок целиком
        # на 50% холста — его углы попадают внутрь даже круглой маски, ничего не обрезается.
        save(navy(ad).convert('RGB'), f'{RES}/mipmap-{d}/ic_launcher_background.png')
        save(fit(badge, ad, .50), f'{RES}/mipmap-{d}/ic_launcher_foreground.png')
        save(fit(badge, leg, .96), f'{RES}/mipmap-{d}/ic_launcher.png')                 # старые лаунчеры: как есть
        save(circle(fit(badge, leg, .70, navy(leg))), f'{RES}/mipmap-{d}/ic_launcher_round.png')

    print('Десктоп:')
    D = 'packages/desktop'
    mac = fit(badge, 1024, 824 / 1024)            # сетка значков macOS: 824 из 1024, остальное — поле
    save(mac, f'{D}/build/icon.png')
    write_icns(mac, f'{D}/build/icon.icns')
    save(fit(badge, 256, .96), f'{D}/build/icon-256.png')
    p = os.path.join(ROOT, D, 'build', 'icon.ico')
    if os.path.isdir(os.path.dirname(p)):
        fit(badge, 256, .96).save(p, sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]); print(f'  ✓ {D}/build/icon.ico  (16–256)')
    save(fit(badge, 256, .96), f'{D}/renderer/appicon.png')   # уведомления и бейдж непрочитанных на доке
    save(fit(badge, 32, 1.0), f'{D}/renderer/tray.png')
    save(fit(badge, 32, 1.0), f'{D}/renderer/tray-32.png')
    save(fit(badge, 16, 1.0), f'{D}/renderer/tray-16.png')

    print('Сайт:')
    for base in ('web', 'web/how/img'):
        save(fit(badge, 32, 1.0), f'{base}/icon-32.png')
        save(fit(badge, 192, .96), f'{base}/icon-192.png')
        # apple-touch-icon: iOS сам скругляет углы и прозрачное заливает чёрным — даём квадрат
        save(fit(badge, 180, .86, navy(180)).convert('RGB'), f'{base}/icon-180.png')
    save(fit(badge, 512, .96), 'web/icon-512.png')

    print('Google Play:')
    # 512×512 без прозрачности: скругление Play накладывает сам
    for rel in ('Android/play-assets/icon-512.png', 'Android/play-assets/en/icon-512.png'):
        save(fit(badge, 512, .84, navy(512)).convert('RGB'), rel)

if __name__ == '__main__':
    main()
