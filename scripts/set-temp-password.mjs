#!/usr/bin/env node
// set-temp-password.mjs — временный пароль для пользователя ЭТОГО сервера, который ЗАБЫЛ пароль,
// НЕ делал сид-фразу и файл восстановления, НО ещё залогинен хотя бы на одном устройстве.
//
// Зачем так: Призрак E2E — копия ключей (keyBackup) запечатана паролем, на сервере только шифр,
// у root ключа нет. Поэтому восстановить ключи рут НЕ может. НО если пользователь ещё в аккаунте
// на каком-то устройстве, расшифрованная личность уже лежит у него локально. Тогда:
//   1) рут ставит ЗДЕСЬ временный известный пароль (ключи при этом НЕ трогаются — это только хэш для входа);
//   2) пользователь на своём залогиненном устройстве открывает Настройки → «Сменить пароль»,
//      вводит временный как «Текущий пароль» и задаёт свой новый — клиент перезапечатывает копию
//      ключей из ПАМЯТИ под новый пароль. Ключи и история целы, аккаунт снова на усиленной защите (v2).
// Если залогиненного устройства НЕТ — этот скрипт не поможет: ключи не достать (так и задумано в E2E).
//
// setPassword(..., authV:1) с обычным хэшем — ровно то, что сервер делает при восстановлении по фразе
// (recover-seed). Сессии НЕ сбрасываются: пользователь остаётся в аккаунте.
//
// Использование (на сервере, где лежит база; можно с ЗАПУЩЕННЫМ сервером — WAL + busy_timeout):
//   PRIZRAK_CONFIG=/opt/prizrak/prizrak.config.json node scripts/set-temp-password.mjs vasya:prizrak.im
//   node scripts/set-temp-password.mjs vasya:prizrak.im --store ./data/store.json --password 'Vremenno-123'
// Перед запуском — на всякий случай скопируйте базу (data/store.sqlite*).

import { loadConfig } from '../packages/server/src/config.js';
import { Store } from '../packages/server/src/store.js';
import { hashPasswordAsync } from '../packages/server/src/accounts.js';
import { randomBytes } from 'node:crypto';

const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : null; };
const userId = args.find((a) => !a.startsWith('--') && a.includes(':'));
const die = (m) => { console.error('❌ ' + m); process.exit(1); };

if (!userId) {
  die('Укажите пользователя. Пример:\n' +
      "   PRIZRAK_CONFIG=/opt/prizrak/prizrak.config.json node scripts/set-temp-password.mjs vasya:prizrak.im\n" +
      '   (опции: --store ./data/store.json  --password <своё>)');
}

// Временный пароль: читаемый, ≥8 символов (требование hashPassword).
const temp = arg('password') || ('Temp-' + randomBytes(4).toString('hex'));
if (temp.length < 8) die('--password должен быть не короче 8 символов');

let storePath = arg('store');
if (!storePath) { try { storePath = loadConfig().storePath; } catch {} }
if (!storePath) {
  die('Не найден путь к базе. Задайте PRIZRAK_CONFIG (путь к prizrak.config.json) или передайте --store ./data/store.json');
}

const store = new Store(storePath);
const acc = store.getAccount(userId);
if (!acc) die('Аккаунт не найден на этом сервере: ' + userId + ' (это должен быть пользователь ЭТОГО сервера)');

const wasV2 = acc.authV === 2;
store.setPassword(userId, { ...(await hashPasswordAsync(temp)), authV: 1 });

console.log('✅ Временный пароль установлен для ' + userId);
console.log('   Временный пароль:  ' + temp);
console.log('   (аккаунт был на ' + (wasV2 ? 'усиленной защите v2' : 'схеме v1') + '; ключи и копия ключей НЕ тронуты, сессии НЕ сброшены)');
console.log('');
console.log('Дальше — НА УСТРОЙСТВЕ ПОЛЬЗОВАТЕЛЯ, где он ещё залогинен:');
console.log('   Настройки → «Сменить пароль»:');
console.log('     Текущий пароль = ' + temp);
console.log('     Новый пароль   = <что он хочет, ≥8 символов>');
console.log('   После этого аккаунт снова на усиленной защите (v2), ключи и вся история целы,');
console.log('   и новый пароль работает на всех входах.');
console.log('');
console.log('⚠ Пусть сразу сделает сид-фразу ИЛИ файл восстановления (Настройки → Резервная копия),');
console.log('  чтобы в следующий раз не зависеть от рута.');
