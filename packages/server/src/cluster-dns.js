// cluster-dns.js — управление A-записями домена через DNS-провайдера (сейчас Cloudflare).
// Зачем: клиенты находят живые ноды по A-записям домена (несколько IP на один домен). Нода-МЕНЕДЖЕР
// кластера (детерминированно выбранная — см. cluster.js) следит за здоровьем нод и приводит A-записи
// к «живым»: ноду, недоступную дольше downSeconds, УБИРАЕТ из DNS; вернувшуюся — ВОЗВРАЩАЕТ.
//
// Железные гарантии reconcile:
//   • трогаем ТОЛЬКО IP из нашего списка нод (чужие A-записи домена не удаляем);
//   • НИКОГДА не оставляем домен без единой A-записи (иначе домен «пропадёт» у клиентов);
//   • идемпотентность: повторный reconcile без изменений состояния ничего не делает (гонка двух
//     временных менеджеров при переходе сходится).
import { getJson, netPost, netDelete } from './cluster-net.js';

const CF = 'https://api.cloudflare.com/client/v4';

// Провайдер Cloudflare. token — секрет (Bearer, права Zone.DNS:Edit). zone — имя зоны ИЛИ 32-hex zoneId.
export function makeCloudflareDns({ token, zone, record, timeoutMs = 9000 } = {}) {
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  let zoneId = /^[0-9a-f]{32}$/i.test(String(zone || '')) ? String(zone) : null;
  async function zid() {
    if (zoneId) return zoneId;
    const r = await getJson(CF + '/zones?name=' + encodeURIComponent(zone), { headers, timeoutMs });
    zoneId = r.json && r.json.success && r.json.result && r.json.result[0] && r.json.result[0].id;
    if (!zoneId) throw new Error('cloudflare: зона не найдена: ' + zone);
    return zoneId;
  }
  return {
    provider: 'cloudflare',
    async listA() {
      const z = await zid();
      const r = await getJson(CF + `/zones/${z}/dns_records?type=A&name=${encodeURIComponent(record)}&per_page=100`, { headers, timeoutMs });
      if (!r.json || !r.json.success) throw new Error('cloudflare: list A не удался');
      return r.json.result.map((x) => ({ id: x.id, ip: x.content }));
    },
    async createA(ip) {
      const z = await zid();
      const body = JSON.stringify({ type: 'A', name: record, content: ip, ttl: 60, proxied: false }); // proxied:false — отдаём реальный IP ноды
      const res = await netPost(CF + `/zones/${z}/dns_records`, body, { headers, timeoutMs });
      return res.status >= 200 && res.status < 300;
    },
    async deleteA(id) {
      const z = await zid();
      const res = await netDelete(CF + `/zones/${z}/dns_records/${id}`, { headers, timeoutMs });
      return res.status >= 200 && res.status < 300;
    },
  };
}

// Привести A-записи к желаемому набору. dns — провайдер (makeCloudflareDns или мок в тестах).
//   desired — IP, которые ДОЛЖНЫ быть в DNS (живые + «ещё не окончательно мёртвые»);
//   ours    — ВСЕ IP нашего кластера (чтобы не трогать посторонние A-записи домена).
export async function reconcileA(dns, { desired, ours, log = () => {} } = {}) {
  const want = new Set(desired);
  const oursSet = new Set(ours);
  const current = await dns.listA();                       // [{id, ip}]
  const curIps = new Set(current.map((c) => c.ip));
  const added = [], removed = [];

  // 1) добавить недостающие желаемые (вернувшиеся ноды / первичная настройка)
  for (const ip of want) if (!curIps.has(ip)) { try { if (await dns.createA(ip)) added.push(ip); } catch {} }

  // 2) удалить «жёстко мёртвые», но ТОЛЬКО свои и НИКОГДА не до нуля записей
  const toDelete = current.filter((c) => oursSet.has(c.ip) && !want.has(c.ip));
  let liveCount = current.length + added.length;           // сколько A-записей сейчас «есть»
  for (const c of toDelete) {
    if (liveCount <= 1) break;                             // защита: не оставить домен без A-записи
    try { if (await dns.deleteA(c.id)) { removed.push(c.ip); liveCount--; } } catch {}
  }

  const finalIps = [...new Set([...current.map((c) => c.ip), ...added])].filter((ip) => !removed.includes(ip));
  if (added.length || removed.length) log(`[cluster-dns] A→ есть:[${finalIps.join(',')}] +[${added.join(',')}] -[${removed.join(',')}]`);
  return { added, removed, records: finalIps };
}
