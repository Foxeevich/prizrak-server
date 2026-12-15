// Отпечаток устройства для бесплатного VPN: хеш, мусорные значения, сборка, форма.
// ВАЖНО: вектор из первого теста продублирован в Kotlin (PrizrakHwid.kt) — если меняется
// формула хеша, меняются оба.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hwidHash, isJunkId, normId, buildHwid, validHwid, hwidHashes, looksVirtual, HWID_ROUNDS, HWID_KINDS } from '../src/hwid.js';

const sha256 = (b) => new Uint8Array(createHash('sha256').update(b).digest());

test('хеш: фиксированный вектор (тот же в Kotlin)', () => {
  assert.equal(HWID_ROUNDS, 10000);
  // sha256^10000("prizrak-hwid-v1|androidId|9774d56d682e549c")
  assert.equal(hwidHash('androidId', '9774d56d682e549c', sha256), '392f9c38c01c5d57c462d6ff5cb65506129ae4e8c695a57ebad33ba4c69f9ad9');
  // Нормализация: регистр, пробелы и кавычки не меняют хеш; вид — меняет.
  assert.equal(hwidHash('androidId', ' "9774D56D682E549C" ', sha256), hwidHash('androidId', '9774d56d682e549c', sha256));
  assert.notEqual(hwidHash('widevine', '9774d56d682e549c', sha256), hwidHash('androidId', '9774d56d682e549c', sha256));
  assert.match(hwidHash('serial', 'C02XY1234ABC', sha256), /^[0-9a-f]{64}$/);
});

test('хеш: печать вектора для Kotlin', () => {
  // Выводим значение, чтобы его можно было вклеить в PrizrakHwid.kt как self-test.
  const v = hwidHash('androidId', '9774d56d682e549c', sha256);
  console.log('    VECTOR androidId/9774d56d682e549c =', v);
  assert.equal(v.length, 64);
});

test('мусорные значения производителей и виртуалок отбрасываются', () => {
  for (const j of ['', '0', 'None', 'To Be Filled By O.E.M.', 'Default string', '03000200-0400-0500-0006-000700080009',
    '00000000-0000-0000-0000-000000000000', 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', '00:00:00:00:00:00', 'xxxxxxxx', '0000000000', 'abc', '9774d56d682e549c'])
    assert.equal(isJunkId(j), true, 'junk: ' + JSON.stringify(j));
  for (const g of ['a1f3c9e2b7d4e5f6', 'C02XY1234ABC', '4c4c4544-0050-3810-8051-b8c04f4e5a31', 'S4EVNX0N123456', 'a8:6d:aa:12:34:56', 'e3d2f1a0b9c8d7e6f5a4b3c2d1e0f9a8'])
    assert.equal(isJunkId(g), false, 'good: ' + g);
  assert.equal(normId('  "ABC def" '), 'abc def');
});

test('buildHwid: мусор и незнакомые виды выкидываются, один хеш на вид, порядок по HWID_KINDS', () => {
  const h = buildHwid({ platform: 'windows', vm: false, raw: [
    { kind: 'diskSerial', value: 'S4EVNX0N123456' },
    { kind: 'machineGuid', value: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' },
    { kind: 'machineGuid', value: 'another-guid-should-be-ignored-1' },
    { kind: 'smbiosUuid', value: '03000200-0400-0500-0006-000700080009' },   // мусор
    { kind: 'serial', value: 'To be filled by O.E.M.' },                        // мусор
    { kind: 'bogusKind', value: 'whatever-long-value' },                        // незнакомый вид
  ] }, sha256);
  assert.equal(h.v, 1); assert.equal(h.platform, 'windows'); assert.equal(h.vm, false);
  assert.deepEqual(h.ids.map((x) => x.kind), ['machineGuid', 'diskSerial']);
  assert.equal(h.ids[0].hash, hwidHash('machineGuid', 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', sha256));
  assert.equal(validHwid(h), true);
  assert.equal(hwidHashes(h).length, 2);
});

test('buildHwid: всё мусор → пустой список, validHwid=false', () => {
  const h = buildHwid({ platform: 'linux', raw: [{ kind: 'machineId', value: '' }, { kind: 'mac', value: '00:00:00:00:00:00' }] }, sha256);
  assert.equal(h.ids.length, 0); assert.equal(validHwid(h), false); assert.deepEqual(hwidHashes(h), []);
});

test('validHwid: форма (виды из whitelist, 64 hex, ≤6)', () => {
  const ok = { v: 1, platform: 'android', vm: false, ids: [{ kind: 'widevine', hash: 'a'.repeat(64) }] };
  assert.equal(validHwid(ok), true);
  assert.equal(validHwid({ ids: [{ kind: 'widevine', hash: 'A'.repeat(64) }] }), false);   // верхний регистр — нет
  assert.equal(validHwid({ ids: [{ kind: 'imei', hash: 'a'.repeat(64) }] }), false);
  assert.equal(validHwid({ ids: Array.from({ length: 7 }, (_, i) => ({ kind: HWID_KINDS[i], hash: 'b'.repeat(64) })) }), false);
  assert.equal(validHwid(null), false); assert.equal(validHwid({ ids: [] }), false);
});

test('looksVirtual: эвристика по производителю/модели', () => {
  assert.equal(looksVirtual('VMware, Inc.', 'VMware Virtual Platform'), true);
  assert.equal(looksVirtual('innotek GmbH', 'VirtualBox'), true);
  assert.equal(looksVirtual('QEMU', 'Standard PC (Q35 + ICH9, 2009)'), true);
  assert.equal(looksVirtual('google', 'sdk_gphone64_x86_64', 'ranchu'), true);
  assert.equal(looksVirtual('Apple Inc.', 'MacBookPro18,3'), false);
  assert.equal(looksVirtual('samsung', 'SM-S911B', 'qcom'), false);
  assert.equal(looksVirtual('LENOVO', 'ThinkPad X1 Carbon Gen 9'), false);
});
