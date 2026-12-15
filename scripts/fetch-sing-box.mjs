// fetch-sing-box.mjs — 🛡 скачать sing-box (движок «Настоящего VPN») для сборки Prizrak VPN и десктопного Призрака.
//   node scripts/fetch-sing-box.mjs <папка> [win32-x64 darwin-arm64 darwin-x64 linux-x64 linux-arm64]
// Кладёт <папка>/<платформа>/sing-box[.exe] + LICENSE. Версия и SHA-256 архивов зашиты здесь: подменённый архив не пройдёт.
// sing-box — GPLv3, поставляется отдельной программой рядом с приложением (наш код им не «заражается»); лицензия — рядом.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, copyFileSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const V = '1.11.15';
const SRC = {
  'win32-x64': { file: `sing-box-${V}-windows-amd64.zip`, sha256: '9acbda81d7a9a93d8d0616990cf8b804523adfcd0215d11a2dd9370746d2be28', exe: 'sing-box.exe' },
  'darwin-arm64': { file: `sing-box-${V}-darwin-arm64.tar.gz`, sha256: '079a6b2acac2dd418c70757c46e290f2fad12f7b60c878af6038aebb560ee988', exe: 'sing-box' },
  'darwin-x64': { file: `sing-box-${V}-darwin-amd64.tar.gz`, sha256: '1b40a467b20af2a3defb915f0c3e4cf9f3fd45af383543187400f14034407b35', exe: 'sing-box' },
  'linux-x64': { file: `sing-box-${V}-linux-amd64.tar.gz`, sha256: '950af37eb2d7e55dddae34a18411cd617303fd99d2dc75bc76b6dd9fcd97d9c5', exe: 'sing-box' },
  'linux-arm64': { file: `sing-box-${V}-linux-arm64.tar.gz`, sha256: '20a6a9cd259a95411599f811a5066513a98db63705a51121252ad27daf96c029', exe: 'sing-box' },
};
const MIRRORS = [
  (f) => `https://github.com/SagerNet/sing-box/releases/download/v${V}/${f}`,
  (f) => `https://download.prizrak.im/vendor/sing-box/${f}`,   // запасное зеркало (если GitHub недоступен)
];

// «host» = только текущая платформа (для npm start); --soft = не валить запуск, если сети нет (VPN-режим просто будет недоступен).
const args = process.argv.slice(3).filter((a) => a !== '--soft');
const SOFT = process.argv.includes('--soft');
const out = resolve(process.argv[2] || 'bin');
const want = (args.length ? args : Object.keys(SRC)).map((a) => a === 'host' ? process.platform + '-' + process.arch : a);
function findFile(dir, name) { for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) { const r = findFile(p, name); if (r) return r; } else if (e.name === name) return p; } return null; }

let fail = 0;
for (const key of want) {
  const s = SRC[key]; if (!s) { console.error('❌ неизвестная платформа ' + key); fail++; continue; }
  const dst = join(out, key); const mark = join(dst, '.version');
  if (existsSync(join(dst, s.exe)) && existsSync(mark) && readFileSync(mark, 'utf8').trim() === V) { console.log('✓ ' + key + ': sing-box ' + V + ' уже есть'); continue; }
  let buf = null, lastErr = '';
  for (const m of MIRRORS) {
    try { const r = await fetch(m(s.file), { redirect: 'follow', signal: AbortSignal.timeout(180000) }); if (!r.ok) { lastErr = 'HTTP ' + r.status; continue; } buf = Buffer.from(await r.arrayBuffer()); break; }
    catch (e) { lastErr = e.message; }
  }
  if (!buf) { console.error('❌ ' + key + ': не скачался (' + lastErr + ')'); fail++; continue; }
  const h = createHash('sha256').update(buf).digest('hex');
  if (h !== s.sha256) { console.error('❌ ' + key + ': SHA-256 не совпал (' + h + ') — архив подменён или повреждён'); fail++; continue; }
  const tmp = join(tmpdir(), 'sb-' + key + '-' + Date.now()); mkdirSync(tmp, { recursive: true });
  const arc = join(tmp, s.file); writeFileSync(arc, buf);
  execFileSync('tar', [s.file.endsWith('.zip') ? '-xf' : '-xzf', arc, '-C', tmp]);   // bsdtar (Windows 10+, macOS) понимает и zip
  const exe = findFile(tmp, s.exe); const lic = findFile(tmp, 'LICENSE');
  if (!exe) { console.error('❌ ' + key + ': в архиве нет ' + s.exe); fail++; continue; }
  mkdirSync(dst, { recursive: true });
  copyFileSync(exe, join(dst, s.exe)); try { chmodSync(join(dst, s.exe), 0o755); } catch {}
  if (lic) copyFileSync(lic, join(dst, 'LICENSE'));
  writeFileSync(mark, V + '\n');
  rmSync(tmp, { recursive: true, force: true });
  console.log('✓ ' + key + ': sing-box ' + V + ' (' + Math.round(buf.length / 1048576) + ' МБ архив, SHA-256 сверен)');
}
if (fail) { if (SOFT) console.error('⚠ sing-box не скачан — «Настоящий VPN» в этом запуске будет недоступен'); else process.exit(1); }
