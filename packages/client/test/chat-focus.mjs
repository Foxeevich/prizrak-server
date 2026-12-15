// 2.1.150 (Fox 28.09): «если открыто активное окно чата — уведомления не должны поступать на другие устройства».
// Маркер chat-focus уходит своим устройствам эфемерным сигналом (POST /self/signal), запечатанным ключом аккаунта;
// принявшее устройство отвечает chatOpenElsewhere(peer) = true, пока маркер свеж, и снимает его по «peer:null».
import test from 'node:test';
import assert from 'node:assert/strict';
import { PrizrakClient } from '../src/client.js';

const KEY = new Uint8Array(32).fill(3);
function mk(deviceId, posted) {
  const c = Object.create(PrizrakClient.prototype);
  c.userId = 'fox:prizrak.im'; c.deviceId = deviceId; c.baseUrl = 'https://home.test';
  c._selfKey = () => KEY;
  c._post = async (path, body) => { posted.push({ path, body }); return { ok: true, sent: 1 }; };
  c._emit = (ev) => { (c._events ||= []).push(ev); };
  return c;
}

test('chatFocus: сигнал уходит запечатанным, второе устройство молчит по этому чату, «null» снимает маркер', async () => {
  const posted = [];
  const a = mk('dev-A', posted), b = mk('dev-B', []);
  assert.equal(await a.chatFocus('sniper:prizrak.im'), true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].path, '/_prizrak/client/v1/self/signal');
  assert.equal(posted[0].body.device, 'dev-A');
  assert.ok(typeof posted[0].body.data === 'string' && !posted[0].body.data.includes('sniper'), 'содержимое запечатано (сервер не видит чат)');
  // Сервер раздаёт кадр другим сокетам пользователя
  b._onSelfSignal({ type: 'self-signal', device: 'dev-A', data: posted[0].body.data, at: Date.now() });
  assert.equal(b.chatOpenElsewhere('sniper:prizrak.im'), true, 'чат открыт на A → B молчит');
  assert.equal(b.chatOpenElsewhere('other:prizrak.im'), false);
  assert.equal(b._events.length, 1); assert.equal(b._events[0].kind, 'chat-focus'); assert.equal(b._events[0].peer, 'sniper:prizrak.im');
  // Своё же эхо (если сервер вдруг вернул) — игнорируется
  a._onSelfSignal({ type: 'self-signal', device: 'dev-A', data: posted[0].body.data, at: Date.now() });
  assert.equal(a.chatOpenElsewhere('sniper:prizrak.im'), false, 'своё устройство не «другое»');
  // Сменили чат → старый маркер этого устройства снят, новый поставлен
  await a.chatFocus('bob:prizrak.im');
  b._onSelfSignal({ type: 'self-signal', device: 'dev-A', data: posted[1].body.data, at: Date.now() });
  assert.equal(b.chatOpenElsewhere('sniper:prizrak.im'), false);
  assert.equal(b.chatOpenElsewhere('bob:prizrak.im'), true);
  // Отвлёкся / закрыл → null снимает
  await a.chatFocus(null);
  b._onSelfSignal({ type: 'self-signal', device: 'dev-A', data: posted[2].body.data, at: Date.now() });
  assert.equal(b.chatOpenElsewhere('bob:prizrak.im'), false);
});

test('chatFocus: маркер протухает по until (TTL), чужой ключ/мусор игнорируются, старый сервер (404) выключает сигнал', async () => {
  const posted = [];
  const a = mk('dev-A', posted), b = mk('dev-B', []);
  await a.chatFocus('sniper:prizrak.im', 50); // TTL 50 мс
  b._onSelfSignal({ device: 'dev-A', data: posted[0].body.data });
  assert.equal(b.chatOpenElsewhere('sniper:prizrak.im'), true);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(b.chatOpenElsewhere('sniper:prizrak.im'), false, 'после TTL — уведомляем как обычно (устройство могло умереть)');
  b._onSelfSignal({ device: 'dev-X', data: 'not-a-sealed-blob' });
  b._onSelfSignal({ device: 'dev-X', data: null });
  assert.equal(b.chatOpenElsewhere('sniper:prizrak.im'), false);
  // 404 от старого сервера → больше не шлём
  const old = mk('dev-C', []);
  old._post = async () => { const e = new Error('nope'); e.status = 404; throw e; };
  assert.equal(await old.chatFocus('x:y'), false);
  let calls = 0; old._post = async () => { calls++; return {}; };
  assert.equal(await old.chatFocus('x:y'), false); assert.equal(calls, 0, 'после 404 сигнал выключен');
});

test('linkPreview: карточку отдаёт homeserver; 404 (старый сервер) → null и больше не спрашиваем', async () => {
  const c = Object.create(PrizrakClient.prototype);
  let calls = 0;
  c._get = async (path) => { calls++; assert.ok(path.startsWith('/_prizrak/client/v1/link-preview?url=https%3A%2F%2Fsx2k.ru')); return { preview: { url: 'https://sx2k.ru/a.jpg', kind: 'image', title: 'a.jpg' } }; };
  const p = await c.linkPreview('https://sx2k.ru/a.jpg');
  assert.equal(p.kind, 'image'); assert.equal(calls, 1);
  const o = Object.create(PrizrakClient.prototype); let n = 0;
  o._get = async () => { n++; const e = new Error('x'); e.status = 404; throw e; };
  assert.equal(await o.linkPreview('https://x.y/z'), null);
  assert.equal(await o.linkPreview('https://x.y/z'), null);
  assert.equal(n, 1, 'старый сервер спрашиваем один раз');
});
