// cluster-transport.js — подписанный транспорт нода↔нода (как федерация): каждое сообщение Ed25519-подписано,
// принимающая нода проверяет подпись по ЗАРАНЕЕ известному публичному ключу пира. Чужой/подделанный пакет —
// отвергается. Поверх HTTP(S); совместим с интерфейсом репликатора ({send, onMessage}).
import { ed25519 } from '@noble/curves/ed25519';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { netPost } from './cluster-net.js';

const FRESH_SEC = 120; // окно свежести против повторов старых пакетов
const signingInput = (from, ts, body) => utf8ToBytes(from + '\n' + ts + '\n' + body);

export function genNodeKey() {
  const priv = ed25519.utils.randomPrivateKey();
  return { privHex: bytesToHex(priv), pubHex: bytesToHex(ed25519.getPublicKey(priv)) };
}

export function signEnvelope(selfId, privHex, msg) {
  const body = JSON.stringify(msg);                 // подписываем ИМЕННО эту строку (без переупаковки на приёме)
  const ts = Math.floor(Date.now() / 1000);
  const sig = bytesToHex(ed25519.sign(signingInput(selfId, ts, body), hexToBytes(privHex)));
  return { from: selfId, ts, body, sig };
}

export function verifyEnvelope(env, pubHex, nowSec = Math.floor(Date.now() / 1000)) {
  if (!env || !env.from || !env.sig || typeof env.body !== 'string') return false;
  if (Math.abs(nowSec - (Number(env.ts) || 0)) > FRESH_SEC) return false;
  try { return ed25519.verify(hexToBytes(env.sig), signingInput(env.from, env.ts, env.body), hexToBytes(pubHex)); }
  catch { return false; }
}

// peers: { id: { url, pub, servername } } (или Map). servername — домен кластера для SNI/Host (см. cluster-net.js).
// deliver задаётся через onMessage. В тестах можно подставить fetchImpl (in-memory/http-mock).
export function makeHttpTransport({ selfId, privHex, peers, postPath = '/_prizrak/cluster/msg', fetchImpl } = {}) {
  const peerMap = peers instanceof Map ? peers : new Map(Object.entries(peers || {}));
  let onMsg = () => {};
  return {
    onMessage(cb) { onMsg = cb; },
    // fire-and-forget (репликатор не ждёт сетевой отправки; durability держит rf-ack на уровне replicator).
    send(toId, msg) {
      const p = peerMap.get(toId);
      if (!p) return;
      const env = signEnvelope(selfId, privHex, msg);
      const bodyStr = JSON.stringify(env);
      if (fetchImpl) { // тестовый путь
        Promise.resolve().then(() => fetchImpl(p.url + postPath, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: bodyStr,
        })).catch(() => {});
        return;
      }
      // боевой путь: node:https на IP ноды, но SNI/Host = домен кластера (p.servername) → общий cert валиден.
      netPost(p.url + postPath, bodyStr, { servername: p.servername, headers: { 'content-type': 'application/json' }, timeoutMs: 6000 }).catch(() => {});
    },
    // Сервер вызывает это на POST postPath с сырым телом запроса.
    handleIncoming(rawBody) {
      let env; try { env = JSON.parse(rawBody); } catch { return { ok: false, error: 'bad json' }; }
      const p = peerMap.get(env.from);
      if (!p) return { ok: false, error: 'unknown peer' };
      if (!verifyEnvelope(env, p.pub)) return { ok: false, error: 'bad sig' };
      let msg; try { msg = JSON.parse(env.body); } catch { return { ok: false, error: 'bad body' }; }
      onMsg(env.from, msg);
      return { ok: true, from: env.from };
    },
    peerMap, postPath,
  };
}
