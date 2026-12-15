// Волна 3: манифест ключей, защита от отката, bootstrap-конфиг.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex } from '@noble/hashes/utils';
import { signDoc, verifyDoc, verifyKeysManifest, effectiveKeys, rollbackOk, bumpHigh, cmpVersion, keysNewer } from '../src/update-trust.js';
import { encodeTxt, parseDohTxt, verifyBootstrap, fetchBootstrap, bootstrapSources, applyBootstrap, clockSkew } from '../src/bootstrap.js';

const kp = () => { const priv = ed25519.utils.randomPrivateKey(); return { priv: bytesToHex(priv), pub: bytesToHex(ed25519.getPublicKey(priv)) }; };
const root = kp(), rel = kp(), evil = kp();
const NOW = 1_760_000_000;

test('signDoc/verifyDoc: подпись и канонический вид', () => {
  const d = signDoc({ b: 1, a: [3, { z: 1, y: 2 }] }, root.priv);
  assert.ok(verifyDoc(d, root.pub)); assert.ok(verifyDoc(d, [evil.pub, root.pub]));
  assert.ok(!verifyDoc({ ...d, b: 2 }, root.pub)); assert.ok(!verifyDoc(d, evil.pub)); assert.ok(!verifyDoc(null, root.pub));
});

test('версии и откат', () => {
  assert.equal(cmpVersion('2.1.138', '2.1.99'), 1); assert.equal(cmpVersion('2.1.138', '2.1.138'), 0); assert.equal(cmpVersion('2.1', '2.1.1'), -1);
  assert.ok(rollbackOk('2.1.138', '')); assert.ok(rollbackOk('2.1.138', '2.1.138')); assert.ok(rollbackOk('2.1.139', '2.1.138')); assert.ok(!rollbackOk('2.1.137', '2.1.138'));
  assert.equal(bumpHigh('2.1.137', '2.1.138'), '2.1.138'); assert.equal(bumpHigh('2.1.140', '2.1.138'), '2.1.140'); assert.equal(bumpHigh('2.1.1', ''), '2.1.1');
});

test('keys.json: активные, просроченные, отозванные; чужая подпись', () => {
  const km = signDoc({ kind: 'keys', v: 1, at: NOW - 10, keys: [{ pub: rel.pub, exp: NOW + 86400 * 30 }, { pub: evil.pub, exp: NOW - 1 }, { pub: root.pub, revoked: true }] }, root.priv);
  const info = verifyKeysManifest(km, [root.pub], NOW);
  assert.ok(info.ok); assert.deepEqual(info.active, [rel.pub]); assert.deepEqual(info.revoked, [root.pub]);
  assert.deepEqual(effectiveKeys([root.pub], info), [rel.pub]);            // корень отозван, релизный действует
  assert.deepEqual(effectiveKeys([root.pub], { ok: false }), [root.pub]);   // без keys.json — зашитые
  assert.deepEqual(effectiveKeys([root.pub], { ok: true, active: [], revoked: [root.pub] }), [root.pub]); // всё отозвать нельзя
  assert.ok(!verifyKeysManifest(signDoc({ kind: 'keys', v: 1, at: NOW, keys: [{ pub: evil.pub }] }, evil.priv), [root.pub], NOW).ok);
  assert.ok(!verifyKeysManifest(signDoc({ kind: 'keys', v: 1, at: NOW + 2 * 86400, keys: [] }, root.priv), [root.pub], NOW).ok); // из будущего
  assert.ok(keysNewer(info, null)); assert.ok(!keysNewer(info, { ok: true, at: NOW + 5 })); assert.ok(keysNewer({ ok: true, at: NOW + 6 }, info));
});

test('манифест релиза проверяется релизным ключом из keys.json', () => {
  const km = verifyKeysManifest(signDoc({ kind: 'keys', v: 1, at: NOW, keys: [{ pub: rel.pub }] }, root.priv), [root.pub], NOW);
  const m = signDoc({ version: '2.1.139', files: {} }, rel.priv);
  assert.ok(!verifyDoc(m, [root.pub])); assert.ok(verifyDoc(m, effectiveKeys([root.pub], km)));
});

test('bootstrap: TXT кодирование/разбор DoH, проверка, срок, откат', () => {
  const doc = signDoc({ kind: 'bootstrap', v: 1, at: NOW, exp: NOW + 30 * 86400, update: { main: 'https://d.example/update', ru: 'https://ru.example/update', world: 'https://w.example/update' }, mirrors: ['https://m1.example'] }, root.priv);
  const { text, parts } = encodeTxt(doc);
  assert.ok(parts.every((p) => p.length <= 255) && parts.join('') === text);
  const google = { Status: 0, Answer: [{ name: 'x', type: 16, data: parts.map((p) => `"${p}"`).join('') }] };
  const cf = { Status: 0, Answer: [{ name: 'x', type: 16, data: parts.map((p) => `"${p}"`).join(' ') }] };
  assert.deepEqual(parseDohTxt(google), doc); assert.deepEqual(parseDohTxt(cf), doc);
  assert.equal(parseDohTxt({ Status: 3 }), null);
  assert.ok(verifyBootstrap(doc, [root.pub], { now: NOW + 5 }).ok);
  assert.equal(verifyBootstrap(doc, [evil.pub], { now: NOW + 5 }).why, 'sig');
  assert.equal(verifyBootstrap(doc, [root.pub], { now: NOW + 31 * 86400 }).why, 'expired');
  assert.equal(verifyBootstrap(doc, [root.pub], { now: NOW + 5, prevAt: NOW + 1 }).why, 'older');
  assert.equal(verifyBootstrap({ ...doc, kind: 'x' }, [root.pub]).why, 'shape');
  assert.equal(clockSkew('Thu, 01 Jan 2026 00:00:00 GMT', Date.parse('Thu, 01 Jan 2026 00:10:00 GMT')), -600);
  const bases = { main: 'a', ru: 'b', world: 'c' }; let mirrors = null;
  const ch = applyBootstrap(doc, { updateBases: bases, setMirrors: (m) => { mirrors = m; } });
  assert.deepEqual(ch, ['update.main', 'update.ru', 'update.world', 'mirrors']); assert.equal(bases.ru, 'https://ru.example/update'); assert.deepEqual(mirrors, ['https://m1.example']);
  assert.deepEqual(applyBootstrap({ update: { main: 'http://insecure' } }, { updateBases: bases }), []);
});

test('fetchBootstrap: лесенка, первый верный побеждает, мусор и таймауты пропускаются', async () => {
  const good = signDoc({ kind: 'bootstrap', v: 1, at: NOW, exp: NOW + 86400 }, root.priv);
  const bad = signDoc({ kind: 'bootstrap', v: 1, at: NOW, exp: NOW + 86400 }, evil.priv);
  const srcs = bootstrapSources(['https://d.example/update/', 'https://w.example/update'], 'cfg.example');
  assert.equal(srcs.length, 4); assert.ok(srcs[0].url.startsWith('https://dns.google/resolve?name=cfg.example')); assert.equal(srcs[2].url, 'https://d.example/update/api/bootstrap.json');
  const calls = [];
  const fetchStub = async (url, opts) => {
    calls.push(url);
    if (url.includes('dns.google')) return new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(new Error('abort')))); // висит
    if (url.includes('cloudflare')) return { ok: true, status: 200, headers: new Map([['date', new Date(NOW * 1000).toUTCString()]]), json: async () => ({ Status: 0, Answer: [{ type: 16, data: `"${encodeTxt(bad).text}"` }] }) };
    if (url.includes('d.example')) return { ok: true, status: 200, headers: new Map(), json: async () => good };
    return { ok: false, status: 404, headers: new Map() };
  };
  const t0 = Date.now();
  const r = await fetchBootstrap({ fetch: fetchStub, sources: srcs, pubs: [root.pub], staggerMs: 20, timeoutMs: 200, now: () => NOW * 1000 });
  assert.ok(r && r.doc.sig === good.sig); assert.equal(r.source, 'https://d.example/update/api/bootstrap.json'); assert.ok(Date.now() - t0 < 190, 'победитель не ждёт зависший источник');
  const none = await fetchBootstrap({ fetch: async () => ({ ok: false, status: 500, headers: new Map() }), sources: srcs, pubs: [root.pub], staggerMs: 1, timeoutMs: 50 });
  assert.equal(none, null);
  // часы клиента отстают на сутки: срок «истёк» по местным часам, но по Date сервера документ ещё жив
  const soon = signDoc({ kind: 'bootstrap', v: 1, at: NOW, exp: NOW + 3600 }, root.priv);
  const r2 = await fetchBootstrap({ fetch: async () => ({ ok: true, status: 200, headers: new Map([['date', new Date(NOW * 1000).toUTCString()]]), json: async () => soon }), sources: [srcs[2]], pubs: [root.pub], staggerMs: 1, now: () => (NOW + 86400) * 1000 });
  assert.ok(r2 && r2.skew === -86400);
});
