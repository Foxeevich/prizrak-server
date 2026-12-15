// bootstrap.js — волна 3 (26.09.2026): подписанный конфиг точек входа (цензуроустойчивость).
//
// Проблема: адреса зеркал обновлений, Банка и публичных зеркал Drive зашиты в клиент; если домен заблокируют,
// новый адрес можно сообщить только новым релизом — который взять негде. Решение: маленький JSON-документ,
// ПОДПИСАННЫЙ ключом мейнтейнера (тем же, что манифесты релизов), со сроком годности, который клиент раз в
// несколько часов ищет сразу в нескольких местах, никак не связанных с нашими доменами:
//   • DNS-over-HTTPS TXT-запись (dns.google, cloudflare-dns.com) — резолверы Google/Cloudflare редко блокируют
//     целиком, а TXT `_prizrak-cfg.prizrak.im` можно обновить за минуты без правки серверов;
//   • HTTPS `<зеркало>/api/bootstrap.json` на каждом зеркале обновлений (download / ru / world).
// Попытки стартуют «лесенкой» каждые 800 мс без отмены предыдущих: медленный источник не задерживает быстрый,
// а первый ВЕРНЫЙ (подпись, срок, не старее уже сохранённого) документ побеждает. Часы клиента могут врать —
// срок проверяем по заголовку `Date` ответа, если он расходится с локальными часами больше чем на минуту.
//
// Документ: { kind: 'bootstrap', v: 1, at: <unix c>, exp: <unix c>, update?: {main, ru, world}, bank?: {direct, ru},
//             mirrors?: [url…], note?, sig }. Подпись: scripts/bootstrap-sign.mjs. Чистые функции — тесты в test/.
import { verifyDoc } from './update-trust.js';

export const BOOTSTRAP_DNS_NAME = '_prizrak-cfg.prizrak.im';
export const DOH_RESOLVERS = ['https://dns.google/resolve', 'https://cloudflare-dns.com/dns-query'];

/** Источники в порядке запуска: сначала DoH (не наши домены), потом зеркала. */
export function bootstrapSources(bases = [], name = BOOTSTRAP_DNS_NAME) {
  const out = DOH_RESOLVERS.map((r) => ({ kind: 'doh', url: `${r}?name=${encodeURIComponent(name)}&type=TXT` }));
  for (const b of bases) { const u = String(b || '').replace(/\/+$/, ''); if (u) out.push({ kind: 'https', url: `${u}/api/bootstrap.json` }); }
  return out;
}

// base64url без зависимостей от atob/btoa/Buffer (Hermes/Node/браузер — везде одинаково).
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const b64uToBytes = (s) => {
  const t = String(s).replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, ''); const out = []; let bits = 0, acc = 0;
  for (const ch of t) { const v = B64.indexOf(ch); if (v < 0) throw new Error('base64'); acc = (acc << 6) | v; bits += 6; if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); } }
  return new Uint8Array(out);
};
export const bytesToB64u = (u8) => {
  let out = ''; let i = 0;
  for (; i + 2 < u8.length; i += 3) { const n = (u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2]; out += B64[n >> 18] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]; }
  if (i < u8.length) { const n = (u8[i] << 16) | ((u8[i + 1] || 0) << 8); out += B64[n >> 18] + B64[(n >> 12) & 63] + (i + 1 < u8.length ? B64[(n >> 6) & 63] : ''); }
  return out.replace(/\+/g, '-').replace(/\//g, '_');
};

/** JSON → base64url-строка для TXT (и разбивка на куски ≤ 255 символов, как требует DNS). */
export function encodeTxt(doc) { const s = bytesToB64u(new TextEncoder().encode(JSON.stringify(doc))); const parts = []; for (let i = 0; i < s.length; i += 255) parts.push(s.slice(i, i + 255)); return { text: s, parts }; }
/** Ответ DoH (JSON) → документ (или null). Кавычки вокруг кусков TXT убираем, куски склеиваем. */
export function parseDohTxt(json) {
  try {
    const ans = (json && json.Answer) || [];
    for (const a of ans) {
      if (a.type !== 16 && String(a.type) !== 'TXT') continue;
      const raw = String(a.data || ''); const q = raw.match(/"([^"]*)"/g);
      const joined = q ? q.map((x) => x.slice(1, -1)).join('') : raw.trim();
      const doc = decodeTxt(joined); if (doc) return doc;
    }
  } catch {}
  return null;
}
export function decodeTxt(s) { try { const t = String(s || '').replace(/\s+/g, ''); if (!t) return null; return JSON.parse(new TextDecoder().decode(b64uToBytes(t))); } catch { return null; } }

/** Проверка документа: подпись, тип, срок (по «правильному» времени), не старее уже сохранённого. */
export function verifyBootstrap(doc, pubs, { now = Date.now() / 1000, prevAt = 0 } = {}) {
  if (!doc || doc.kind !== 'bootstrap' || typeof doc.at !== 'number' || typeof doc.exp !== 'number') return { ok: false, why: 'shape' };
  if (!verifyDoc(doc, pubs)) return { ok: false, why: 'sig' };
  if (doc.exp < now) return { ok: false, why: 'expired' };
  if (doc.at > now + 86400) return { ok: false, why: 'future' };
  if (prevAt && doc.at < prevAt) return { ok: false, why: 'older' };
  return { ok: true };
}
/** Расхождение часов по заголовку Date (секунды; + значит локальные часы отстают). null — заголовка нет/мусор. */
export function clockSkew(dateHeader, nowMs = Date.now()) { const t = Date.parse(String(dateHeader || '')); return Number.isFinite(t) ? Math.round((t - nowMs) / 1000) : null; }

/**
 * Найти верный конфиг: лесенка попыток каждые staggerMs, первый верный побеждает, остальные не отменяются
 * (их результат просто игнорируется). Возвращает { doc, source, skew } или null.
 */
export function fetchBootstrap({ fetch: f = globalThis.fetch, sources, pubs, prevAt = 0, staggerMs = 800, timeoutMs = 8000, now = () => Date.now() } = {}) {
  return new Promise((resolve) => {
    let done = false, pending = sources.length; const timers = [];
    const finish = (v) => { if (done) return; done = true; for (const t of timers) clearTimeout(t); resolve(v); };
    if (!pending) return finish(null);
    const attempt = async (src) => {
      try {
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null; const to = setTimeout(() => { try { ctrl && ctrl.abort(); } catch {} }, timeoutMs);
        let r; try { r = await f(src.url, { headers: src.kind === 'doh' ? { accept: 'application/dns-json' } : { 'cache-control': 'no-cache' }, signal: ctrl ? ctrl.signal : undefined }); } finally { clearTimeout(to); }
        if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
        const json = await r.json(); const doc = src.kind === 'doh' ? parseDohTxt(json) : json;
        const skew = clockSkew(r.headers && typeof r.headers.get === 'function' ? r.headers.get('date') : null, now());
        const nowSec = now() / 1000 + (skew != null && Math.abs(skew) > 60 ? skew : 0);
        const v = verifyBootstrap(doc, pubs, { now: nowSec, prevAt });
        if (v.ok) return finish({ doc, source: src.url, skew });
      } catch {}
      if (--pending <= 0) finish(null);
    };
    sources.forEach((src, i) => { timers.push(setTimeout(() => { if (!done) attempt(src); else if (--pending <= 0) finish(null); }, i * staggerMs)); });
  });
}

/** Применить конфиг к живым таблицам адресов (мутируем объекты, на которые ссылаются модули). */
export function applyBootstrap(doc, { updateBases, bankBases, setMirrors } = {}) {
  const changed = [];
  const ok = (u) => /^https:\/\/[^\s/]+(\/[^\s]*)?$/.test(String(u || ''));
  if (doc && doc.update && updateBases) for (const k of ['main', 'ru', 'world']) if (ok(doc.update[k]) && updateBases[k] !== doc.update[k]) { updateBases[k] = doc.update[k]; changed.push('update.' + k); }
  if (doc && doc.bank && bankBases) for (const k of ['direct', 'ru']) if (ok(doc.bank[k]) && bankBases[k] !== doc.bank[k]) { bankBases[k] = doc.bank[k]; changed.push('bank.' + k); }
  if (doc && Array.isArray(doc.mirrors) && setMirrors) { const m = doc.mirrors.filter(ok); if (m.length) { setMirrors(m); changed.push('mirrors'); } }
  return changed;
}
