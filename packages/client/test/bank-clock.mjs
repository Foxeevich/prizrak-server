// 2.1.145: подпись операций Банка — по часам Банка, а не устройства («Подпись просрочена» у людей со сбитыми часами).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PrizrakClient } from '../src/client.js';

// Клиент без сети: берём прототипные методы на голом объекте с нужными полями.
function mk(fetchImpl) {
  const c = Object.create(PrizrakClient.prototype);
  c.userId = 'fox:prizrak.im'; c.bankBase = 'https://bank.test'; c.bankBases = ['https://bank.test'];
  c._fx = () => fetchImpl;
  c._ghostKey = () => ({ priv: new Uint8Array(32).fill(7) });
  c._bankSign = () => 'sig';
  return c;
}
const resp = (status, body, dateMs) => ({ ok: status < 300, status, headers: { get: (h) => (h.toLowerCase() === 'date' && dateMs ? new Date(dateMs).toUTCString() : null) }, json: async () => body });

test('часы устройства отстают на час → первая подпись «просрочена», вторая — по часам Банка, проходит', async () => {
  const bankNow = Date.now() + 3600 * 1000; // Банк «впереди» на час
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const b = JSON.parse(opts.body); calls.push(b);
    if (Math.abs(bankNow / 1000 - b.ts) > 300) return resp(401, { error: 'Подпись просрочена' }, bankNow);
    return resp(200, { ok: true, paidUntil: 1 }, bankNow);
  };
  const c = mk(fetchImpl);
  const d = await c._bankSigned('/api/vpn/subscribe', { months: 1 });
  assert.equal(d.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(Math.abs(calls[1].ts - bankNow / 1000) < 5, 'повтор подписан по часам Банка');
  assert.notEqual(calls[0].nonce, calls[1].nonce, 'nonce новый');
  // дальше расхождение уже известно — с первого раза
  const d2 = await c._bankSigned('/api/vpn/subscribe', { months: 1 });
  assert.equal(d2.ok, true); assert.equal(calls.length, 3);
});

test('расхождение узнаётся и из обычного (неподписанного) ответа Банка', async () => {
  const bankNow = Date.now() - 2 * 3600 * 1000; // Банк «позади» на два часа
  const calls = [];
  const fetchImpl = async (url, opts) => {
    if (!opts || !opts.body) return resp(200, { balance: 5 }, bankNow);
    const b = JSON.parse(opts.body); calls.push(b);
    if (Math.abs(bankNow / 1000 - b.ts) > 300) return resp(401, { error: 'Подпись просрочена' }, bankNow);
    return resp(200, { ok: true }, bankNow);
  };
  const c = mk(fetchImpl);
  assert.equal(await c.bankBalance(), 5);
  await c._bankSigned('/api/x', {});
  assert.equal(calls.length, 1, 'подписано сразу по часам Банка');
});

test('без заголовка Date повторов нет, ошибка понятная', async () => {
  const fetchImpl = async () => resp(401, { error: 'Подпись просрочена' }, 0);
  const c = mk(fetchImpl);
  await assert.rejects(() => c._bankSigned('/api/x', {}), /часы устройства/);
});
