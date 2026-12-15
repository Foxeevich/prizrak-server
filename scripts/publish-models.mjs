#!/usr/bin/env node
// publish-models.mjs — скачать модели распознавания речи, посчитать их SHA-256,
// подписать каталог тем же ключом мейнтейнера, что и обновления, и выложить.
//
// Зачем каталог подписывается: клиент качает модель ТОЛЬКО из подписанного каталога и
// сверяет файл по SHA-256 — подменить модель по пути «сайт → пользователь» нельзя.
//
// Запуск (на машине владельца, ключ рядом):
//   node scripts/publish-models.mjs                 # набор по умолчанию
//   node scripts/publish-models.mjs tiny-q5_1 base-q5_1 small-q5_1
//   node scripts/publish-models.mjs --all           # включая крупные (осторожно с трафиком)
//   node scripts/publish-models.mjs --local         # ничего не качать, переподписать то, что уже лежит
//
// Файлы кладутся в web/download/models/ и prizrak-bank/download/models/,
// подписанный каталог — manifest-models.json рядом с остальными манифестами.
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, copyFileSync, createWriteStream } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { signManifest, sha256Hex } from '../packages/desktop/updater.js';
import { loadMaintainerKey } from './maintainer-key.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const HF = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';
const BASE_URL = process.env.MODELS_BASE_URL || 'https://prizrak.paymoney.online/download/models';

// Каталог. Размеры уточняются по факту скачивания — здесь только описания для интерфейса.
const CATALOG = [
  { id: 'tiny-q5_1',            name: 'Крошечная (tiny)',            note: 'самая быстрая, черновое качество',        big: false },
  { id: 'base-q5_1',            name: 'Базовая (base)',              note: 'разумный минимум, хороша для телефона',   big: false },
  { id: 'small-q5_1',           name: 'Средняя (small)',             note: 'хорошее качество, уверенно по-русски',    big: false },
  { id: 'medium-q5_0',          name: 'Крупная (medium)',            note: 'точнее, считает заметно дольше',          big: true  },
  { id: 'large-v3-turbo-q5_0',  name: 'Большая (large-v3-turbo)',    note: 'лучшее качество при разумной скорости',   big: true  },
  { id: 'large-v3-q5_0',        name: 'Максимальная (large-v3)',     note: 'предел точности, только мощный компьютер', big: true  },
];

const argv = process.argv.slice(2);
const all = argv.includes('--all');
// --local: ничего не качать, просто переподписать каталог по тому, что УЖЕ лежит в
// web/download/models. Так update.sh публикует модели, не трогая интернет.
const local = argv.includes('--local');
const want = argv.filter((a) => !a.startsWith('--'));

const outDir = join(root, 'web', 'download', 'models');
mkdirSync(outDir, { recursive: true });

const models = local
  ? CATALOG.filter((m) => existsSync(join(outDir, `ggml-${m.id}.bin`)))
  : CATALOG.filter((m) => (want.length ? want.includes(m.id) : (all || !m.big)));
if (!models.length) {
  console.error(local
    ? 'В web/download/models нет ни одной модели — качать: node scripts/publish-models.mjs --all'
    : 'Нечего публиковать. Укажите id из каталога или --all.');
  process.exit(1);
}

const files = [];
for (const m of models) {
  const name = `ggml-${m.id}.bin`;
  const dest = join(outDir, name);
  if (!existsSync(dest)) {
    if (local) { console.log(`• ${name} не скачан — пропускаю`); continue; }
    const url = `${HF}/${name}`;
    process.stdout.write(`→ качаю ${name} … `);
    const r = await fetch(url);
    if (!r.ok) { console.log(`✗ ${r.status}`); continue; }
    await pipeline(Readable.fromWeb(r.body), createWriteStream(dest + '.part'));
    copyFileSync(dest + '.part', dest);
    console.log('ок');
  } else {
    console.log(`• ${name} уже скачан`);
  }
  const buf = readFileSync(dest);
  files.push({ id: m.id, name: m.name, note: m.note, size: buf.length, sha256: sha256Hex(buf), url: `${BASE_URL}/${name}` });
}

const manifest = signManifest(
  { version: 'models-' + new Date().toISOString().slice(0, 10), date: new Date().toISOString().slice(0, 10), models: files },
  loadMaintainerKey(root) || (() => { console.error('Нет приватного ключа мейнтейнера (~/.prizrak-keys/update-maintainer.key или PRIZRAK_UPDATE_KEY).'); process.exit(1); })(),
);

const distDir = join(root, 'dist'); mkdirSync(distDir, { recursive: true });
writeFileSync(join(distDir, 'manifest-models.json'), JSON.stringify(manifest, null, 2));

for (const d of ['web/download', 'prizrak-bank/download']) {
  const dd = join(root, d); mkdirSync(join(dd, 'models'), { recursive: true });
  writeFileSync(join(dd, 'manifest-models.json'), JSON.stringify(manifest, null, 2));
  for (const f of files) {
    const src = join(outDir, `ggml-${f.id}.bin`), dst = join(dd, 'models', `ggml-${f.id}.bin`);
    if (!existsSync(dst) || statSync(dst).size !== f.size) copyFileSync(src, dst);
  }
}

console.log('');
console.log(`✅ Каталог подписан: ${files.length} модел(и). Выложено в web/download и prizrak-bank/download.`);
for (const f of files) console.log(`   ${f.id.padEnd(24)} ${(f.size / 1048576).toFixed(0).padStart(5)} МБ`);
