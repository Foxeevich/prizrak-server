// link-preview.js — превью ссылок и картинок СЕРВЕРОМ (2.1.71, Fox 28.09).
//
// Раньше карточку ссылки собирало приложение ОТПРАВИТЕЛЯ: само ходило на чужой сайт за HTML и og:image.
// Fox: «если предпросмотр делает приложение само, а не сервер — это удар по безопасности: в ссылку могут
// подсунуть вредоносный контент». Теперь по ссылке ходит homeserver отправителя (`GET /link-preview?url=`),
// а приложение получает готовую карточку и, как и раньше, кладёт её ВНУТРЬ зашифрованного сообщения —
// получатель никуда не ходит. Прямые ссылки на картинки (…/x.jpg) тоже превьюятся: картинка скачивается,
// ДЕКОДИРУЕТСЯ и ПЕРЕКОДИРУЕТСЯ в маленький JPEG (≤ 320 px) чистыми JS-кодеками — клиенту уходят байты,
// которые сделал сервер, а не чужие.
//
// Защита: только http/https; хост резолвится заранее, приватные/локальные адреса (127/8, 10/8, 172.16/12,
// 192.168/16, 169.254/16, ::1, fc00::/7, fe80::/10, ::ffff:…) отвергаются, соединение идёт на ПРОВЕРЕННЫЙ
// адрес (lookup закреплён → DNS-rebinding не пройдёт); не больше 3 редиректов, каждый проверяется заново;
// лимиты: HTML ≤ 512 КиБ, картинка ≤ 8 МиБ и ≤ 40 Мпикс, 8 с на запрос, 15 с на всё; кэш ответов 10 минут;
// лимит на пользователя — 30 превью в минуту. Любая ошибка → просто нет превью.

import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import { isIP } from 'node:net';
import { parseHtmlMeta } from '../../client/src/link-preview.js';

// 2.1.72: кодеки — необязательные. Prizrak-Server app, собранный без `npm install` (нет jpeg-js/pngjs в
// node_modules), падал на старте с ERR_MODULE_NOT_FOUND. Теперь без кодеков сервер стартует, превью страниц
// работает, а картинки просто не превьюятся (карточка без эскиза) — в журнале одна строка-предупреждение.
let jpeg = null, PNG = null;
try { jpeg = (await import('jpeg-js')).default; } catch {}
try { ({ PNG } = await import('pngjs')); } catch {}
export const CODECS_OK = !!(jpeg && PNG);
if (!CODECS_OK) console.warn('[preview] нет jpeg-js/pngjs (npm install) — превью ссылок без картинок');

const REQ_MS = 8000, TOTAL_MS = 15000;
const MAX_HTML = 512 * 1024, MAX_IMG = 8 * 1024 * 1024, MAX_PIXELS = 40e6;
const THUMB = 320, JPEG_Q = 80;
const UA = 'Mozilla/5.0 (compatible; PrizrakBot/2.0; +https://prizrak.im)';
const CACHE_MS = 10 * 60e3, CACHE_MAX = 200;

const _cache = new Map(); // url → { at, value }
function cacheGet(u) { const e = _cache.get(u); if (!e) return undefined; if (Date.now() - e.at > CACHE_MS) { _cache.delete(u); return undefined; } return e.value; }
function cacheSet(u, value) { _cache.set(u, { at: Date.now(), value }); if (_cache.size > CACHE_MAX) { const k = _cache.keys().next().value; _cache.delete(k); } }

const _rate = new Map(); // userId → [timestamps]
export function rateOk(userId, limit = 30) {
  const now = Date.now(); const arr = (_rate.get(userId) || []).filter((t) => now - t < 60e3);
  if (arr.length >= limit) { _rate.set(userId, arr); return false; }
  arr.push(now); _rate.set(userId, arr); return true;
}

// ── Адреса ────────────────────────────────────────────────────────────────────────────────────────────────
export function isPrivateIp(ip) {
  const v = isIP(ip); if (!v) return true;
  if (v === 4) {
    const p = ip.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
    if (p[0] >= 224) return true; // multicast/reserved
    return false;
  }
  const s = ip.toLowerCase();
  if (s === '::' || s === '::1') return true;
  if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7));
  if (/^f[cd]/.test(s)) return true;      // fc00::/7
  if (/^fe[89ab]/.test(s)) return true;   // fe80::/10
  if (/^ff/.test(s)) return true;         // multicast
  return false;
}
const allowLocal = () => process.env.PRIZRAK_PREVIEW_ALLOW_LOCAL === '1'; // ТОЛЬКО для тестов (локальный сервер)
async function resolveSafe(host) {
  if (isIP(host)) { if (isPrivateIp(host) && !allowLocal()) throw new Error('private'); return { address: host, family: isIP(host) }; }
  if (!host.includes('.') || /^(localhost|.*\.local|.*\.internal|.*\.lan)$/i.test(host)) throw new Error('local');
  const list = await dns.promises.lookup(host, { all: true, verbatim: true });
  if (!list.length) throw new Error('nxdomain');
  for (const a of list) if (isPrivateIp(a.address) && !allowLocal()) throw new Error('private');
  return list[0];
}

// ── HTTP с лимитами и закреплённым адресом ────────────────────────────────────────────────────────────────
function fetchOnce(u, { maxBytes, accept, deadline, headers: extra, truncate }) {
  return new Promise(async (resolve, reject) => {
    let addr; try { addr = await resolveSafe(u.hostname); } catch (e) { return reject(e); }
    const mod = u.protocol === 'https:' ? https : http;
    const left = Math.max(1000, Math.min(REQ_MS, deadline - Date.now()));
    const req = mod.request(u, {
      method: 'GET',
      headers: { 'user-agent': UA, accept, 'accept-language': 'ru,en;q=0.8', ...(extra || {}) },
      // 2.1.79 (Fox 02.10: «плашка ютуба пустая, а в телеге название, описание и превью»): Node ≥ 20 зовёт lookup с
      // {all:true} (autoSelectFamily) и ждёт МАССИВ адресов — старый ответ (адрес, семейство) давал ERR_INVALID_IP_ADDRESS,
      // и на серверах с Node 20/22 НИ ОДНО превью по имени хоста не собиралось (тесты ходили по IP — lookup не вызывался).
      lookup: (h, o, cb) => (o && o.all) ? cb(null, [{ address: addr.address, family: addr.family }]) : cb(null, addr.address, addr.family),
      timeout: left,
    }, (res) => {
      const st = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(st)) { res.resume(); return resolve({ redirect: res.headers.location || '', status: st }); }
      if (st !== 200) { res.resume(); return reject(new Error('http ' + st)); }
      const ctype = String(res.headers['content-type'] || '').toLowerCase();
      const len = Number(res.headers['content-length'] || 0);
      if (len && len > maxBytes && !truncate) { req.destroy(); return reject(new Error('too big')); }
      const chunks = []; let size = 0, done = false;
      res.on('data', (c) => {
        if (done) return;
        size += c.length;
        if (size > maxBytes) {
          if (!truncate) { req.destroy(); return reject(new Error('too big')); }
          chunks.push(c.subarray(0, c.length - (size - maxBytes))); done = true; req.destroy(); // начало страницы (мета в <head>) — хватит
          return resolve({ body: Buffer.concat(chunks), ctype, url: u.toString() });
        }
        chunks.push(c);
      });
      res.on('end', () => { if (!done) resolve({ body: Buffer.concat(chunks), ctype, url: u.toString() }); });
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    req.end();
  });
}
async function fetchLimited(url, opts) {
  let u = new URL(url); const deadline = opts.deadline || (Date.now() + TOTAL_MS);
  for (let hop = 0; hop < 4; hop++) {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
    if (Date.now() > deadline) throw new Error('timeout');
    const r = await fetchOnce(u, { ...opts, deadline });
    if (r.redirect !== undefined) { if (!r.redirect) throw new Error('bad redirect'); u = new URL(r.redirect, u); continue; }
    return r;
  }
  throw new Error('too many redirects');
}

// ── Картинки: заголовки, декодирование, уменьшение, JPEG ──────────────────────────────────────────────────
export function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'gif';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}
/** Размер без полного декодирования (JPEG SOFn / PNG IHDR) — чтобы не декодировать гигантское. */
export function imageDims(buf, kind) {
  try {
    if (kind === 'png') return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (kind === 'jpeg') {
      let i = 2;
      while (i < buf.length - 9) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
        const len = buf.readUInt16BE(i + 2);
        if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
        i += 2 + len;
      }
    }
  } catch {}
  return null;
}
function decodeImage(buf, kind) {
  if (kind === 'jpeg') { const d = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 320, maxResolutionInMP: 40, formatAsRGBA: true }); return { w: d.width, h: d.height, data: d.data }; }
  if (kind === 'png') { const p = PNG.sync.read(buf); return { w: p.width, h: p.height, data: p.data }; }
  return null;
}
/** Уменьшение с усреднением по площади (box filter): аккуратно и без зависимостей. RGBA → RGBA. */
function downscale(img, maxSide) {
  const { w, h, data } = img;
  const k = Math.max(w, h) <= maxSide ? 1 : Math.max(w, h) / maxSide;
  if (k === 1) return img;
  const W = Math.max(1, Math.round(w / k)), H = Math.max(1, Math.round(h / k));
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor(y * k), y1 = Math.min(h, Math.max(y0 + 1, Math.floor((y + 1) * k)));
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor(x * k), x1 = Math.min(w, Math.max(x0 + 1, Math.floor((x + 1) * k)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) { let i = (yy * w + x0) * 4; for (let xx = x0; xx < x1; xx++, i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; a += data[i + 3]; n++; } }
      const o = (y * W + x) * 4; out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return { w: W, h: H, data: out };
}
/** Прозрачность → белый фон (JPEG альфы не имеет). */
function flatten(img) {
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) { const a = d[i + 3] / 255; if (a < 1) { d[i] = d[i] * a + 255 * (1 - a); d[i + 1] = d[i + 1] * a + 255 * (1 - a); d[i + 2] = d[i + 2] * a + 255 * (1 - a); d[i + 3] = 255; } }
  return img;
}
/** Байты чужой картинки → безопасный JPEG-эскиз {mime, data(base64), w, h} (w/h — исходные) или null. */
export function safeThumb(buf, { maxSide = THUMB } = {}) {
  const kind = sniffImage(buf); if (!kind) return null;
  if (kind !== 'jpeg' && kind !== 'png' || !CODECS_OK) return { unsupported: kind };
  const dims = imageDims(buf, kind); if (dims && dims.w * dims.h > MAX_PIXELS) return null;
  let img; try { img = decodeImage(buf, kind); } catch { return null; }
  if (!img || !img.w || !img.h) return null;
  const small = flatten(downscale(img, maxSide));
  const enc = jpeg.encode({ width: small.w, height: small.h, data: Buffer.from(small.data.buffer, small.data.byteOffset, small.data.byteLength) }, JPEG_Q);
  return { mime: 'image/jpeg', data: Buffer.from(enc.data).toString('base64'), w: img.w, h: img.h, tw: small.w, th: small.h };
}

const IMG_EXT = /\.(jpe?g|png|gif|webp|bmp|avif|heic)(\?.*)?$/i;
function fileNameOf(u) { try { return decodeURIComponent(new URL(u).pathname.split('/').pop() || '') || 'image'; } catch { return 'image'; } }
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } }

/**
 * Главная точка: карточка по ссылке или null.
 *  - страница: {url, site, title, desc, image?}
 *  - картинка: {url, kind:'image', site, title: имя файла, desc: '1200×800 · JPEG', image:{mime,data,w,h}}
 */
/** id ролика YouTube из ссылки (watch?v=, youtu.be/, shorts/, embed/, live/; www/m/music) или null. */
export function youtubeId(raw) {
  let u; try { u = new URL(String(raw || '')); } catch { return null; }
  const h = u.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '');
  let id = null;
  if (h === 'youtu.be') id = u.pathname.split('/')[1] || null;
  else if (h === 'youtube.com' || h === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else { const m = u.pathname.match(/^\/(shorts|embed|live|v)\/([^/?#]+)/); if (m) id = m[2]; }
  }
  return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
}
// 2.1.78 (Fox 02.10: «хочу, чтобы ссылка на YouTube открывалась с плеером, как в Telegram»): для YouTube — карточка
// «видео» через oEmbed (страница YouTube для ботов часто отдаёт окно согласия без og-тегов) + обложка ролика.
async function youtubeCard(url, id, deadline) {
  const watch = 'https://www.youtube.com/watch?v=' + id;
  // Название и канал — oEmbed (отвечает и дата-центрам); описание — со страницы ролика, если YouTube её отдал
  // (из дата-центра бывает капча «sorry» — тогда описание = канал). Обе — параллельно, в общий срок.
  const [meta, page] = await Promise.all([
    fetchLimited('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent(watch), { maxBytes: 64 * 1024, accept: 'application/json', deadline })
      .then((r) => JSON.parse(r.body.toString('utf8'))).catch(() => null),
    fetchLimited(watch, { maxBytes: 768 * 1024, truncate: true, accept: 'text/html', deadline: Math.min(deadline, Date.now() + 7000), headers: { cookie: 'SOCS=CAI; CONSENT=YES+' } })
      .then((r) => (/youtube\.com$/i.test(hostOf(r.url)) ? parseHtmlMeta(r.body.toString('utf8'), r.url) : null)).catch(() => null),
  ]);
  const pTitle = page && page.title && !/^\s*-?\s*YouTube\s*$/i.test(page.title) ? page.title.replace(/\s+-\s+YouTube\s*$/i, '') : '';
  const title = (meta && meta.title) || pTitle || 'YouTube';
  const author = (meta && meta.author_name) || '';
  const about = page && page.desc && !/^Enjoy the videos and music you love/i.test(page.desc) ? String(page.desc).trim() : '';
  const out = { url, site: 'YouTube', title, desc: about || author, author, kind: 'video', provider: 'youtube', videoId: id };
  if (CODECS_OK && Date.now() < deadline) {
    const thumbs = ['https://i.ytimg.com/vi/' + id + '/hqdefault.jpg', meta && meta.thumbnail_url, 'https://img.youtube.com/vi/' + id + '/hqdefault.jpg', 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg'];
    for (const thumb of [...new Set(thumbs.filter(Boolean))]) {
      if (Date.now() >= deadline) break;
      try { const ir = await fetchLimited(thumb, { maxBytes: MAX_IMG, accept: 'image/*', deadline }); const th = safeThumb(ir.body); if (th && th.data) { out.image = { mime: th.mime, data: th.data, w: th.w, h: th.h }; break; } } catch {}
    }
  }
  return out;
}
export async function buildPreview(rawUrl) {
  let url; try { url = new URL(String(rawUrl || '')).toString(); } catch { return null; }
  const hit = cacheGet(url); if (hit !== undefined) return hit;
  const deadline = Date.now() + TOTAL_MS;
  let out = null;
  const yt = youtubeId(url);
  if (yt) {
    try { out = await youtubeCard(url, yt, deadline); } catch { out = { url, site: 'YouTube', title: 'YouTube', desc: '', kind: 'video', provider: 'youtube', videoId: yt }; }
    if (out.title !== 'YouTube' || out.image) cacheSet(url, out); // пустую карточку (YouTube не ответил) не кешируем — следующая попытка соберёт
    return out;
  }
  try {
    const r = await fetchLimited(url, { maxBytes: MAX_IMG, accept: 'text/html,image/*;q=0.9,*/*;q=0.5', deadline });
    const ctype = r.ctype.split(';')[0].trim();
    if (ctype.startsWith('image/') || (!ctype.includes('html') && sniffImage(r.body))) {
      out = imageCard(r);
    } else if (ctype.includes('html') || ctype.includes('xml')) {
      const html = r.body.toString('utf8', 0, Math.min(r.body.length, MAX_HTML));
      const m = parseHtmlMeta(html, r.url);
      if (m) {
        out = { url: m.url, site: m.site, title: m.title, desc: m.desc };
        if (m.imageUrl && CODECS_OK && Date.now() < deadline) {
          try {
            const ir = await fetchLimited(m.imageUrl, { maxBytes: MAX_IMG, accept: 'image/*', deadline });
            const th = safeThumb(ir.body); if (th && th.data) out.image = { mime: th.mime, data: th.data, w: th.w, h: th.h };
          } catch {}
        }
      }
    }
  } catch (e) { out = null; if (process.env.PRIZRAK_PREVIEW_DEBUG) console.warn('[preview]', url, e && e.message); }
  cacheSet(url, out);
  return out;
}
function imageCard(r) {
  const th = safeThumb(r.body);
  const name = fileNameOf(r.url), host = hostOf(r.url);
  const kindName = { jpeg: 'JPEG', png: 'PNG', gif: 'GIF', webp: 'WebP' }[sniffImage(r.body)] || 'картинка';
  const sizeKb = Math.round(r.body.length / 1024);
  if (!th) return null;
  if (th.unsupported) return { url: r.url, kind: 'image', site: host, title: name, desc: `${kindName} · ${sizeKb} КБ`, nothumb: th.unsupported }; // gif/webp: карточка без картинки
  return { url: r.url, kind: 'image', site: host, title: name, desc: `${th.w}×${th.h} · ${kindName} · ${sizeKb} КБ`, image: { mime: th.mime, data: th.data, w: th.w, h: th.h } };
}
