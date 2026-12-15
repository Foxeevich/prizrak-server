// cluster-http.test.mjs — 3 ноды кластера на РЕАЛЬНЫХ http-серверах (localhost), транспорт с Ed25519-подписью.
// Проверяем: сходимость по сети, монотонный seq, и что ПОДДЕЛАННАЯ подпись отвергается.
import http from 'node:http';
import { Node } from './cluster-replicator.js';
import { makeHttpTransport, genNodeKey, signEnvelope } from './cluster-transport.js';

const IDS = ['n1', 'n2', 'n3'];
let failures = 0;
const ok = (c, m) => { if (!c) { failures++; console.log('  ✗ ' + m); } else console.log('  ✓ ' + m); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const keys = Object.fromEntries(IDS.map(id => [id, genNodeKey()]));
const servers = {}, transports = {}, nodes = {}, ports = {};

async function listen(id) {
  return new Promise((res) => {
    const srv = http.createServer((req, rq) => {
      if (req.method === 'POST' && req.url === '/_prizrak/cluster/msg') {
        let b = ''; req.on('data', d => b += d); req.on('end', () => { const r = transports[id].handleIncoming(b); rq.writeHead(r.ok ? 200 : 400); rq.end(); });
      } else { rq.writeHead(404); rq.end(); }
    });
    srv.listen(0, '127.0.0.1', () => { ports[id] = srv.address().port; servers[id] = srv; res(); });
  });
}

const run = async () => {
  console.log('кластер на реальных HTTP-нодах (Ed25519-подпись)');
  for (const id of IDS) await listen(id);
  for (const id of IDS) {
    const peers = {};
    for (const o of IDS) if (o !== id) peers[o] = { url: `http://127.0.0.1:${ports[o]}`, pub: keys[o].pubHex };
    transports[id] = makeHttpTransport({ selfId: id, privHex: keys[id].privHex, peers });
    nodes[id] = new Node({ id, nodes: IDS, transport: transports[id], rf: 2 });
  }

  // 1) записи с разных нод → сходимость по сети
  const tasks = [];
  for (const u of ['a', 'b', 'c']) for (let i = 0; i < 12; i++) tasks.push(nodes[IDS[i % 3]].write({ user: 'u-' + u, kind: 'history', msgId: `${u}#${i}`, data: { i } }));
  await Promise.all(tasks);
  await sleep(400);
  const snaps = IDS.map(id => nodes[id].wal.snapshot());
  ok(snaps.every(s => s === snaps[0]), 'журналы 3 нод сошлись по сети');
  for (const u of ['a', 'b', 'c']) {
    const seqs = nodes.n1.wal.userLog('u-' + u).map(e => e.seq);
    ok(JSON.stringify(seqs) === JSON.stringify([...Array(12)].map((_, k) => k + 1)), `seq u-${u}: 1..12 без дыр`);
  }

  // 2) подделка подписи отвергается
  const good = signEnvelope('n2', keys.n2.privHex, { t: 'gossip', from: 'n2', entry: { lid: 'evil:1', origin: 'n2', user: 'u-x', kind: 'history', seq: 1, msgId: 'evil', data: {}, ts: Date.now() } });
  const tampered = { ...good, body: good.body.replace('u-x', 'u-HACK') }; // тело изменено, подпись старая
  const before = nodes.n1.wal.snapshot();
  const r = transports.n1.handleIncoming(JSON.stringify(tampered));
  ok(r.ok === false && r.error === 'bad sig', 'подделанный пакет отвергнут (bad sig)');
  ok(nodes.n1.wal.snapshot() === before, 'состояние не изменилось от подделки');

  // 3) чужой отправитель (нет в peers) отвергается
  const stranger = genNodeKey();
  const env2 = signEnvelope('nX', stranger.privHex, { t: 'gossip', from: 'nX', entry: { lid: 'x:1' } });
  ok(transports.n1.handleIncoming(JSON.stringify(env2)).error === 'unknown peer', 'неизвестный пир отвергнут');

  for (const id of IDS) servers[id].close();
  console.log(failures === 0 ? '\nHTTP-КЛАСТЕР + ПОДПИСЬ: ВСЕ ПРОВЕРКИ ПРОШЛИ ✓' : `\nПРОВАЛЕНО: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
};
run();
