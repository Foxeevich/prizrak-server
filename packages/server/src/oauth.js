// oauth.js — «Войти через Призрак» (OAuth 2.0 / OpenID Connect), 2.1.68. Дизайн: claude/Prizrak-oauth-design.md.
//
// Один провайдер — prizrak.im (cfg.oauthProvider: true). Сайты знают issuer https://prizrak.im; человек вводит адрес
// (имя:сервер) или сканирует QR, provider спрашивает ДОМАШНИЙ сервер человека по федерации, тот — его устройства
// («Разрешить вход на forum.example.com?» + сверка чисел). Пароль Призрака в браузере не вводится никогда.
// Остальные серверы — «домашние»: принимают запрос входа, отдают его приложениям, пересылают ответ provider'у
// (подписанный федерацией + home_assertion), пересылают регистрацию сайтов и список «Входы на сайты».
//
// Хранилище — таблица oauth(kind,id,owner,data): client (сайт), req (запрос входа на provider), code, atok, rtok,
// grant (что отдано сайту), pend (запрос входа у домашнего сервера, ждёт ответа человека).
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign as cSign, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const rnd = (n = 32) => b64u(randomBytes(n));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const UID_RE = /^[a-z0-9._-]{1,64}:[a-z0-9.-]{1,253}(?::\d{1,5})?$/i;
export const OAUTH_REQ_TTL = 2 * 60e3;   // запрос входа живёт 2 минуты
const CODE_TTL = 60e3, ACCESS_TTL = 3600e3, IDT_TTL = 600e3;
const MAX_SITES = 10;

function loadKeys(file) {
  try { if (existsSync(file)) { const d = JSON.parse(readFileSync(file, 'utf8')); if (d.rsa && d.ec) return d; } } catch {}
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const d = { rsa: { kid: 'rs-' + rnd(6), pem: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }) }, ec: { kid: 'es-' + rnd(6), pem: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }) }, at: Date.now() };
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(d), { mode: 0o600 }); } catch {}
  return d;
}
function jwt(header, payload, keyPem, alg) {
  const h = b64u(JSON.stringify(header)), p = b64u(JSON.stringify(payload)); const data = Buffer.from(h + '.' + p);
  const key = createPrivateKey(keyPem);
  const sig = alg === 'ES256' ? cSign('sha256', data, { key, dsaEncoding: 'ieee-p1363' }) : cSign('RSA-SHA256', data, key);
  return h + '.' + p + '.' + b64u(sig);
}
// Разрешённый адрес возврата: https на домене сайта (или его поддомене); http://localhost|127.0.0.1 — тестовый.
export function redirectOk(uri, siteDomain) {
  let u; try { u = new URL(String(uri)); } catch { return false; }
  if (u.hash) return false;
  if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) return 'test';
  if (u.protocol !== 'https:') return false;
  const d = String(siteDomain || '').toLowerCase();
  return u.hostname === d || u.hostname.endsWith('.' + d);
}
const cleanDomain = (v) => String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9-]{1,63}\.)+[a-z0-9-]{2,63}$|^localhost$/;

export function createOAuth(d) {
  const { cfg, domain, store, keyFile, signFed, fedFromOk, resolveBaseUrl, isLocal, domainOf, recipientGone, profileOf, notifyLogin, isAdminUser, privacyOf, log = () => {} } = d;
  const isProvider = !!cfg.oauthProvider;
  const providerDomain = isProvider ? domain : String(cfg.oauthProviderDomain || 'prizrak.im').toLowerCase();
  const issuer = String(cfg.oauthIssuer || (isProvider ? `https://${domain}` : `https://${providerDomain}`)).replace(/\/+$/, '');
  const keys = isProvider ? loadKeys(keyFile) : null;
  let qrSvg = null; import('../../client/src/qr.js').then((m) => { qrSvg = m.qrSvg; }).catch(() => {});
  const rate = new Map(); // ключ → [ts…] (антиспам запросов входа)
  const limited = (k, n, ms) => { const now = Date.now(); const a = (rate.get(k) || []).filter((t) => now - t < ms); a.push(now); rate.set(k, a); return a.length > n; };

  // ─────────────────── provider: сайты ───────────────────
  function sitePublic(c, withOwner = true) { return { client_id: c.id, name: c.name, domain: c.domain, redirect_uris: c.redirects || [], logo: c.logo || null, public: !!c.public, blocked: !!c.blocked, test: !!c.test, logins: c.logins || 0, createdAt: c.createdAt || c._at, ...(withOwner ? { owner: c._owner } : {}) }; }
  function sitesOp(user, b) {
    const op = String(b.op || 'list');
    if (op === 'list') return { status: 200, data: { sites: store.oauthList('client', user).map((c) => sitePublic(c)), issuer } };
    const id = typeof b.client_id === 'string' ? b.client_id : null;
    const own = id ? store.oauthGet('client', id) : null;
    if (op !== 'create' && (!own || own._owner !== user)) return { status: 404, data: { error: 'Нет такого сайта' } };
    if (op === 'delete') { store.oauthDel('client', id); for (const t of store.oauthList('rtok')) if (t.client_id === id) store.oauthDel('rtok', t.id); return { status: 200, data: { ok: true } }; }
    if (op === 'rotate') { const secret = rnd(32); store.oauthPut('client', id, { ...own, secretHash: sha(secret) }, user); return { status: 200, data: { ok: true, client_id: id, client_secret: secret } }; }
    // create / update
    const name = String(b.name || '').trim().slice(0, 80); const dom = cleanDomain(b.domain);
    if (!name) return { status: 400, data: { error: 'Укажите название сайта' } };
    if (!DOMAIN_RE.test(dom)) return { status: 400, data: { error: 'Укажите домен сайта, например forum.example.com' } };
    const redirects = [...new Set((Array.isArray(b.redirect_uris) ? b.redirect_uris : String(b.redirect_uris || '').split(/[\s,]+/)).map((x) => String(x).trim()).filter(Boolean))].slice(0, 10);
    if (!redirects.length) return { status: 400, data: { error: 'Нужен хотя бы один адрес возврата (redirect URI)' } };
    let test = false;
    for (const r of redirects) { const ok = redirectOk(r, dom); if (!ok) return { status: 400, data: { error: `Адрес возврата ${r}: только https на домене ${dom} (или http://localhost для проверки)` } }; if (ok === 'test') test = true; }
    const logo = typeof b.logo === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(b.logo) && b.logo.length < 200000 ? b.logo : null;
    if (op === 'create') {
      if (store.oauthList('client', user).length >= MAX_SITES) return { status: 409, data: { error: `Не больше ${MAX_SITES} сайтов на одного пользователя` } };
      const cid = 'pz_' + rnd(12); const pub = !!b.public; const secret = pub ? null : rnd(32);
      store.oauthPut('client', cid, { name, domain: dom, redirects, logo, public: pub, test, secretHash: secret ? sha(secret) : null, createdAt: Date.now(), logins: 0 }, user);
      log(`сайт для входа ${dom} (${cid}) зарегистрировал ${user}`);
      return { status: 200, data: { ok: true, ...sitePublic({ ...store.oauthGet('client', cid), id: cid }), client_secret: secret, issuer } };
    }
    store.oauthPut('client', id, { ...own, name, domain: dom, redirects, logo: logo || own.logo || null, test }, user);
    return { status: 200, data: { ok: true, ...sitePublic({ ...store.oauthGet('client', id), id }) } };
  }
  function grantsOp(user, b) {
    const op = String(b.op || 'list');
    if (op === 'list') return { status: 200, data: { grants: store.oauthList('grant', user).map((g) => { const c = store.oauthGet('client', g.client_id); return { client_id: g.client_id, name: c ? c.name : '—', domain: c ? c.domain : '', profile: !!g.profile, scopes: g.scopes || [], firstAt: g.firstAt, lastAt: g.lastAt, count: g.count || 0, blocked: !!(c && c.blocked) }; }) } };
    if (op === 'revoke') {
      const cid = String(b.client_id || ''); store.oauthDel('grant', user + '|' + cid);
      let n = 0; for (const t of store.oauthList('rtok', user)) if (t.client_id === cid) { store.oauthDel('rtok', t.id); n++; }
      for (const t of store.oauthList('atok', user)) if (t.client_id === cid) store.oauthDel('atok', t.id);
      return { status: 200, data: { ok: true, revokedTokens: n } };
    }
    return { status: 400, data: { error: 'Неизвестная операция' } };
  }

  // ─────────────────── provider: запрос входа ───────────────────
  function newReq(q, client) {
    const id = rnd(18); const r = { client_id: client.id, redirect_uri: q.redirect_uri, scope: q.scope, state: q.state || null, nonce: q.nonce || null, cc: q.code_challenge || null, ccm: q.code_challenge_method || null, status: 'new', expiresAt: Date.now() + OAUTH_REQ_TTL, qrNonce: rnd(9) };
    store.oauthPut('req', id, r); return id;
  }
  function pickOptions(num) { const s = new Set([num]); while (s.size < 3) s.add(10 + Math.floor(Math.random() * 90)); return [...s].sort(() => Math.random() - 0.5); }
  function clientCard(c) { return { client_id: c.id, name: c.name, domain: c.domain, owner: c._owner, logo: c.logo || null, test: !!c.test }; }
  async function dispatchLogin(reqId, r, user, viaQr = false) {
    const c = store.oauthGet('client', r.client_id); if (!c) return { error: 'Сайт не найден' };
    const ev = { reqId, provider: domain, user, client: clientCard({ ...c, id: r.client_id }), scopes: String(r.scope || 'openid').split(/\s+/).filter(Boolean), options: viaQr ? [r.num] : r.options, expiresAt: r.expiresAt, qr: !!viaQr };
    if (isLocal(user)) return receiveLoginRequest(ev);
    const fp = '/_prizrak/federation/v1/oauth-login-request';
    try {
      const base = await resolveBaseUrl(domainOf(user));
      const res = await fetch(base + fp, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': domain }, body: JSON.stringify(signFed(domainOf(user), fp, ev)), signal: AbortSignal.timeout(10000) });
      const dd = await res.json().catch(() => ({}));
      if (!res.ok) return { error: dd.error || 'Сервер пользователя отказал', code: dd.code };
      return { ok: true };
    } catch { return { error: 'Сервер пользователя недоступен — попробуйте позже' }; }
  }
  async function startLogin(reqId, userIn, ip) {
    const r = store.oauthGet('req', reqId); if (!r || r.expiresAt < Date.now()) return { status: 410, data: { error: 'Запрос устарел — начните вход на сайте заново' } };
    if (r.status !== 'new') return { status: 409, data: { error: 'Запрос уже отправлен' } };
    let user = String(userIn || '').trim().toLowerCase(); if (!user.includes(':') && (user.match(/@/g) || []).length === 1) user = user.replace('@', ':');
    if (!UID_RE.test(user)) return { status: 400, data: { error: 'Введите адрес в Призраке: имя:сервер' } };
    if (limited('ip:' + ip, 20, 60e3) || limited('u:' + user, 5, 60e3)) return { status: 429, data: { error: 'Слишком много попыток — подождите минуту' } };
    const num = 10 + Math.floor(Math.random() * 90);
    const nr = { ...r, user, num, options: pickOptions(num), status: 'sent' }; store.oauthPut('req', reqId, nr);
    const dres = await dispatchLogin(reqId, nr, user);
    if (dres.error) { store.oauthPut('req', reqId, { ...nr, status: 'failed', reason: dres.error }); return { status: dres.code === 'no-such-user' ? 404 : 502, data: { error: dres.error } }; }
    return { status: 200, data: { ok: true, num } };
  }
  // QR: человек отсканировал код со страницы — привязываем запрос к нему (он сам подтверждает в приложении).
  function claimQr(reqId, nonce, user) {
    const r = store.oauthGet('req', reqId);
    if (!r || r.expiresAt < Date.now()) return { status: 410, data: { error: 'Код устарел — обновите страницу входа' } };
    if (!nonce || nonce !== r.qrNonce) return { status: 403, data: { error: 'Неверный код' } };
    if (r.status !== 'new') return { status: 409, data: { error: 'Этот код уже использован' } };
    const num = 10 + Math.floor(Math.random() * 90);
    const nr = { ...r, user, num, options: [num], status: 'sent', viaQr: true }; store.oauthPut('req', reqId, nr);
    const c = store.oauthGet('client', r.client_id);
    return { status: 200, data: { reqId, provider: domain, user, client: clientCard({ ...c, id: r.client_id }), scopes: String(r.scope || 'openid').split(/\s+/).filter(Boolean), options: [num], expiresAt: r.expiresAt, qr: true } };
  }
  function acceptResult(b) {
    const r = store.oauthGet('req', b.reqId);
    if (!r || r.status !== 'sent') return { status: 409, data: { error: 'Запрос уже закрыт или не найден' } };
    if (r.expiresAt < Date.now()) { store.oauthPut('req', b.reqId, { ...r, status: 'expired' }); return { status: 410, data: { error: 'Время на подтверждение вышло' } }; }
    if (r.user !== b.user) return { status: 403, data: { error: 'Этот запрос не для вас' } };
    if (!b.allow) { store.oauthPut('req', b.reqId, { ...r, status: 'denied', reason: 'Вход отклонён в приложении' }); return { status: 200, data: { ok: true, denied: true } }; }
    if (Number(b.choice) !== r.num) { store.oauthPut('req', b.reqId, { ...r, status: 'denied', reason: 'Выбрано не то число — вход отменён. Начните заново.' }); return { status: 400, data: { error: 'Не то число — вход отменён', code: 'wrong-number' } }; }
    const prof = b.profile && typeof b.profile === 'object' ? { name: String(b.profile.name || '').slice(0, 80) || null, picture: typeof b.profile.picture === 'string' && b.profile.picture.length < 300000 ? b.profile.picture : null } : null;
    store.oauthPut('req', b.reqId, { ...r, status: 'approved', profile: prof, assertion: typeof b.assertion === 'string' ? b.assertion.slice(0, 4000) : null, remember: !!b.remember });
    return { status: 200, data: { ok: true } };
  }
  function issueCode(reqId, r) {
    if (r.code) return r.code;
    const code = rnd(24);
    store.oauthPut('code', code, { client_id: r.client_id, redirect_uri: r.redirect_uri, user: r.user, scope: r.scope, nonce: r.nonce, cc: r.cc, ccm: r.ccm, profile: r.profile || null, assertion: r.assertion || null, exp: Date.now() + CODE_TTL, authTime: Math.floor(Date.now() / 1000) });
    store.oauthPut('req', reqId, { ...r, code, status: 'done' });
    // «Входы на сайты»: что отдано этому сайту
    const gk = r.user + '|' + r.client_id; const g = store.oauthGet('grant', gk) || {};
    store.oauthPut('grant', gk, { client_id: r.client_id, scopes: String(r.scope || '').split(/\s+/).filter(Boolean), profile: !!r.profile, firstAt: g.firstAt || Date.now(), lastAt: Date.now(), count: (g.count || 0) + 1 }, r.user);
    const c = store.oauthGet('client', r.client_id); if (c) store.oauthPut('client', r.client_id, { ...c, logins: (c.logins || 0) + 1, lastLoginAt: Date.now() }, c._owner);
    return code;
  }
  function redirectWith(uri, params) { const u = new URL(uri); for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v); return u.toString(); }

  // ─────────────────── домашний сервер (у каждого) ───────────────────
  function receiveLoginRequest(ev) {
    const user = ev.user;
    if (!isLocal(user)) return { error: 'Не наш пользователь' };
    const g = recipientGone(user); if (g) return { error: g === 'no-such-user' ? 'Такого пользователя нет' : 'Аккаунт удалён', code: g };
    const pv = privacyOf(user) || {}; if (pv.oauthLogin === false) return { error: 'Пользователь запретил вход на сайты через Призрак' };
    if (limited('pend:' + user, 10, 60e3)) return { error: 'Слишком много запросов входа — подождите минуту' };
    const rec = { reqId: String(ev.reqId), provider: String(ev.provider), client: ev.client || {}, scopes: Array.isArray(ev.scopes) ? ev.scopes.slice(0, 10) : [], options: Array.isArray(ev.options) ? ev.options.slice(0, 3).map(Number) : [], expiresAt: Number(ev.expiresAt) || Date.now() + OAUTH_REQ_TTL, qr: !!ev.qr };
    store.oauthPut('pend', rec.provider + '|' + rec.reqId, rec, user);
    notifyLogin(user, { type: 'oauth-login', ...rec });
    return { ok: true };
  }
  function pendingOf(user) { const now = Date.now(); return store.oauthList('pend', user).filter((x) => x.expiresAt > now).map((x) => { const o = { ...x }; delete o._owner; delete o._at; delete o.id; return o; }); }
  async function answer(user, b) {
    const key = String(b.provider || '') + '|' + String(b.reqId || '');
    const p = store.oauthGet('pend', key); if (!p || p._owner !== user) return { status: 404, data: { error: 'Запрос не найден или устарел' } };
    store.oauthDel('pend', key);
    if (p.expiresAt < Date.now()) return { status: 410, data: { error: 'Время на подтверждение вышло' } };
    let profile = null;
    if (b.allow && b.profile) { const pr = profileOf(user) || {}; profile = { name: pr.displayName || user.split(':')[0], picture: pr.avatar && pr.avatar.data && pr.avatar.mime ? `data:${pr.avatar.mime};base64,${pr.avatar.data}` : null }; }
    const assertion = b.allow ? b64u(JSON.stringify(signFed(p.provider, '/oauth/home-assertion', { sub: user, client_id: p.client && p.client.client_id, nonce: p.reqId, iat: Math.floor(Date.now() / 1000) }))) : null;
    const msg = { reqId: p.reqId, user, from: user, allow: !!b.allow, choice: Number(b.choice) || 0, profile, remember: !!b.remember, assertion };
    if (p.provider === domain && isProvider) return acceptResult(msg);
    const fp = '/_prizrak/federation/v1/oauth-login-result';
    try {
      const base = await resolveBaseUrl(p.provider);
      const res = await fetch(base + fp, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': domain }, body: JSON.stringify(signFed(p.provider, fp, msg)), signal: AbortSignal.timeout(10000) });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    } catch { return { status: 502, data: { error: 'Сервер входа недоступен — попробуйте позже' } }; }
  }
  // Пересылка на provider (регистрация сайтов, «Входы на сайты», QR) от имени пользователя этого сервера.
  async function toProvider(fp, payload) {
    try {
      const base = await resolveBaseUrl(providerDomain);
      const res = await fetch(base + fp, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': domain }, body: JSON.stringify(signFed(providerDomain, fp, payload)), signal: AbortSignal.timeout(15000) });
      return { status: res.status, data: await res.json().catch(() => ({})) };
    } catch { return { status: 502, data: { error: `Сервер входа ${providerDomain} недоступен — попробуйте позже` } }; }
  }

  // ─────────────────── страница входа ───────────────────
  function page(res, code, title, inner, extraHead = '') {
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'", 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' });
    res.end(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>${extraHead}<style>
      :root{color-scheme:dark light}body{margin:0;font:15px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;background:#0e1621;color:#e9edf1;display:flex;min-height:100vh;align-items:center;justify-content:center}
      .card{width:min(420px,calc(100vw - 32px));background:#17212b;border-radius:18px;padding:24px;box-shadow:0 10px 40px #0006}
      h1{font-size:19px;margin:0 0 6px}.site{color:#7d8e9e;font-size:13px;margin-bottom:14px}.site b{color:#e9edf1}
      input{width:100%;box-sizing:border-box;padding:11px 12px;border-radius:10px;border:1px solid #2b3a4a;background:#1d2733;color:#e9edf1;font-size:15px}
      button{margin-top:12px;width:100%;padding:11px;border:0;border-radius:10px;background:#3390ec;color:#fff;font-size:15px;font-weight:600;cursor:pointer}
      .num{font-size:44px;font-weight:800;letter-spacing:4px;text-align:center;margin:10px 0}.hint{color:#7d8e9e;font-size:12.5px;margin-top:10px}
      .err{color:#ff8a80;margin-top:10px;font-size:13px}.qr{background:#fff;border-radius:12px;padding:8px;width:170px;margin:14px auto 4px}.qr svg{display:block;width:100%;height:auto}
      .or{text-align:center;color:#7d8e9e;font-size:12px;margin-top:12px}.logo{width:40px;height:40px;border-radius:10px;float:right}
    </style></head><body><div class="card">${inner}</div></body></html>`);
  }
  function authorizePage(res, reqId, c) {
    const qrText = `prizrak-login:${domain}:${reqId}:${store.oauthGet('req', reqId).qrNonce}`;
    const qr = qrSvg ? (() => { try { return qrSvg(qrText, { margin: 2 }); } catch { return ''; } })() : '';
    page(res, 200, 'Вход через Призрак', `${c.logo ? `<img class="logo" src="${esc(c.logo)}" alt="">` : ''}<h1>👻 Вход через Призрак</h1>
      <div class="site">Сайт <b>${esc(c.name)}</b> · ${esc(c.domain)}${c.test ? ' · тестовый' : ''}<br>владелец: ${esc(c._owner || '')}</div>
      <div id="s1"><input id="u" placeholder="ваш адрес: имя:сервер" autocomplete="username" autocapitalize="none" spellcheck="false">
      <button id="go">Продолжить</button>
      ${qr ? `<div class="or">или отсканируйте код в приложении Призрак (＋ → «Сканировать QR-код»)</div><div class="qr">${qr}</div>` : ''}
      <div class="hint">Пароль Призрака здесь не нужен: вход подтверждается в приложении на вашем телефоне или компьютере. Сайт узнает только ваш адрес (и имя с аватаром, если разрешите).</div></div>
      <div id="s2" style="display:none"><div class="hint">Откройте Призрак — на ваших устройствах запрос входа. Выберите там число:</div><div class="num" id="num"></div><div class="hint">Если запроса нет — проверьте, что приложение открыто и обновлено.</div></div>
      <div class="err" id="err"></div>
      <script>(function(){var R=${JSON.stringify(reqId)},E=document.getElementById('err'),polling=0;
        function poll(){fetch('/oauth/authorize/status?req='+encodeURIComponent(R)).then(function(r){return r.json()}).then(function(d){
          if(d.redirect){location.replace(d.redirect);return}
          if(d.status==='sent'&&d.qr){document.getElementById('s1').style.display='none';document.getElementById('s2').style.display='';document.getElementById('num').textContent='✓';}
          if(d.error){E.textContent=d.error;if(d.final)return}
          setTimeout(poll,1500)}).catch(function(){setTimeout(poll,3000)})}
        document.getElementById('go').onclick=function(){E.textContent='';var u=document.getElementById('u').value;
          fetch('/oauth/authorize/start',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({req:R,user:u})}).then(function(r){return r.json()}).then(function(d){
            if(d.error){E.textContent=d.error;return}document.getElementById('s1').style.display='none';document.getElementById('s2').style.display='';document.getElementById('num').textContent=d.num;})};
        document.getElementById('u').addEventListener('keydown',function(e){if(e.key==='Enter')document.getElementById('go').click()});
        poll();})();</script>`);
  }
  function oauthErr(res, redirectUri, state, error, desc) {
    if (redirectUri) { res.writeHead(302, { location: redirectWith(redirectUri, { error, error_description: desc, state }) }); res.end(); return; }
    page(res, 400, 'Ошибка входа', `<h1>Вход невозможен</h1><div class="err">${esc(desc || error)}</div>`);
  }
  function clientAuth(req, form) {
    let id = form.client_id || null, secret = form.client_secret || null;
    const h = String(req.headers.authorization || '');
    if (h.startsWith('Basic ')) { try { const [a, b] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':'); id = decodeURIComponent(a); secret = decodeURIComponent(b || ''); } catch {} }
    const c = id ? store.oauthGet('client', id) : null; if (!c) return { error: 'invalid_client' };
    if (c.blocked) return { error: 'invalid_client', desc: 'Сайт заблокирован администратором' };
    if (c.secretHash) { if (!secret) return { error: 'invalid_client' }; const a = Buffer.from(sha(secret)), bb = Buffer.from(c.secretHash); if (a.length !== bb.length || !timingSafeEqual(a, bb)) return { error: 'invalid_client' }; }
    return { client: { ...c, id } };
  }
  function tokenFor(user, client_id, scope, profile, nonce, assertion, authTime, alg) {
    const at = rnd(32); store.oauthPut('atok', sha(at), { user, client_id, scope, profile: profile || null, exp: Date.now() + ACCESS_TTL }, user);
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: issuer, sub: user, aud: client_id, iat: now, exp: now + IDT_TTL / 1000, auth_time: authTime || now, prizrak_id: user, preferred_username: user.split(':')[0], ...(nonce ? { nonce } : {}), ...(profile && profile.name ? { name: profile.name } : {}), ...(profile && profile.picture ? { picture: profile.picture } : {}), ...(assertion ? { home_assertion: assertion } : {}), at_hash: b64u(createHash('sha256').update(at).digest().subarray(0, 16)) };
    const useEc = alg === 'ES256';
    const id_token = jwt({ alg: useEc ? 'ES256' : 'RS256', typ: 'JWT', kid: useEc ? keys.ec.kid : keys.rsa.kid }, claims, useEc ? keys.ec.pem : keys.rsa.pem, useEc ? 'ES256' : 'RS256');
    const out = { access_token: at, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, id_token, scope };
    if (String(scope || '').split(/\s+/).includes('offline_access')) { const rt = rnd(32); store.oauthPut('rtok', sha(rt), { client_id, scope, profile: profile || null }, user); out.refresh_token = rt; }
    return out;
  }
  const cors = (res) => { res.setHeader('access-control-allow-origin', '*'); res.setHeader('access-control-allow-headers', 'authorization, content-type'); res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS'); };
  async function readForm(req, body, rawBody) {
    const ct = String(req.headers['content-type'] || '');
    if (ct.includes('application/json')) { try { return (await body()) || {}; } catch { return {}; } }
    const raw = (await rawBody(64 * 1024)).toString('utf8'); return Object.fromEntries(new URLSearchParams(raw));
  }

  // ─────────────────── маршруты ───────────────────
  async function handle({ req, res, P, url, json, body, rawBody, auth, ip }) {
    // — провайдер —
    if (isProvider) {
      if (P === '/.well-known/openid-configuration') { cors(res); return json(200, { issuer, authorization_endpoint: issuer + '/oauth/authorize', token_endpoint: issuer + '/oauth/token', userinfo_endpoint: issuer + '/oauth/userinfo', jwks_uri: issuer + '/oauth/jwks', revocation_endpoint: issuer + '/oauth/revoke', end_session_endpoint: issuer + '/oauth/end_session', response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256', 'ES256'], scopes_supported: ['openid', 'profile', 'offline_access'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'], code_challenge_methods_supported: ['S256'], claims_supported: ['sub', 'prizrak_id', 'preferred_username', 'name', 'picture', 'home_assertion'] }), true; }
      if (P === '/oauth/jwks') {
        cors(res);
        const rj = createPublicKey(keys.rsa.pem).export({ format: 'jwk' }), ej = createPublicKey(keys.ec.pem).export({ format: 'jwk' });
        return json(200, { keys: [{ ...rj, kid: keys.rsa.kid, use: 'sig', alg: 'RS256' }, { ...ej, kid: keys.ec.kid, use: 'sig', alg: 'ES256' }] }), true;
      }
      if (req.method === 'OPTIONS' && P.startsWith('/oauth/')) { cors(res); res.writeHead(204); res.end(); return true; }
      if (req.method === 'GET' && P === '/oauth/authorize') {
        const q = Object.fromEntries(url.searchParams);
        const c0 = q.client_id ? store.oauthGet('client', q.client_id) : null;
        if (!c0) return page(res, 400, 'Ошибка входа', '<h1>Вход невозможен</h1><div class="err">Сайт не зарегистрирован в Призраке (неверный client_id).</div>'), true;
        const c = { ...c0, id: q.client_id };
        if (!q.redirect_uri || !(c.redirects || []).includes(q.redirect_uri)) return page(res, 400, 'Ошибка входа', '<h1>Вход невозможен</h1><div class="err">Адрес возврата не совпадает с зарегистрированным для этого сайта.</div>'), true;
        if (c.blocked) return oauthErr(res, q.redirect_uri, q.state, 'access_denied', 'Сайт заблокирован администратором Призрака'), true;
        if (q.response_type !== 'code') return oauthErr(res, q.redirect_uri, q.state, 'unsupported_response_type', 'Поддерживается только response_type=code'), true;
        if (!String(q.scope || '').split(/\s+/).includes('openid')) q.scope = ('openid ' + (q.scope || '')).trim();
        if (q.code_challenge && q.code_challenge_method !== 'S256') return oauthErr(res, q.redirect_uri, q.state, 'invalid_request', 'PKCE: только S256'), true;
        if (!c.secretHash && !q.code_challenge) return oauthErr(res, q.redirect_uri, q.state, 'invalid_request', 'Для сайта без секрета нужен PKCE (S256)'), true;
        const rid = newReq(q, c);
        return authorizePage(res, rid, c), true;
      }
      if (req.method === 'POST' && P === '/oauth/authorize/start') { const b = await body(); const r = await startLogin(String(b.req || ''), b.user, ip); return json(r.status, r.data), true; }
      if (req.method === 'GET' && P === '/oauth/authorize/status') {
        const id = url.searchParams.get('req') || ''; const r = store.oauthGet('req', id);
        if (!r) return json(404, { error: 'Запрос не найден', final: true }), true;
        if (r.status === 'approved' || r.status === 'done') { const code = issueCode(id, store.oauthGet('req', id)); return json(200, { status: 'approved', redirect: redirectWith(r.redirect_uri, { code, state: r.state, iss: issuer }) }), true; }
        if (r.status === 'denied' || r.status === 'failed') return json(200, { status: r.status, error: r.reason || 'Вход отклонён', final: true }), true;
        if (r.expiresAt < Date.now()) return json(200, { status: 'expired', error: 'Время на подтверждение вышло — начните вход на сайте заново', final: true }), true;
        return json(200, { status: r.status, qr: !!r.viaQr }), true;
      }
      if (req.method === 'POST' && P === '/oauth/token') {
        cors(res);
        const f = await readForm(req, body, rawBody);
        const ca = clientAuth(req, f); if (ca.error) return json(401, { error: ca.error, error_description: ca.desc || 'Неверный client_id или секрет' }), true;
        const c = ca.client;
        if (f.grant_type === 'authorization_code') {
          const code = store.oauthGet('code', String(f.code || '')); if (code) store.oauthDel('code', String(f.code)); // одноразовый
          if (!code || code.client_id !== c.id || code.exp < Date.now()) return json(400, { error: 'invalid_grant', error_description: 'Код неверный, устарел или уже использован' }), true;
          if (code.redirect_uri !== f.redirect_uri) return json(400, { error: 'invalid_grant', error_description: 'redirect_uri не совпадает' }), true;
          if (code.cc) { const v = String(f.code_verifier || ''); if (b64u(createHash('sha256').update(v).digest()) !== code.cc) return json(400, { error: 'invalid_grant', error_description: 'PKCE: неверный code_verifier' }), true; }
          else if (!c.secretHash) return json(400, { error: 'invalid_grant', error_description: 'Нужен PKCE' }), true;
          return json(200, tokenFor(code.user, c.id, code.scope, code.profile, code.nonce, code.assertion, code.authTime, c.alg)), true;
        }
        if (f.grant_type === 'refresh_token') {
          const t = store.oauthGet('rtok', sha(String(f.refresh_token || '')));
          if (!t || t.client_id !== c.id) return json(400, { error: 'invalid_grant' }), true;
          if (recipientGone(t._owner)) return json(400, { error: 'invalid_grant', error_description: 'Аккаунт удалён' }), true;
          store.oauthDel('rtok', sha(String(f.refresh_token)));
          return json(200, tokenFor(t._owner, c.id, t.scope, t.profile, null, null, null, c.alg)), true;
        }
        return json(400, { error: 'unsupported_grant_type' }), true;
      }
      if ((req.method === 'GET' || req.method === 'POST') && P === '/oauth/userinfo') {
        cors(res);
        const h = String(req.headers.authorization || ''); const tok = h.startsWith('Bearer ') ? h.slice(7) : null;
        const t = tok ? store.oauthGet('atok', sha(tok)) : null;
        if (!t || t.exp < Date.now()) { res.setHeader('www-authenticate', 'Bearer error="invalid_token"'); return json(401, { error: 'invalid_token' }), true; }
        return json(200, { sub: t.user, prizrak_id: t.user, preferred_username: t.user.split(':')[0], ...(t.profile && t.profile.name ? { name: t.profile.name } : {}), ...(t.profile && t.profile.picture ? { picture: t.profile.picture } : {}) }), true;
      }
      if (req.method === 'POST' && P === '/oauth/revoke') { cors(res); const f = await readForm(req, body, rawBody); const tk = sha(String(f.token || '')); store.oauthDel('rtok', tk); store.oauthDel('atok', tk); return json(200, {}), true; }
      if (P === '/oauth/end_session') {
        const to = url.searchParams.get('post_logout_redirect_uri'); const cid = url.searchParams.get('client_id');
        const c = cid ? store.oauthGet('client', cid) : null;
        if (to && c && redirectOk(to, c.domain)) { res.writeHead(302, { location: to }); res.end(); return true; }
        return page(res, 200, 'Вы вышли', '<h1>Вы вышли с сайта</h1><div class="hint">Можно закрыть эту страницу.</div>'), true;
      }
      // федерация → provider
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/oauth-login-result') { const b = await body(); if (!b || !fedFromOk(req, b.from) || b.from !== b.user) return json(403, { error: 'Отправитель не с сервера-подписанта' }), true; const r = acceptResult(b); return json(r.status, r.data), true; }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/oauth-login-claim') { const b = await body(); if (!b || !fedFromOk(req, b.from) || b.from !== b.user) return json(403, { error: 'Отправитель не с сервера-подписанта' }), true; const r = claimQr(String(b.reqId || ''), String(b.nonce || ''), b.user); return json(r.status, r.data), true; }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/oauth-sites') { const b = await body(); if (!b || !b.from || !fedFromOk(req, b.from)) return json(403, { error: 'Отправитель не с сервера-подписанта' }), true; const r = sitesOp(b.from, b); return json(r.status, r.data), true; }
      if (req.method === 'POST' && P === '/_prizrak/federation/v1/oauth-grants') { const b = await body(); if (!b || !b.from || !fedFromOk(req, b.from)) return json(403, { error: 'Отправитель не с сервера-подписанта' }), true; const r = grantsOp(b.from, b); return json(r.status, r.data), true; }
      // админка provider'а
      if (req.method === 'GET' && P === '/_prizrak/client/v1/admin/oauth-sites') { const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }), true; if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' }), true; return json(200, { sites: store.oauthList('client').map((c) => sitePublic(c)) }), true; }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/admin/oauth-block') {
        const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }), true; if (!isAdminUser(me)) return json(403, { error: 'Только для администратора' }), true;
        const { client_id, blocked } = await body(); const c = client_id ? store.oauthGet('client', client_id) : null; if (!c) return json(404, { error: 'Нет такого сайта' }), true;
        store.oauthPut('client', client_id, { ...c, blocked: !!blocked, blockedBy: blocked ? me : null, blockedAt: blocked ? Date.now() : null }, c._owner);
        if (blocked) { for (const t of store.oauthList('rtok')) if (t.client_id === client_id) store.oauthDel('rtok', t.id); for (const t of store.oauthList('atok')) if (t.client_id === client_id) store.oauthDel('atok', t.id); }
        log(`сайт ${c.domain} (${client_id}) ${blocked ? 'заблокирован' : 'разблокирован'} админом ${me}`);
        if (c._owner && isLocal(c._owner)) notifyLogin(c._owner, { type: 'oauth-site', event: blocked ? 'blocked' : 'unblocked', client_id, name: c.name, domain: c.domain });
        return json(200, { ok: true }), true;
      }
    }
    // — домашний сервер (любой) —
    if (req.method === 'POST' && P === '/_prizrak/federation/v1/oauth-login-request') {
      const b = await body(); if (!b || typeof b.provider !== 'string' || !fedFromOk(req, 'x:' + b.provider)) return json(403, { error: 'Запрос не от сервера входа' }), true;
      const r = receiveLoginRequest(b); if (r.error) return json(r.code === 'no-such-user' ? 404 : r.code ? 410 : 403, { error: r.error, code: r.code }), true;
      return json(200, { ok: true }), true;
    }
    if (P.startsWith('/_prizrak/client/v1/oauth/')) {
      const me = auth(); if (!me) return json(401, { error: 'Нужен токен' }), true;
      if (req.method === 'GET' && P === '/_prizrak/client/v1/oauth/pending') return json(200, { pending: pendingOf(me), provider: providerDomain, issuer }), true;
      if (req.method === 'POST' && P === '/_prizrak/client/v1/oauth/answer') { const r = await answer(me, await body()); return json(r.status, r.data), true; }
      if (req.method === 'POST' && P === '/_prizrak/client/v1/oauth/qr') {
        const b = await body(); const prov = String(b.provider || '').toLowerCase();
        let r;
        if (prov === domain && isProvider) r = claimQr(String(b.reqId || ''), String(b.nonce || ''), me);
        else {
          try {
            const fp = '/_prizrak/federation/v1/oauth-login-claim'; const base = await resolveBaseUrl(prov);
            const res2 = await fetch(base + fp, { method: 'POST', headers: { 'content-type': 'application/json', 'x-prizrak-origin': domain }, body: JSON.stringify(signFed(prov, fp, { reqId: b.reqId, nonce: b.nonce, user: me, from: me })), signal: AbortSignal.timeout(10000) });
            r = { status: res2.status, data: await res2.json().catch(() => ({})) };
          } catch { r = { status: 502, data: { error: 'Сервер входа недоступен' } }; }
        }
        if (r.status === 200 && r.data && r.data.reqId) { const rec = { ...r.data }; store.oauthPut('pend', rec.provider + '|' + rec.reqId, rec, me); }
        return json(r.status, r.data), true;
      }
      if (req.method === 'POST' && (P === '/_prizrak/client/v1/oauth/sites' || P === '/_prizrak/client/v1/oauth/grants')) {
        const b = await body(); const sites = P.endsWith('/sites');
        if (isProvider) { const r = sites ? sitesOp(me, b) : grantsOp(me, b); return json(r.status, r.data), true; }
        const r = await toProvider(sites ? '/_prizrak/federation/v1/oauth-sites' : '/_prizrak/federation/v1/oauth-grants', { ...b, from: me });
        return json(r.status, r.data), true;
      }
      return json(404, { error: 'Нет такого метода' }), true;
    }
    return false;
  }
  function prune() { try { for (const k of ['req', 'code']) store.oauthPrune(k, 3600e3); store.oauthPrune('pend', 3600e3); for (const t of store.oauthList('atok')) if (t.exp < Date.now()) store.oauthDel('atok', t.id); } catch {} }
  return { handle, prune, isProvider, providerDomain, issuer, acceptResult, receiveLoginRequest };
}
