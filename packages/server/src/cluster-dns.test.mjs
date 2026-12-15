// cluster-dns.test.mjs — поведение DNS-failover без сети: reconcileA на мок-провайдере + смоук cluster.js.
import { reconcileA } from './cluster-dns.js';
import { createClusterManager } from './cluster.js';
import { genNodeKey } from './cluster-transport.js';
import { hexToBytes } from '@noble/hashes/utils';

let failures = 0;
const ok = (c, m) => { if (!c) { failures++; console.log('  ✗ ' + m); } else console.log('  ✓ ' + m); };
const eqSet = (a, b) => { const A = [...a].sort(), B = [...b].sort(); return JSON.stringify(A) === JSON.stringify(B); };

function mockDns(initial = []) {
  let recs = initial.map((ip, i) => ({ id: 'id' + i, ip }));
  let n = initial.length, creates = 0, deletes = 0;
  return {
    ips: () => recs.map((r) => r.ip),
    stats: () => ({ creates, deletes }),
    async listA() { return recs.map((r) => ({ ...r })); },
    async createA(ip) { recs.push({ id: 'id' + (n++), ip }); creates++; return true; },
    async deleteA(id) { const b = recs.length; recs = recs.filter((r) => r.id !== id); deletes++; return recs.length < b; },
  };
}

const OURS = ['1.1.1.1', '2.2.2.2', '3.3.3.3'];

async function t1() {
  console.log('1) первичная настройка: пустой DNS → создаются все живые');
  const d = mockDns([]);
  const r = await reconcileA(d, { desired: OURS, ours: OURS });
  ok(eqSet(d.ips(), OURS), 'в DNS появились все 3 ноды');
  ok(eqSet(r.added, OURS) && r.removed.length === 0, 'added=3, removed=0');
}

async function t2() {
  console.log('2) жёстко мёртвая нода убирается, остальные целы');
  const d = mockDns(OURS);
  const r = await reconcileA(d, { desired: ['1.1.1.1', '2.2.2.2'], ours: OURS }); // 3.3.3.3 мертва >5мин
  ok(eqSet(d.ips(), ['1.1.1.1', '2.2.2.2']), '3.3.3.3 удалена, две живы');
  ok(eqSet(r.removed, ['3.3.3.3']) && r.added.length === 0, 'removed=[3.3.3.3]');
}

async function t3() {
  console.log('3) вернувшаяся нода возвращается в DNS');
  const d = mockDns(['1.1.1.1', '2.2.2.2']);            // 3.3.3.3 была убрана
  const r = await reconcileA(d, { desired: OURS, ours: OURS }); // ожила
  ok(eqSet(d.ips(), OURS), '3.3.3.3 снова в DNS');
  ok(eqSet(r.added, ['3.3.3.3']), 'added=[3.3.3.3]');
}

async function t4() {
  console.log('4) чужие A-записи домена не трогаем');
  const d = mockDns([...OURS, '9.9.9.9']);              // 9.9.9.9 — не наша нода (напр. mail/other)
  await reconcileA(d, { desired: ['1.1.1.1'], ours: OURS }); // 2.2 и 3.3 мертвы
  ok(d.ips().includes('9.9.9.9'), 'посторонняя 9.9.9.9 осталась');
  ok(!d.ips().includes('2.2.2.2') && !d.ips().includes('3.3.3.3'), 'наши мёртвые убраны');
}

async function t5() {
  console.log('5) никогда не оставляем домен без A-записи');
  const d = mockDns(['1.1.1.1']);                       // всего одна запись
  const r = await reconcileA(d, { desired: [], ours: OURS }); // формально все мертвы
  ok(d.ips().length >= 1, 'хотя бы одна A-запись сохранена (домен не пропал)');
  ok(r.removed.length === 0, 'удаление заблокировано защитой «не до нуля»');
}

async function t6() {
  console.log('6) идемпотентность: повтор без изменений — ноль операций');
  const d = mockDns(OURS);
  await reconcileA(d, { desired: OURS, ours: OURS });
  const s1 = d.stats();
  await reconcileA(d, { desired: OURS, ours: OURS });
  const s2 = d.stats();
  ok(s1.creates === s2.creates && s1.deletes === s2.deletes, 'второй reconcile ничего не менял');
}

function t7() {
  console.log('7) смоук cluster.js: выкл → no-op; вкл → статус без сети');
  const off = createClusterManager({ cfg: { cluster: { enabled: false } }, serverIdentity: { edPubHex: 'ab', edPriv: new Uint8Array(32) }, domain: 'prizrak.im' });
  ok(off.enabled === false && off.status().enabled === false, 'enabled=false → no-op статус');

  const k = genNodeKey();
  const mgr = createClusterManager({
    cfg: { cluster: { enabled: true, domain: 'prizrak.im', nodes: ['1.1.1.1', '2.2.2.2'], selfIp: '1.1.1.1', rf: 2 } },
    serverIdentity: { edPubHex: k.pubHex, edPriv: hexToBytes(k.privHex) }, domain: 'prizrak.im', log: () => {},
  });
  const st = mgr.status();
  ok(st.enabled === true && st.domain === 'prizrak.im', 'enabled, домен прокинут');
  ok(st.selfIp === '1.1.1.1' && st.self.pub === k.pubHex, 'self = IP + pubkey показан');
  ok(st.nodes.length === 2 && st.nodes.find((n) => n.self && n.ip === '1.1.1.1'), 'ноды = IP-список, self помечен');
  ok(st.manager === '1.1.1.1', 'менеджер = минимальный живой IP (self)');
  ok(st.dns.enabled === false && st.dns.configured === false, 'DNS выключен → не сконфигурирован');
  mgr.stop();
}

const run = async () => {
  for (const t of [t1, t2, t3, t4, t5, t6]) await t();
  t7();
  console.log(failures === 0 ? '\nDNS-FAILOVER + CLUSTER: ВСЕ ПРОВЕРКИ ПРОШЛИ ✓' : `\nПРОВАЛЕНО: ${failures}`);
  process.exit(failures === 0 ? 0 : 1);
};
run();
