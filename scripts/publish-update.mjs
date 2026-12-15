#!/usr/bin/env node
// publish-update.mjs — собрать и ПОДПИСАТЬ манифест релиза для автообновления.
//
// Что делает: берёт собранные пакеты (по платформам), считает их SHA-256 и размер,
// формирует манифест { version, notes, date, files:{win,mac,linux:{name,size,sha256,url}} },
// подписывает его приватным ключом мейнтейнера (Ed25519) и кладёт готовый
// dist/manifest.json. Этот manifest.json нужно опубликовать туда, откуда его читает
// клиент (сейчас — <PRIZRAK_WEB>/api/update/manifest.json; следующим шагом — в скрытый
// канал обновлений). Сами пакеты выкладываются по указанным url.
//
// Приватный ключ берётся из файла update-maintainer.key (в корне) или из переменной
// окружения PRIZRAK_UPDATE_KEY. Ключ держите ОФФЛАЙН и не коммитьте.
//
// Пример:
//   node scripts/publish-update.mjs 1.14.0 \
//     --notes "Автообновление" \
//     --win releases/win/"Prizrak Setup 1.14.0.exe" \
//     --mac releases/mac/"Prizrak-1.14.0-mac.zip" \
//     --linux releases/linux/"Prizrak-1.14.0.AppImage" \
//     --base-url https://prizrak.paymoney.online/download
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { basename, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signManifest, sha256Hex } from '../packages/desktop/updater.js';
import { loadMaintainerKey } from './maintainer-key.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const version = argv.find((a) => /^\d+\.\d+\.\d+/.test(a));
if (!version) { console.error('Укажите версию, напр.: node scripts/publish-update.mjs 1.14.0 --win ... --mac ... --linux ... --android Prizrak-X.Y.Z-arm64.apk'); process.exit(1); }
const opt = (name) => { const i = argv.indexOf('--' + name); return i >= 0 ? argv[i + 1] : null; };

const keyHex = loadMaintainerKey(root);
if (!keyHex) { console.error('Нет приватного ключа: ~/.prizrak-keys/update-maintainer.key, PRIZRAK_UPDATE_KEY (64 hex) или PRIZRAK_UPDATE_KEY_FILE.'); process.exit(1); }

const baseUrl = (opt('base-url') || '').replace(/\/$/, '');
const notes = opt('notes') || '';
const files = {};
for (const plat of ['win', 'mac', 'linux', 'linux-arm64', 'android', 'server', 'console']) { // server — zip headless-сервера (autoupdate.js на серверах); console — tar.gz консольного Prizrak-Drive; linux-arm64 — AppImage для Linux ARM64 (ключ манифеста linuxArm64)
  const p = opt(plat); if (!p) continue;
  if (!existsSync(p)) { console.error(`Файл для ${plat} не найден: ${p}`); process.exit(1); }
  const bytes = readFileSync(p), name = basename(p);
  const key = plat === 'server' ? 'server2' : plat === 'linux-arm64' ? 'linuxArm64' : plat; // server → server2 (autoupdate ≥2.1.30); linux-arm64 → linuxArm64 (apps ≥2.1.219, pickFile по arch)
  files[key] = { name, size: bytes.length, sha256: sha256Hex(bytes), url: baseUrl ? `${baseUrl}/${encodeURIComponent(name)}` : name };
  console.log(`• ${key}: ${name}  ${(bytes.length / 1048576).toFixed(1)} МБ  sha256=${files[key].sha256.slice(0, 16)}…`);
}
if (!Object.keys(files).length) { console.error('Не указан ни один пакет (--win/--mac/--linux/--android/--server/--console).'); process.exit(1); }

// --product <имя> — чтобы приложение не приняло чужой манифест (drive / drive-console / …); клиенты проверяют, если поле есть.
const manifest = { version, notes, date: new Date().toISOString().slice(0, 10), ...(opt('product') ? { product: opt('product') } : {}), files };
const signed = signManifest(manifest, keyHex);

const outDir = join(root, 'dist'); mkdirSync(outDir, { recursive: true });
// --out manifest-android.json — отдельный манифест (напр. для Android, версии 0.x)
const outPath = join(outDir, opt('out') || 'manifest.json');
writeFileSync(outPath, JSON.stringify(signed, null, 2));
try { chmodSync(outPath, 0o644); } catch {} // читаемо для группы и остальных (для веб-сервера)
console.log(`\n✅ Подписанный манифест: ${outPath}`);
console.log('   Опубликуйте его как <PRIZRAK_WEB>/api/update/manifest.json и выложите пакеты по их url.');
