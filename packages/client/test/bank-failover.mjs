// 26.09.2026: адреса Банка по порядку (РФ — прокси bank.ru.prizrak.im первым), переход на второй, если первый не ответил.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PrizrakClient } from '../src/client.js';
import { bankBases, BANK_BASES } from '../src/update-hosts.js';

function mk(bases, behave) {
  const c = new PrizrakClient({ name: 'fox', userId: 'fox:prizrak.im', baseUrl: 'http://127.0.0.1:1' });
  c.setBankBases(bases);
  const calls = [];
  c._fx = () => async (url, opts) => { calls.push(url); return behave(url, opts); };
  return { c, calls };
}
const ok = (body) => ({ status: 200, ok: true, json: async () => body });

test('РФ: сначала прокси; ответил — туда и ходим', async () => {
  const { c, calls } = mk(bankBases({ country: 'RU' }), () => ok({ balance: 7 }));
  assert.equal(await c.bankBalance(), 7);
  assert.ok(calls[0].startsWith(BANK_BASES.ru + '/api/ghosts/balance'));
  assert.equal(c.bankBase, BANK_BASES.ru);
});
test('прокси не отвечает (сеть) — идём напрямую и запоминаем', async () => {
  const { c, calls } = mk(bankBases({ country: 'RU' }), (url) => { if (url.startsWith(BANK_BASES.ru)) throw new Error('ECONNREFUSED'); return ok({ balance: 3 }); });
  assert.equal(await c.bankBalance(), 3);
  assert.equal(c.bankBase, BANK_BASES.direct);
  await c.bankBalance();
  assert.equal(calls.filter((u) => u.startsWith(BANK_BASES.ru)).length, 1, 'дальше сразу на рабочий адрес');
});
test('прокси отдал 502 — тоже переходим; 4xx банка — это ответ, не переходим', async () => {
  const a = mk(bankBases({ country: 'RU' }), (url) => (url.startsWith(BANK_BASES.ru) ? { status: 502, ok: false, json: async () => ({}) } : ok({ balance: 5 })));
  assert.equal(await a.c.bankBalance(), 5);
  const b = mk(bankBases({ country: 'RU' }), () => ({ status: 404, ok: false, json: async () => ({ error: 'нет' }) }));
  await b.c.bankBalance();
  assert.equal(b.calls.length, 1);
});
test('не РФ: сначала напрямую; setBankBases отбрасывает мусор', () => {
  const { c } = mk(bankBases({ timeZone: 'Europe/Paris' }), () => ok({}));
  assert.equal(c.bankBase, BANK_BASES.direct);
  c.setBankBases(['ftp://x', 'https://a.example/', 'https://a.example']);
  assert.deepEqual(c.bankBases, ['https://a.example']);
});
