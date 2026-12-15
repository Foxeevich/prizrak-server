// Бесплатный VPN: клиент читает у Банка {paidUntil, paid, free, access} и спрашивает
// список стран с userId (Банк отдаёт неоплатившему только страны с выходом «бесплатно»).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PrizrakClient, TrafficMeter } from '../src/client.js';

const U = 'fox:prizrak.im';
function fakeClient(routes) {
  const urls = [];
  const c = Object.create(PrizrakClient.prototype);
  c.traffic = new TrafficMeter(); c._fxCache = {}; c.hwid = null;
  c.userId = U; c.bankBase = 'https://bank.test/';
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const path = String(url).replace('https://bank.test', '');
    const hit = Object.keys(routes).find((k) => path.startsWith(k));
    if (!hit) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => routes[hit] };
  };
  return { c, urls };
}

test('vpnAccess: бесплатный режим → free=true, access=true, paid=false', async () => {
  const { c, urls } = fakeClient({ '/api/vpn/sub': { userId: U, paidUntil: 0, paid: false, free: true, access: true } });
  const a = await c.vpnAccess();
  assert.deepEqual({ ...a, trial: undefined }, { paidUntil: 0, paid: false, free: true, access: true, trial: undefined, speed: null });
  assert.equal(a.trial.canClaim, false);
  assert.ok(urls[0].includes('/api/vpn/sub?userId=' + encodeURIComponent(U)));
});

test('vpnAccess: старый Банк без полей → paid по paidUntil, free=false', async () => {
  const future = Math.floor(Date.now() / 1000) + 86400;
  const { c } = fakeClient({ '/api/vpn/sub': { userId: U, paidUntil: future } });
  const a = await c.vpnAccess();
  assert.equal(a.paid, true); assert.equal(a.free, false); assert.equal(a.access, true); assert.equal(a.paidUntil, future);
  const { c: c2 } = fakeClient({ '/api/vpn/sub': { userId: U, paidUntil: 0 } });
  const b = await c2.vpnAccess();
  assert.equal(b.access, false); assert.equal(b.free, false);
});

test('vpnAccess: Банк недоступен → нет доступа, без исключения', async () => {
  const { c } = fakeClient({});
  globalThis.fetch = async () => { throw new Error('offline'); };
  const a = await c.vpnAccess();
  assert.deepEqual({ ...a, trial: undefined }, { paidUntil: 0, paid: false, free: false, access: false, trial: undefined, speed: null });
  assert.equal(a.trial.canClaim, false);
});

test('vpnCountries: передаёт userId, отдаёт флаг free у стран', async () => {
  const { c, urls } = fakeClient({ '/api/vpn/countries': { countries: [{ code: 'GB', free: true }, { code: 'FR', free: false }], freeMode: true, freeOnly: true } });
  const l = await c.vpnCountries();
  assert.equal(l.length, 2); assert.equal(l[0].free, true); assert.equal(l[1].free, false);
  assert.ok(urls[0].endsWith('/api/vpn/countries?userId=' + encodeURIComponent(U)));
});

test('hwid: setHwid принимает только валидный отпечаток; hw= уходит в sub/countries, hwid — в connect', async () => {
  const { c, urls } = fakeClient({ '/api/vpn/sub': { paidUntil: 0, paid: false, free: false, access: false, trial: { on: true, active: false, until: 0, used: false, canClaim: true, months: 2, freeOnly: true } }, '/api/vpn/countries': { countries: [] } });
  assert.equal(c.setHwid({ ids: [{ kind: 'imei', hash: 'a'.repeat(64) }] }), false);
  assert.equal(c.hwid, null);
  const a0 = await c.vpnAccess();
  assert.equal(a0.trial.canClaim, false, 'без отпечатка canClaim=false даже если Банк говорит true');
  assert.ok(!urls[0].includes('hw='));
  const h = { v: 1, platform: 'android', vm: false, ids: [{ kind: 'widevine', hash: 'a'.repeat(64) }, { kind: 'androidId', hash: 'b'.repeat(64) }] };
  assert.equal(c.setHwid(h), true);
  const a = await c.vpnAccess();
  assert.equal(a.trial.canClaim, true); assert.equal(a.trial.months, 2); assert.equal(a.trial.freeOnly, true);
  assert.ok(urls[1].endsWith('&hw=' + 'a'.repeat(64) + ',' + 'b'.repeat(64)));
  await c.vpnCountries();
  assert.ok(urls[2].includes('/api/vpn/countries?userId=') && urls[2].includes('&hw=' + 'a'.repeat(64)));
  // connect и trial — подписанные POST с hwid в теле
  const bodies = [];
  c._bankSign = () => 'sig'; c._ensureBankRegistered = async () => {};
  globalThis.fetch = async (url, opts) => { bodies.push({ url: String(url), body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({ ok: true, until: 123 }) }; };
  await c.vpnConnect('gb');
  assert.equal(bodies[0].body.country, 'GB'); assert.deepEqual(bodies[0].body.hwid, h);
  const r = await c.vpnTrialClaim();
  assert.equal(r.until, 123); assert.ok(bodies[1].url.endsWith('/api/vpn/trial')); assert.deepEqual(bodies[1].body.hwid, h);
});

test('hwid: vpnTrialClaim без отпечатка — понятная ошибка, старый Банк без trial → NO_TRIAL', async () => {
  const { c } = fakeClient({ '/api/vpn/sub': { paidUntil: 0 } });
  await assert.rejects(() => c.vpnTrialClaim(), /определить устройство/);
  const a = await c.vpnAccess();
  assert.equal(a.trial.canClaim, false); assert.equal(a.trial.on, false);
});

test('speed: лимит по тарифу из Банка (Мбит/с), 0/0 или нет поля → null', async () => {
  const { c } = fakeClient({ '/api/vpn/sub': { paidUntil: 0, speed: { down: 5, up: 2.5 } } });
  const a = await c.vpnAccess(); assert.deepEqual(a.speed, { down: 5, up: 2.5 });
  const { c: c2 } = fakeClient({ '/api/vpn/sub': { paidUntil: 0, speed: { down: 0, up: 0 } } });
  assert.equal((await c2.vpnAccess()).speed, null);
});
