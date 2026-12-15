#!/usr/bin/env python3
"""Старый значок 👻 (эмодзи-призрак на тёмно-фиолетовой плитке) — для настольного мессенджера.

Решение Fox 21.09.2026: сайт и настольные приложения — старый 👻, Android остаётся с призраком-детективом
(`scripts/make-icons.py`; его НЕ запускать целиком — он перепишет и десктоп, и сайт детективом).

Исходник — web/og-ghost.png (512×512, углы чёрные): срезаем углы маской скруглённого квадрата (r≈95 на 512,
4× суперсэмплинг), поднимаем до 1024 и раскладываем как make-icons.py: build/icon.png (по сетке macOS —
плитка 824 из 1024), icon.icns (11 размеров), icon.ico (16–256), icon-256.png, renderer/appicon.png, трей 16/32.
Сайтовые icon-*.png сделаны из того же исходника напрямую (без апскейла) и здесь не трогаются.
Запуск из корня репозитория: python3 scripts/make-icons-ghost.py
"""
import io, os, struct
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'web', 'og-ghost.png')

def rounded_master(size=1024):
    im = Image.open(SRC).convert('RGBA')
    s0 = im.size[0]
    r = round(95 * size / 512)
    im = im.resize((size, size), Image.LANCZOS) if s0 != size else im
    big = Image.new('L', (size * 4, size * 4), 0)
    ImageDraw.Draw(big).rounded_rectangle([0, 0, size * 4 - 1, size * 4 - 1], radius=r * 4, fill=255)
    mask = big.resize((size, size), Image.LANCZOS)
    im.putalpha(mask)
    return im

def fit(badge, size, frac=1.0):
    c = Image.new('RGBA', (size, size), (0, 0, 0, 0))
    s = max(1, round(size * frac)); b = badge.resize((s, s), Image.LANCZOS)
    c.alpha_composite(b, ((size - s) // 2, (size - s) // 2)); return c

def save(im, rel):
    p = os.path.join(ROOT, rel)
    if not os.path.isdir(os.path.dirname(p)): print(f'  · пропуск (нет папки): {rel}'); return
    im.save(p); print(f'  ✓ {rel}  {im.size[0]}×{im.size[1]}')

def write_icns(master1024, rel):
    p = os.path.join(ROOT, rel)
    chunks = b''
    for typ, px in [('icp4', 16), ('icp5', 32), ('icp6', 64), ('ic07', 128), ('ic08', 256), ('ic09', 512),
                    ('ic10', 1024), ('ic11', 32), ('ic12', 64), ('ic13', 256), ('ic14', 512)]:
        buf = io.BytesIO(); master1024.resize((px, px), Image.LANCZOS).save(buf, 'PNG'); data = buf.getvalue()
        chunks += typ.encode() + struct.pack('>I', len(data) + 8) + data
    open(p, 'wb').write(b'icns' + struct.pack('>I', len(chunks) + 8) + chunks); print(f'  ✓ {rel}  (11 размеров)')

def main():
    badge = rounded_master(1024)
    D = 'packages/desktop'
    print('Десктоп (старый 👻):')
    mac = fit(badge, 1024, 824 / 1024)
    save(mac, f'{D}/build/icon.png')
    write_icns(mac, f'{D}/build/icon.icns')
    save(fit(badge, 256, .96), f'{D}/build/icon-256.png')
    fit(badge, 256, .96).save(os.path.join(ROOT, D, 'build', 'icon.ico'), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]); print(f'  ✓ {D}/build/icon.ico  (16–256)')
    save(fit(badge, 256, .96), f'{D}/renderer/appicon.png')
    save(fit(badge, 32, 1.0), f'{D}/renderer/tray.png')
    save(fit(badge, 32, 1.0), f'{D}/renderer/tray-32.png')
    save(fit(badge, 16, 1.0), f'{D}/renderer/tray-16.png')

if __name__ == '__main__':
    main()
