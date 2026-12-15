#!/usr/bin/env node
// make-sha256sums.mjs — подписанные контрольные суммы для страниц загрузки (аудит 2026-09-19, В13/В3).
// В каждой папке загрузок пишет SHA256SUMS («<sha256>  <файл>», как у sha256sum) и SHA256SUMS.sig —
// Ed25519-подпись этого файла ключом мейнтейнера (тем же, что подписывает манифесты обновлений;
// открытый ключ зашит в приложения: 1b50aa53…). Так скачавший APK/EXE/DMG с сайта может проверить,
// что файл тот самый, даже при первой установке.
//
//   node scripts/make-sha256sums.mjs web/download prizrak-bank/download
//
// Проверка (Linux/macOS): sha256sum -c SHA256SUMS  (macOS: shasum -a 256 -c SHA256SUMS)
// Суммы кэшируются по размеру+дате файла (.sha256cache.json), чтобы не перечитывать гигабайты каждый раз.
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, createReadStream } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { loadMaintainerKey } from './maintainer-key.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const keyHex = loadMaintainerKey(root);
if (!keyHex) { console.error('Нет приватного ключа: ~/.prizrak-keys/update-maintainer.key, PRIZRAK_UPDATE_KEY или PRIZRAK_UPDATE_KEY_FILE.'); process.exit(1); }
const priv = hexToBytes(keyHex);
const PUB = bytesToHex(ed25519.getPublicKey(priv));
const WANT = /\.(apk|aab|exe|dmg|appimage|zip|tgz|tar\.gz|deb)$/i;

const sha = (p) => new Promise((res, rej) => { const h = createHash('sha256'); createReadStream(p).on('data', (c) => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej); });

for (const dir of process.argv.slice(2)) {
  if (!existsSync(dir)) { console.log(`· нет папки ${dir} — пропуск`); continue; }
  const cachePath = join(dir, '.sha256cache.json');
  let cache = {}; try { cache = JSON.parse(readFileSync(cachePath, 'utf8')); } catch {}
  const lines = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name); let st; try { st = statSync(p); } catch { continue; }
    if (!st.isFile() || !WANT.test(name)) continue;
    const key = `${st.size}:${Math.floor(st.mtimeMs)}`;
    let h = cache[name] && cache[name].k === key ? cache[name].h : null;
    if (!h) { h = await sha(p); cache[name] = { k: key, h }; }
    lines.push(`${h}  ${name}`);
  }
  for (const n of Object.keys(cache)) if (!lines.some((l) => l.endsWith('  ' + n))) delete cache[n];
  const text = lines.join('\n') + '\n';
  writeFileSync(join(dir, 'SHA256SUMS'), text);
  writeFileSync(join(dir, 'SHA256SUMS.sig'), bytesToHex(ed25519.sign(new TextEncoder().encode(text), priv)) + '\n');
  writeFileSync(cachePath, JSON.stringify(cache));
  console.log(`✅ ${dir}: SHA256SUMS (${lines.length} файлов) + подпись (ключ ${PUB.slice(0, 16)}…)`);
}
