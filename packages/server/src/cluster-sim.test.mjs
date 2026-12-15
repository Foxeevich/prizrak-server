// sim.test.mjs — симуляция кластера на 3 нодах: сходимость, монотонный seq, идемпотентность, rf=2 durability.
import { Node } from './cluster-replicator.js';
import { makeMemNet } from './cluster-transport-mem.js';
import { ownerOf } from './cluster-wal.js';

const IDS = ['n1', 'n2', 'n3'];
let failures = 0;
const ok = (c, m) => { if (!c) { failures++; console.log('  ✗ ' + m); } else console.log('  ✓ ' + m); };

function build(netOpts = {}) {
  const net = makeMemNet(IDS, netOpts);
  const nodes = new Map(IDS.map(id => [id, new Node({ id, nodes: IDS, transport: net.transports.get(id), rf: 2 })]));
  return { net, nodes };
}
const snaps = (nodes) => [...nodes.values()].map(n => n.wal.snapshot());
const allEqual = (arr) => arr.every(x => x === arr[0]);

// ── 1. Сходимость + монотонный/непрерывный seq под записью с РАЗНЫХ нод ──
async function testConverge() {
  console.log('1) сходимость + seq (записи с разных нод, разные юзеры)');
  const { net, nodes } = build({ delay: 1 });
  const users = ['u-alice', 'u-bob', 'u-carol'];
  const perUser = 20;
  const tasks = [];
  for (const u of users) for (let i = 0; i < perUser; i++) {
    const via = IDS[(i + u.length) % 3];               // клиент попадает на разные ноды
    tasks.push(nodes.get(via).write({ user: u, kind: 'history', msgId: `${u}#${i}`, data: { i } }));
  }
  await Promise.all(tasks);
  await net.flush();

  ok(allEqual(snaps(nodes)), 'журналы всех 3 нод идентичны');
  for (const u of users) {
    const seqs = [...nodes.get('n1').wal.userLog(u)].map(e => e.seq);
    const want = Array.from({ length: perUser }, (_, k) => k + 1);
    ok(JSON.stringify(seqs) === JSON.stringify(want), `seq ${u}: 1..${perUser} без дыр и дублей (владелец ${ownerOf(u, IDS)})`);
  }
}

// ── 2. Идемпотентность: повторная доставка тех же записей не меняет состояние ──
async function testIdempotent() {
  console.log('2) идемпотентность (повторный gossip)');
  const { net, nodes } = build({ delay: 1 });
  await nodes.get('n1').write({ user: 'u-x', kind: 'history', msgId: 'x#1', data: {} });
  await net.flush();
  const before = snaps(nodes);
  // руками переинжектим все записи во все ноды ещё раз
  const all = [...nodes.get('n1').wal.entries.values()];
  for (const n of nodes.values()) for (const e of all) n.wal.apply(e);
  await net.flush();
  ok(JSON.stringify(before) === JSON.stringify(snaps(nodes)), 'повтор применения — no-op (состояние не изменилось)');
}

// ── 3. rf=2 durability: origin умирает после ACK, но до раздачи остальным — запись выживает на зеркале ──
async function testRfDurability() {
  console.log('3) rf=2 durability (origin умирает после ACK)');
  const { net, nodes } = build({ delay: 1 });
  const u = 'u-dur';
  const own = ownerOf(u, IDS);
  // Режем линки от владельца ко ВСЕМ, кроме ближайшего (первого пира) — чтобы запись ушла только на rf-зеркало.
  const near = IDS.find(n => n !== own);                // детерминированный «ближайший» по умолчанию
  for (const n of IDS) if (n !== own && n !== near) net.setLink(own, n, true);
  const ack = await nodes.get(own).write({ user: u, kind: 'history', msgId: 'dur#1', data: {} });
  await net.flush();
  ok(ack.acked && ack.seq === 1, 'клиент получил ACK (locale + ближайшая = rf2)');
  ok(nodes.get(near).wal.has(ack.lid), 'ближайшая нода имеет запись');
  // Владелец умирает. Поднимаем линки. Анти-энтропия от зеркала добивает до третьей ноды.
  nodes.get(own).kill();
  for (const n of IDS) if (n !== own && n !== near) net.setLink(own, n, false);
  const third = IDS.find(n => n !== own && n !== near);
  nodes.get(third).antiEntropy(near);                  // третья тянет у зеркала
  await net.flush();
  ok(nodes.get(third).wal.has(ack.lid), 'после смерти origin запись дошла до третьей ноды (через зеркало)');
}

// ── 4. Конкурентная запись одному юзеру с 3 нод — seq остаётся 1..N (владелец сериализует) ──
async function testConcurrentSeq() {
  console.log('4) конкурентная запись одному юзеру с 3 нод');
  const { net, nodes } = build({ delay: 2 });
  const u = 'u-hot';
  const N = 30;
  const tasks = [];
  for (let i = 0; i < N; i++) tasks.push(nodes.get(IDS[i % 3]).write({ user: u, kind: 'history', msgId: `hot#${i}`, data: { i } }));
  const res = await Promise.all(tasks);
  await net.flush();
  const seqs = res.map(r => r.seq).sort((a, b) => a - b);
  const want = Array.from({ length: N }, (_, k) => k + 1);
  ok(JSON.stringify(seqs) === JSON.stringify(want), `${N} конкурентных записей → seq 1..${N} уникальны (владелец ${ownerOf(u, IDS)} сериализует)`);
  ok(allEqual(snaps(nodes)), 'журналы сошлись');
}

const run = async () => {
  for (const t of [testConverge, testIdempotent, testRfDurability, testConcurrentSeq]) { await t(); }
  console.log(failures === 0 ? '\nВСЕ ПРОВЕРКИ КЛАСТЕРА ПРОШЛИ ✓' : `\nПРОВАЛЕНО: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
};
run();
