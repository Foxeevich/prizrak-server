// Правила переклички в Банке Призраков: раз в сутки до первого успеха, потом — редкое подтверждение.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bankCheckDue, bankCheckMark, BANK_CHECK_RETRY_MS, BANK_CHECK_CONFIRM_MS } from '../src/client.js';

const U = 'fox:prizrak.im', T0 = 1_800_000_000_000, H = 3600 * 1000;

test('нет записи / чужой userId → пора', () => {
  assert.equal(bankCheckDue(null, U, T0), true);
  assert.equal(bankCheckDue({ userId: 'other:x', registeredAt: T0 }, U, T0), true);
  assert.equal(bankCheckDue('garbage', U, T0), true);
});

test('неудача → повтор не раньше чем через сутки', () => {
  const r = bankCheckMark(null, U, false, T0);
  assert.equal(r.registeredAt, 0); assert.equal(r.fails, 1);
  assert.equal(bankCheckDue(r, U, T0 + H), false);
  assert.equal(bankCheckDue(r, U, T0 + BANK_CHECK_RETRY_MS - 1), false);
  assert.equal(bankCheckDue(r, U, T0 + BANK_CHECK_RETRY_MS), true);
  const r2 = bankCheckMark(r, U, false, T0 + BANK_CHECK_RETRY_MS);
  assert.equal(r2.fails, 2);
});

test('успех → флаг, в Банк не ходим; подтверждение раз в 30 дней', () => {
  const r = bankCheckMark(null, U, true, T0);
  assert.equal(r.registeredAt, T0); assert.equal(r.firstAt, T0); assert.equal(r.fails, 0);
  assert.equal(bankCheckDue(r, U, T0 + BANK_CHECK_RETRY_MS * 5), false);
  assert.equal(bankCheckDue(r, U, T0 + BANK_CHECK_CONFIRM_MS - 1), false);
  assert.equal(bankCheckDue(r, U, T0 + BANK_CHECK_CONFIRM_MS), true);
});

test('firstAt сохраняется при перерегистрации, а при смене аккаунта — сбрасывается', () => {
  const r = bankCheckMark(null, U, true, T0);
  const r2 = bankCheckMark(r, U, true, T0 + BANK_CHECK_CONFIRM_MS);
  assert.equal(r2.firstAt, T0); assert.equal(r2.registeredAt, T0 + BANK_CHECK_CONFIRM_MS);
  const r3 = bankCheckMark(r2, 'new:prizrak.im', true, T0 + 1);
  assert.equal(r3.firstAt, T0 + 1); assert.equal(r3.userId, 'new:prizrak.im');
});

test('подтверждение не удалось (Банк лежал) → снова суточные попытки, флаг снят', () => {
  const r = bankCheckMark(null, U, true, T0);
  const r2 = bankCheckMark(r, U, false, T0 + BANK_CHECK_CONFIRM_MS);
  assert.equal(r2.registeredAt, 0);
  assert.equal(bankCheckDue(r2, U, T0 + BANK_CHECK_CONFIRM_MS + H), false);
  assert.equal(bankCheckDue(r2, U, T0 + BANK_CHECK_CONFIRM_MS + BANK_CHECK_RETRY_MS), true);
});

// Интеграция: bankCheckIn ходит в Банк только когда пора, подписывает тело, 401 = «уже есть».
import { PrizrakClient, TrafficMeter } from '../src/client.js';
function fakeClient(status) {
  const calls = [];
  const c = Object.create(PrizrakClient.prototype);
  c.traffic = new TrafficMeter(); c._fxCache = {}; // счётчик трафика — часть конструктора настоящего клиента
  c.userId = U; c.name = 'Fox'; c.bankBase = 'https://bank.test/';
  c.ghostPubHex = () => 'ab'.repeat(32);
  c._bankSign = (body) => { calls.push(JSON.parse(body)); return 'sig'; };
  globalThis.fetch = async (url, opts) => { calls.push({ url, sig: opts.headers['x-sig'] }); return { ok: status === 200, status }; };
  return { c, calls };
}
test('bankCheckIn: нет записи → идём в Банк с подписью, успех → флаг', async () => {
  const { c, calls } = fakeClient(200);
  const r = await c.bankCheckIn(null, T0);
  assert.equal(r.ran, true); assert.equal(r.ok, true); assert.equal(r.rec.registeredAt, T0);
  assert.equal(calls[1].url, 'https://bank.test/api/directory/register'); assert.equal(calls[1].sig, 'sig');
  assert.equal(calls[0].userId, U); assert.equal(calls[0].listed, true);
  assert.equal(c._bankReg, true);
});
test('bankCheckIn: 401 (запись есть под другим ключом) — тоже зарегистрирован', async () => {
  const { c } = fakeClient(401);
  const r = await c.bankCheckIn(null, T0);
  assert.equal(r.ok, true); assert.equal(r.rec.registeredAt, T0);
});
test('bankCheckIn: зарегистрирован и не пора → в Банк не ходим, _bankReg выставлен', async () => {
  const { c, calls } = fakeClient(200);
  const r = await c.bankCheckIn({ userId: U, registeredAt: T0, lastTry: T0, fails: 0 }, T0 + H);
  assert.equal(r.ran, false); assert.equal(r.ok, true); assert.equal(calls.length, 0); assert.equal(c._bankReg, true);
});
test('bankCheckIn: Банк лежит (fetch бросает) → неудача, повтор через сутки', async () => {
  const { c } = fakeClient(200);
  globalThis.fetch = async () => { throw new Error('offline'); };
  const r = await c.bankCheckIn(null, T0);
  assert.equal(r.ran, true); assert.equal(r.ok, false); assert.equal(r.rec.fails, 1);
  assert.equal(bankCheckDue(r.rec, U, T0 + H), false);
});
