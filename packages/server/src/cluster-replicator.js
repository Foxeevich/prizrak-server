// replicator.js — нода репликатора потока: приём записи на ЛЮБОЙ ноде, выдача seq владельцем,
// durability rf=2 (локаль + 1 ближайшая до ACK), эпидемическая раздача остальным + анти-энтропия.
//
// Транспорт инъектируется (send/onMessage) — в тестах in-memory, в бою HTTP/mesh с подписью (как федерация).
import { Wal, ownerOf } from './cluster-wal.js';

let _rid = 0;
const nextRid = () => 'r' + (++_rid) + '-' + Math.random().toString(36).slice(2, 8);

export class Node {
  // opts: { id, nodes:[ids], transport:{send(to,msg), onMessage(cb)}, rf=2, nearest(fromId,nodes)->id, onEntry(entry) }
  constructor({ id, nodes, transport, rf = 2, nearest, onEntry }) {
    this.id = id;
    this.nodes = nodes.slice();
    this.rf = rf;
    this.wal = new Wal(id);
    this.tx = transport;
    this.onEntry = onEntry || (() => {});
    this.nearest = nearest || ((from, all) => all.find(n => n !== from)); // по умолчанию — любой другой
    this._waits = new Map(); // rid → resolve
    this.alive = true;
    this.tx.onMessage((from, msg) => { if (this.alive) this._onMessage(from, msg); });
  }

  peers() { return this.nodes.filter(n => n !== this.id); }
  owner(user) { return ownerOf(user, this.nodes); }

  // Публичный приём записи (клиент попал на эту ноду).
  async write({ user, kind, msgId, data, ts }) {
    const own = this.owner(user);
    if (own === this.id) return this._ownerWrite({ user, kind, msgId, data, ts });
    // не владелец → форвард владельцу, ждём seq (владелец делает rf+gossip)
    const rid = nextRid();
    const p = new Promise((res, rej) => { this._waits.set(rid, res); setTimeout(() => { if (this._waits.delete(rid)) rej(new Error('timeout forward')); }, 5000); });
    this._send(own, { t: 'write', rid, from: this.id, user, kind, msgId, data, ts });
    return p;
  }

  // Владелец: выдать seq, применить, зеркалить rf=2, раздать остальным.
  async _ownerWrite({ user, kind, msgId, data, ts }) {
    const entry = this.wal.appendAuthoritative({ user, kind, msgId, data, ts });
    this._fire(entry);
    await this._replicate(entry);     // rf=2: ждём 1 ближайшего
    this._gossip(entry, this.id);     // остальным — async
    return { seq: entry.seq, lid: entry.lid, acked: true };
  }

  // rf=2: отправить на ближайшую живую ноду и дождаться 1 ack (durability до ответа клиенту).
  async _replicate(entry) {
    const peers = this.peers();
    if (peers.length === 0 || this.rf <= 1) return;
    const near = this.nearest(this.id, this.nodes) || peers[0];
    const target = near !== this.id ? near : peers[0];
    const rid = nextRid();
    const p = new Promise((res) => {
      this._waits.set(rid, res);
      setTimeout(() => { if (this._waits.delete(rid)) res({ timeout: true }); }, 3000); // не вечно ждём мёртвого
    });
    this._send(target, { t: 'store', rid, from: this.id, entry });
    await p;
  }

  // Эпидемия: разослать запись всем, кроме отправителя. Дедуп на приёме гасит штормы и доводит до сходимости
  // даже если origin умрёт после rf (ближайший тоже раздаёт).
  _gossip(entry, exceptId) {
    for (const n of this.peers()) if (n !== exceptId) this._send(n, { t: 'gossip', from: this.id, entry });
  }

  _onMessage(from, msg) {
    switch (msg.t) {
      case 'write': { // владелец получил форвард
        const r = this.wal.appendAuthoritative({ user: msg.user, kind: msg.kind, msgId: msg.msgId, data: msg.data, ts: msg.ts });
        this._fire(r);
        this._replicate(r).then(() => this._gossip(r, this.id));
        this._send(from, { t: 'write-ok', rid: msg.rid, seq: r.seq, lid: r.lid });
        break;
      }
      case 'write-ok': { const res = this._waits.get(msg.rid); if (res) { this._waits.delete(msg.rid); res({ seq: msg.seq, lid: msg.lid, acked: true }); } break; }
      case 'store': { // rf-зеркало: применить и подтвердить, и тоже раздать (на случай смерти origin)
        const fresh = this.wal.apply(msg.entry);
        if (fresh) { this._fire(msg.entry); this._gossip(msg.entry, from); }
        this._send(from, { t: 'stored', rid: msg.rid });
        break;
      }
      case 'stored': { const res = this._waits.get(msg.rid); if (res) { this._waits.delete(msg.rid); res({ ok: true }); } break; }
      case 'gossip': { const fresh = this.wal.apply(msg.entry); if (fresh) { this._fire(msg.entry); this._gossip(msg.entry, from); } break; }
      case 'ae-digest': { // анти-энтропия: прислали набор lid — вернём чего им не хватает
        const miss = this.wal.missing(msg.lids);
        if (miss.length) this._send(from, { t: 'ae-push', entries: miss });
        break;
      }
      case 'ae-push': { for (const e of msg.entries) { const fresh = this.wal.apply(e); if (fresh) this._fire(e); } break; }
    }
  }

  // Анти-энтропия: попросить peer прислать всё, чего у нас нет (догон после потерь/простоя).
  antiEntropy(peerId) { this._send(peerId, { t: 'ae-digest', from: this.id, lids: this.wal.digest() }); }

  _fire(entry) { try { this.onEntry(entry); } catch {} }
  _send(to, msg) { if (this.alive) this.tx.send(to, msg); }

  // Симуляция отказа/возврата ноды.
  kill() { this.alive = false; }
  revive() { this.alive = true; }
}
