// transport-mem.js — ТОЛЬКО для тестов: in-memory сеть между нодами с задержкой/потерями/обрывами.
export function makeMemNet(ids, { delay = 1, drop = 0 } = {}) {
  const handlers = new Map();        // id → cb(from, msg)
  const down = new Set();            // «мёртвые» ноды
  const cut = new Set();             // обрванные линки "a>b"
  let inflight = 0;
  const linkKey = (a, b) => a + '>' + b;

  function deliver(from, to, msg) {
    if (down.has(to) || down.has(from) || cut.has(linkKey(from, to)) || cut.has(linkKey(to, from))) { inflight--; return; }
    if (drop > 0 && Math.random() < drop) { inflight--; return; }
    const cb = handlers.get(to);
    inflight--;
    if (cb) cb(from, JSON.parse(JSON.stringify(msg)));   // копия: как по сети
  }

  function transportFor(id) {
    return {
      send(to, msg) { if (down.has(id)) return; inflight++; setTimeout(() => deliver(id, to, msg), delay); },
      onMessage(cb) { handlers.set(id, cb); },
    };
  }

  const net = {
    transports: new Map(ids.map(id => [id, transportFor(id)])),
    setDown(id, v = true) { if (v) down.add(id); else down.delete(id); },
    setLink(a, b, cutit = true) { if (cutit) { cut.add(linkKey(a, b)); cut.add(linkKey(b, a)); } else { cut.delete(linkKey(a, b)); cut.delete(linkKey(b, a)); } },
    async flush(maxMs = 2000) {
      const t0 = Date.now();
      while (inflight > 0 && Date.now() - t0 < maxMs) await new Promise(r => setTimeout(r, 3));
      await new Promise(r => setTimeout(r, 5));
    },
  };
  return net;
}
