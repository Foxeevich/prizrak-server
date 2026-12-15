// 26.09.2026: закрепы в личных чатах — событие {t:'pin'} от собеседника и копия sync-pin со своих устройств.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PrizrakClient } from '../src/client.js';

const mk = () => new PrizrakClient({ name: 'fox', userId: 'fox:prizrak.im', baseUrl: 'http://127.0.0.1:1' });

test('pin от собеседника → kind pin, peer = отправитель', () => {
  const c = mk();
  const ev = c._objToEvent({ t: 'pin', target: 'm1', on: true, from: 'ann:prizrak.im', at: 5 }, { from: 'ann:prizrak.im', msgId: 'x' });
  assert.equal(ev.kind, 'pin'); assert.equal(ev.peer, 'ann:prizrak.im'); assert.equal(ev.target, 'm1'); assert.equal(ev.on, true); assert.equal(ev.by, 'ann:prizrak.im'); assert.equal(ev.author, 'ann:prizrak.im'); assert.equal(ev.at, 5); assert.ok(!ev.self);
});

test('sync-pin — только от своего аккаунта; чужой sync-pin игнорируется', () => {
  const c = mk();
  const mine = c._objToEvent({ t: 'sync-pin', to: 'ann:prizrak.im', inner: { target: 'm2', on: false, from: 'fox:prizrak.im', at: 9 } }, { from: 'fox:prizrak.im' });
  assert.equal(mine.kind, 'pin'); assert.equal(mine.peer, 'ann:prizrak.im'); assert.equal(mine.on, false); assert.equal(mine.self, true); assert.equal(mine.by, 'fox:prizrak.im');
  const foreign = c._objToEvent({ t: 'sync-pin', to: 'bob:prizrak.im', inner: { target: 'm2', on: true } }, { from: 'ann:prizrak.im' });
  assert.equal(foreign.kind, 'foreign-self'); assert.equal(foreign._ignore, true);
});

test('pinDirect шлёт {t:pin} собеседнику и sync-pin себе', async () => {
  const c = mk();
  const sent = [];
  c._sendWrapped = async (peer, obj) => { sent.push(['peer', peer, obj]); return { msgId: 'q', delivered: true }; };
  c._selfBroadcast = async (obj) => { sent.push(['self', obj]); };
  const r = await c.pinDirect('ann:prizrak.im', 'm1', { from: 'ann:prizrak.im' });
  assert.equal(r.delivered, true); assert.ok(r.at > 0);
  assert.equal(sent[0][1], 'ann:prizrak.im'); assert.equal(sent[0][2].t, 'pin'); assert.equal(sent[0][2].on, true); assert.equal(sent[0][2].target, 'm1');
  assert.equal(sent[1][1].t, 'sync-pin'); assert.equal(sent[1][1].to, 'ann:prizrak.im'); assert.equal(sent[1][1].inner.on, true);
  await c.pinDirect('ann:prizrak.im', 'm1', { unpin: true });
  assert.equal(sent[2][2].on, false);
});
