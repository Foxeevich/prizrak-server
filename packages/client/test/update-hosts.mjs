// Зеркала обновлений: кого считаем «из РФ», порядок обхода, адреса манифеста, перенос ссылок.
import test from 'node:test';
import assert from 'node:assert/strict';
import { UPDATE_BASES, BANK_BASES, bankBases, looksRussian, updateBases, manifestUrls, baseOfFeed, rehost, shortHost } from '../src/update-hosts.js';

const { main, ru, world } = UPDATE_BASES;
const legacy = 'https://prizrak.paymoney.online/download'; // старый канал — только для проверки rehost с чужого адреса

test('страна от системы решает: RU — наш, любая другая — нет (даже с русским языком и Москвой)', () => {
  assert.equal(looksRussian({ country: 'RU' }), true);
  assert.equal(looksRussian({ country: 'ru' }), true);
  assert.equal(looksRussian({ country: 'DE', timeZone: 'Europe/Moscow', locale: 'ru-RU' }), false);
  assert.equal(looksRussian({ country: 'KZ' }), false);
});

test('нет страны (нет SIM) → решает часовой пояс', () => {
  assert.equal(looksRussian({ timeZone: 'Europe/Moscow' }), true);
  assert.equal(looksRussian({ timeZone: 'Asia/Krasnoyarsk' }), true);
  assert.equal(looksRussian({ timeZone: 'Asia/Vladivostok', locale: 'en-US' }), true, 'зона важнее языка');
  assert.equal(looksRussian({ timeZone: 'Europe/Berlin', locale: 'ru-RU' }), false, 'эмигрант с русским языком — не РФ');
  assert.equal(looksRussian({ timeZone: 'Asia/Almaty' }), false);
});

test('нет ни страны, ни зоны → русский язык считаем за «скорее РФ» (ошибка стоит одной лишней попытки)', () => {
  assert.equal(looksRussian({ locale: 'ru-RU' }), true);
  assert.equal(looksRussian({ locale: 'ru_RU' }), true);
  assert.equal(looksRussian({ locale: ['ru', 'en'] }), true);
  assert.equal(looksRussian({ locale: 'en-GB' }), false);
  assert.equal(looksRussian({}), false);
  assert.equal(looksRussian(), false);
  assert.equal(looksRussian({ country: '', timeZone: '', locale: '' }), false);
});

test('порядок зеркал: первым — основной download.prizrak.im; дальше РФ — российское, остальные — мировое; Банка нет', () => {
  assert.equal(main, 'https://download.prizrak.im/update');
  assert.deepEqual(updateBases({ country: 'RU' }), [main, ru, world]);
  assert.deepEqual(updateBases({ country: 'FR' }), [world, main, ru]);
  assert.deepEqual(updateBases({}), [world, main, ru]);
  assert.deepEqual(bankBases({ country: 'RU' }), [BANK_BASES.ru, BANK_BASES.direct]);
  assert.deepEqual(bankBases({ timeZone: 'Europe/Moscow' }), [BANK_BASES.ru, BANK_BASES.direct]);
  assert.deepEqual(bankBases({ country: 'DE', timeZone: 'Europe/Moscow' }), [BANK_BASES.direct, BANK_BASES.ru]);
  assert.deepEqual(bankBases({}), [BANK_BASES.direct, BANK_BASES.ru]);
  assert.ok(!Object.values(UPDATE_BASES).some((b) => /paymoney/.test(b)), 'Банк из зеркал убран');
});

test('адреса манифеста: на каждом зеркале api/<файл> и <файл>, потом свои старые', () => {
  const feeds = manifestUrls('manifest-android.json', { country: 'RU' }, ['https://old.example/x.json']);
  assert.deepEqual(feeds, [
    `${main}/api/manifest-android.json`, `${main}/manifest-android.json`,
    `${ru}/api/manifest-android.json`, `${ru}/manifest-android.json`,
    `${world}/api/manifest-android.json`, `${world}/manifest-android.json`,
    'https://old.example/x.json',
  ]);
  assert.equal(manifestUrls('manifest.json', { country: 'FR' })[1], `${world}/manifest.json`);
  assert.equal(manifestUrls('manifest.json', { country: 'FR' })[2], `${main}/api/manifest.json`);
  const dup = manifestUrls('manifest.json', {}, [`${world}/api/manifest.json`]);
  assert.equal(dup.filter((u) => u === `${world}/api/manifest.json`).length, 1, 'повтор не добавляем');
});

test('baseOfFeed: по адресу манифеста понимаем зеркало (оба варианта пути)', () => {
  assert.equal(baseOfFeed(`${ru}/api/manifest-android.json`), ru);
  assert.equal(baseOfFeed(`${ru}/manifest-android.json`), ru);
  assert.equal(baseOfFeed(`${legacy}/manifest-models.json?t=123`), legacy);
  assert.equal(baseOfFeed('https://prizrak.paymoney.online/api/update/manifest.json'), 'https://prizrak.paymoney.online/api/update');
});

test('rehost: файл качаем с того зеркала, что отдало манифест; модели остаются в models/', () => {
  const apk = `${legacy}/Prizrak-2.1.131-universal.apk`;
  assert.equal(rehost(apk, ru), `${ru}/Prizrak-2.1.131-universal.apk`);
  assert.equal(rehost(apk, world), `${world}/Prizrak-2.1.131-universal.apk`);
  assert.equal(rehost(apk, legacy), apk, 'своё зеркало — ссылка как есть');
  assert.equal(rehost(`${legacy}/models/ggml-base-q5_1.bin`, ru), `${ru}/models/ggml-base-q5_1.bin`);
  assert.equal(rehost(`${ru}/Prizrak-Setup-2.1.99.exe`, ru + '/'), `${ru}/Prizrak-Setup-2.1.99.exe`);
  assert.equal(rehost('', ru), '');
  assert.equal(rehost(apk, ''), apk, 'без базы — ничего не трогаем');
});

test('shortHost: для сообщений об ошибке', () => {
  assert.equal(shortHost(`${ru}/api/manifest.json`), 'ru.prizrak.im');
  assert.equal(shortHost(world), 'prizrak.im');
});

test('0a (2.1.156): домашний сервер ru.prizrak.im / *.ru — Россия, после страны, но до пояса и языка', () => {
  assert.equal(looksRussian({ homeDomain: 'ru.prizrak.im', timeZone: 'Europe/Berlin', locale: 'de-DE' }), true, 'россиянин под VPN с чужим поясом');
  assert.equal(looksRussian({ homeDomain: 'fox:ru.prizrak.im' }), true, 'можно передать и userId целиком');
  assert.equal(looksRussian({ homeDomain: 'chat.example.ru' }), true);
  assert.equal(looksRussian({ homeDomain: 'xn--80a.xn--p1ai' }), true, '.рф в punycode');
  assert.equal(looksRussian({ homeDomain: 'ru.prizrak.im', country: 'DE' }), false, 'страна от SIM/сети важнее');
  assert.equal(looksRussian({ homeDomain: 'prizrak.im', timeZone: 'Europe/Moscow' }), true, 'не-ru домен ничего не решает — дальше пояс');
  assert.equal(looksRussian({ homeDomain: 'prizrak.im', timeZone: 'Europe/Berlin' }), false);
  assert.equal(looksRussian({ homeDomain: 'rust.dev' }), false, 'не путаем с «ru» в начале');
  assert.equal(updateBases({ homeDomain: 'ru.prizrak.im', timeZone: 'America/New_York' })[0], UPDATE_BASES.main);
  assert.equal(bankBases({ homeDomain: 'ru.prizrak.im' })[0], BANK_BASES.ru);
});
