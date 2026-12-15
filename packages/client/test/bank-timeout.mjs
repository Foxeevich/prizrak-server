// 2.1.146: в React Native нет AbortSignal.timeout — обход адресов Банка должен работать и без него.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PrizrakClient } from '../src/client.js';
import { timeoutSignal } from '../src/update-hosts.js';

function mk(fetchImpl) {
  const c = Object.create(PrizrakClient.prototype);
  c.userId = 'fox:prizrak.im'; c.bankBase = 'https://bank.ru.prizrak.im'; c.bankBases = ['https://bank.ru.prizrak.im', 'https://prizrak.paymoney.online'];
  c._fx = () => fetchImpl; c._bankTryMs = 60;
  return c;
}
const resp = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });
// fetch, который уважает signal: висит, пока не отменят
const hanging = (url, opts) => new Promise((_, rej) => { const s = opts && opts.signal; if (!s) return; if (s.aborted) return rej(new Error('aborted')); s.addEventListener('abort', () => rej(new Error('aborted'))); });

test('timeoutSignal: без AbortSignal.timeout (как в RN) всё равно отменяет по таймеру', async () => {
  const orig = AbortSignal.timeout; AbortSignal.timeout = undefined;
  try {
    const s = timeoutSignal(30); assert.ok(s && typeof s.aborted === 'boolean'); assert.equal(s.aborted, false);
    await new Promise((r) => setTimeout(r, 60)); assert.equal(s.aborted, true);
  } finally { AbortSignal.timeout = orig; }
});

test('_bankFetch без AbortSignal.timeout: первый адрес отвечает — берём его (раньше он даже не пробовался)', async () => {
  const orig = AbortSignal.timeout; AbortSignal.timeout = undefined;
  try {
    const hit = [];
    const c = mk(async (url, opts) => { hit.push(url); return resp({ countries: [{ code: 'DE' }] }); });
    const list = await c.vpnCountries();
    assert.equal(list.length, 1); assert.equal(hit.length, 1); assert.match(hit[0], /bank\.ru\.prizrak\.im/);
  } finally { AbortSignal.timeout = orig; }
});

test('_bankFetch без AbortSignal.timeout: первый молчит → по таймауту идём ко второму', async () => {
  const orig = AbortSignal.timeout; AbortSignal.timeout = undefined;
  try {
    const hit = [];
    const c = mk(async (url, opts) => { hit.push(url); if (/ru\.prizrak/.test(url)) return hanging(url, opts); return resp({ countries: [] }); });
    const t0 = Date.now(); await c.vpnCountries();
    assert.equal(hit.length, 2); assert.match(hit[1], /paymoney/); assert.ok(Date.now() - t0 < 2000);
    assert.equal(c.bankBase, 'https://prizrak.paymoney.online');
  } finally { AbortSignal.timeout = orig; }
});
