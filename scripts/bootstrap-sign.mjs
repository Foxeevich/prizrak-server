#!/usr/bin/env node
// bootstrap-sign.mjs — волна 3 (26.09.2026): подписать конфиг точек входа (зеркала обновлений, Банк, зеркала Drive).
//
// Клиенты (десктоп ≥ 2.1.138, Android ≥ 2.1.175) раз в несколько часов ищут этот документ в DoH TXT
// `_prizrak-cfg.prizrak.im` (dns.google / cloudflare-dns.com) и в `<зеркало>/api/bootstrap.json`, проверяют подпись
// ключом мейнтейнера (тем же, что у манифестов релизов) и срок, и подменяют зашитые адреса. Так домены можно
// менять БЕЗ нового релиза — важно, если что-то заблокируют.
//
// Ключ: ~/.prizrak-keys/update-maintainer.key (см. scripts/maintainer-key.mjs).
// Пример (все параметры необязательны — без них документ повторяет зашитые адреса, но «оживляет» механизм):
//   node scripts/bootstrap-sign.mjs --ttl-days 60 \
//     --update-main https://download.prizrak.im/update --update-ru https://ru.prizrak.im/update --update-world https://prizrak.im/update \
//     --bank-direct https://prizrak.paymoney.online --bank-ru https://bank.ru.prizrak.im \
//     --mirror https://prizrak.im --mirror https://prizrak.paymoney.online \
//     --out releases/bootstrap.json
// На выходе: JSON (положить как api/bootstrap.json на КАЖДОЕ зеркало — deploy.sh) и строки TXT для DNS.
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils';
import { signDoc } from '../packages/client/src/update-trust.js';
import { encodeTxt, verifyBootstrap, BOOTSTRAP_DNS_NAME } from '../packages/client/src/bootstrap.js';
import { UPDATE_BASES, BANK_BASES } from '../packages/client/src/update-hosts.js';
import { loadMaintainerKey } from './maintainer-key.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };
const many = (name) => args.map((a, i) => (a === name ? args[i + 1] : null)).filter(Boolean);
if (args.includes('--help') || args.includes('-h')) { console.log('см. шапку файла'); process.exit(0); }

const keyHex = loadMaintainerKey(root);
if (!keyHex) { console.error('Нет приватного ключа: ~/.prizrak-keys/update-maintainer.key, PRIZRAK_UPDATE_KEY или PRIZRAK_UPDATE_KEY_FILE.'); process.exit(1); }
const pub = bytesToHex(ed25519.getPublicKey(hexToBytes(keyHex)));

const now = Math.floor(Date.now() / 1000);
const ttlDays = Number(opt('--ttl-days', '60')) || 60;
const doc = {
  kind: 'bootstrap', v: 1, at: now, exp: now + ttlDays * 86400,
  update: { main: opt('--update-main', UPDATE_BASES.main), ru: opt('--update-ru', UPDATE_BASES.ru), world: opt('--update-world', UPDATE_BASES.world) },
  bank: { direct: opt('--bank-direct', BANK_BASES.direct), ru: opt('--bank-ru', BANK_BASES.ru) },
};
const mirrors = many('--mirror'); if (mirrors.length) doc.mirrors = mirrors;
const note = opt('--note', ''); if (note) doc.note = note;
for (const u of [...Object.values(doc.update), ...Object.values(doc.bank), ...(doc.mirrors || [])]) if (!/^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(u)) { console.error('Адрес должен быть https://…: ' + u); process.exit(1); }

const signed = signDoc(doc, keyHex);
const v = verifyBootstrap(signed, [pub], { now: now + 1 }); if (!v.ok) { console.error('Самопроверка не прошла: ' + v.why); process.exit(1); }
const out = opt('--out', join(root, 'releases', 'bootstrap.json'));
mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(signed, null, 2) + '\n');
const { parts } = encodeTxt(signed);
console.log(`✅ ${out} (ключ ${pub.slice(0, 12)}…, действует ${ttlDays} дн., до ${new Date(signed.exp * 1000).toISOString().slice(0, 10)})`);
console.log(`\nDNS TXT для ${BOOTSTRAP_DNS_NAME} (${parts.length} строк(и) по ≤ 255 символов — в одной записи, по порядку):`);
for (const p of parts) console.log('  "' + p + '"');
console.log('\nHTTPS: положить файл как api/bootstrap.json на download.prizrak.im, ru.prizrak.im и prizrak.im (deploy.sh).');
