#!/usr/bin/env node
// make-keys-manifest.mjs — волна 3 (26.09.2026): манифест ключей автообновления `keys.json`.
//
// Корневой ключ (зашитый в клиенты — сегодня это ключ мейнтейнера) подписывает список РЕЛИЗНЫХ ключей:
// каждый со сроком и признаком отзыва. Клиент (десктоп ≥ 2.1.138, Android ≥ 2.1.175) берёт keys.json рядом с
// манифестом релиза (api/keys.json), проверяет корневым ключом и принимает манифесты релизов, подписанные любым
// действующим ключом. Отзыв ключа = новый keys.json (минуты), а не новый релиз всех клиентов. Без keys.json
// клиенты работают по-старому — зашитыми ключами.
//
// Пример: node scripts/make-keys-manifest.mjs --key <64 hex pub> --exp-days 365 --key <pub2> --revoke <pub3> --out releases/keys.json
// Каждому `--key` можно дать свой срок: `--key <pub>:<дней>`. Корневой ключ в список добавлять не нужно (он зашит).
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { signDoc, verifyKeysManifest } from '../packages/client/src/update-trust.js';
import { loadMaintainerKey } from './maintainer-key.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const many = (name) => args.map((a, i) => (a === name ? args[i + 1] : null)).filter(Boolean);
if (args.includes('--help') || args.includes('-h') || (!many('--key').length && !many('--revoke').length && !args.includes('--gen'))) {
  console.log('node scripts/make-keys-manifest.mjs [--gen] --key <pub>[:<дней>] … --revoke <pub> … [--exp-days 365] [--out releases/keys.json]\n  --gen — сгенерировать новый релизный ключ (приватный печатается ОДИН раз — сохраните в ~/.prizrak-keys/) и добавить его в список.');
  process.exit(0);
}
const keyHex = loadMaintainerKey(root);
if (!keyHex) { console.error('Нет корневого (мейнтейнерского) ключа: ~/.prizrak-keys/update-maintainer.key'); process.exit(1); }
const rootPub = bytesToHex(ed25519.getPublicKey(hexToBytes(keyHex)));
const now = Math.floor(Date.now() / 1000);
const defDays = Number(opt('--exp-days', '365')) || 365;
const out = opt('--out', join(root, 'releases', 'keys.json'));

// Старый список — сохраняем записи, которых нет в аргументах (чтобы не потерять ранее выданные ключи).
const keys = new Map();
try { if (existsSync(out)) for (const k of JSON.parse(readFileSync(out, 'utf8')).keys || []) if (k && k.pub) keys.set(String(k.pub).toLowerCase(), k); } catch {}
for (const spec of many('--key')) {
  const [pub, days] = spec.split(':'); if (!/^[0-9a-f]{64}$/i.test(pub)) { console.error('Не публичный ключ (64 hex): ' + pub); process.exit(1); }
  keys.set(pub.toLowerCase(), { pub: pub.toLowerCase(), exp: now + (Number(days) || defDays) * 86400 });
}
if (args.includes('--gen')) {
  const priv = ed25519.utils.randomPrivateKey(); const pub = bytesToHex(ed25519.getPublicKey(priv));
  keys.set(pub, { pub, exp: now + defDays * 86400, note: 'выдан ' + new Date().toISOString().slice(0, 10) });
  console.log(`🔑 Новый релизный ключ. ПРИВАТНЫЙ (сохраните: echo <hex> > ~/.prizrak-keys/release-${pub.slice(0, 8)}.key; chmod 600):\n   ${bytesToHex(priv)}\n   публичный: ${pub}`);
}
for (const pub of many('--revoke')) { const p = pub.toLowerCase(); keys.set(p, { ...(keys.get(p) || { pub: p }), revoked: true }); }

const doc = { kind: 'keys', v: 1, at: now, root: rootPub, keys: [...keys.values()] };
const signed = signDoc(doc, keyHex);
const info = verifyKeysManifest(signed, [rootPub], now + 1); if (!info.ok) { console.error('Самопроверка не прошла'); process.exit(1); }
mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(signed, null, 2) + '\n');
console.log(`✅ ${out}: действующих ${info.active.length}, отозванных ${info.revoked.length}. Положить как api/keys.json рядом с manifest.json на все зеркала (deploy.sh).`);
