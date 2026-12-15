// oauth.mjs — 2.1.68: «Войти через Призрак» (OIDC). Provider P (как prizrak.im) + домашний сервер H (другой домен).
// Регистрация сайта пользователем H по федерации, страница входа, запрос на устройства H, сверка числа, код → токены
// (PKCE + секрет), подпись id_token по JWKS, userinfo, refresh, QR-вход, «Входы на сайты» с отзывом, блокировка админом.
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createPublicKey, verify as cVerify, randomBytes } from 'node:crypto';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };
const errOf = async (f) => { try { await f(); return null; } catch (e) { return e; } };
const b64u = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const dirP = mkdtempSync(join(tmpdir(), 'oaP-')), dirH = mkdtempSync(join(tmpdir(), 'oaH-'));
const PP = 8984, PH = 8985, DP = 'op.invalid', DH = 'oh.invalid';
const BP = `http://127.0.0.1:${PP}`, BH = `http://127.0.0.1:${PH}`;
const resolver = { [DP]: BP, [DH]: BH };
let P, H;
try {
  P = await createServer({ domain: DP, port: PP, ports: [PP], storePath: join(dirP, 'store.json'), resolver, oauthProvider: true, oauthIssuer: BP, admins: ['boss'] });
  H = await createServer({ domain: DH, port: PH, ports: [PH], storePath: join(dirH, 'store.json'), resolver, oauthProviderDomain: DP });
  const mk = async (name, dom, base) => { const c = await new PrizrakClient({ name, userId: `${name}:${dom}`, baseUrl: base, deviceId: name + '-d' }).init(); await c.register('password-123'); return c; };
  const boss = await mk('boss', DP, BP), vasya = await mk('vasya', DH, BH), fox = await mk('fox', DP, BP);
  await vasya.setProfile({ displayName: 'Вася' });
  const disc = await (await fetch(BP + '/.well-known/openid-configuration')).json();
  ok(disc.issuer === BP && disc.token_endpoint === BP + '/oauth/token' && disc.code_challenge_methods_supported.includes('S256'), 'discovery');
  // регистрация сайта пользователем ДРУГОГО сервера (по федерации)
  let e = await errOf(() => vasya.oauthSites('create', { name: 'Форум', domain: 'forum.example.com', redirect_uris: ['http://evil.com/cb'] })); ok(e && /https/.test(e.message), 'чужой/не-https адрес возврата — нельзя');
  const site = await vasya.oauthSites('create', { name: 'Форум', domain: 'forum.example.com', redirect_uris: ['https://forum.example.com/auth/cb'] });
  ok(site.client_id && site.client_secret && site.owner === vasya.userId && site.issuer === BP, 'сайт зарегистрирован с другого сервера: client_id + секрет');
  ok((await vasya.oauthSites('list')).sites.length === 1, 'в «Моих сайтах» он есть');
  // вход: страница authorize
  const verifier = b64u(randomBytes(32)); const challenge = b64u(createHash('sha256').update(verifier).digest());
  const RU = 'https://forum.example.com/auth/cb';
  const authUrl = `${BP}/oauth/authorize?response_type=code&client_id=${site.client_id}&redirect_uri=${encodeURIComponent(RU)}&scope=openid%20profile%20offline_access&state=st1&nonce=n1&code_challenge=${challenge}&code_challenge_method=S256`;
  const bad = await fetch(authUrl.replace(encodeURIComponent(RU), encodeURIComponent('https://forum.example.com/other'))); ok(bad.status === 400, 'неверный redirect_uri — отказ');
  const pg = await (await fetch(authUrl)).text();
  const reqId = (pg.match(/var R="([^"]+)"/) || [])[1];
  ok(reqId && /Форум/.test(pg) && /forum\.example\.com/.test(pg) && /<svg/.test(pg), 'страница входа: сайт, домен, QR');
  let st = await (await fetch(BP + '/oauth/authorize/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ req: reqId, user: 'nobody@' + DH }) })).json();
  ok(st.error && /нет/i.test(st.error), 'несуществующий адрес — понятная ошибка: ' + st.error);
  // новый запрос (прежний закрыт)
  const pg2 = await (await fetch(authUrl)).text(); const req2 = pg2.match(/var R="([^"]+)"/)[1];
  st = await (await fetch(BP + '/oauth/authorize/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ req: req2, user: vasya.userId }) })).json();
  ok(st.ok && st.num >= 10 && st.num <= 99, 'запрос отправлен, на странице число ' + st.num);
  const pend = await vasya.oauthPending();
  ok(pend.length === 1 && pend[0].client.domain === 'forum.example.com' && pend[0].options.includes(st.num) && pend[0].options.length === 3, 'у Васи в приложении запрос: сайт, 3 числа');
  const evs = await vasya.receive(); ok(evs.some((x) => x.kind === 'oauth-login' && x.reqId === req2), 'событие oauth-login пришло на устройство');
  const wrong = pend[0].options.find((n) => n !== st.num);
  e = await errOf(() => vasya.oauthAnswer(pend[0].provider, pend[0].reqId, { allow: true, choice: wrong }));
  ok(e && e.code === 'wrong-number', 'не то число — вход отменён');
  let s2 = await (await fetch(BP + '/oauth/authorize/status?req=' + req2)).json(); ok(s2.status === 'denied', 'страница видит отказ');
  // заново, правильно
  const pg3 = await (await fetch(authUrl)).text(); const req3 = pg3.match(/var R="([^"]+)"/)[1];
  st = await (await fetch(BP + '/oauth/authorize/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ req: req3, user: vasya.userId }) })).json();
  const p3 = (await vasya.oauthPending()).find((x) => x.reqId === req3);
  const ans = await vasya.oauthAnswer(p3.provider, p3.reqId, { allow: true, choice: st.num, profile: true });
  ok(ans.ok, 'Вася разрешил (правильное число, имя разрешено)');
  s2 = await (await fetch(BP + '/oauth/authorize/status?req=' + req3)).json();
  const red = new URL(s2.redirect); const code = red.searchParams.get('code');
  ok(s2.status === 'approved' && red.origin + red.pathname === RU && red.searchParams.get('state') === 'st1' && code, 'редирект на сайт с кодом и state');
  // токен: без verifier — нельзя
  const basic = 'Basic ' + Buffer.from(site.client_id + ':' + site.client_secret).toString('base64');
  const form = (o) => new URLSearchParams(o).toString();
  let tr = await fetch(BP + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basic }, body: form({ grant_type: 'authorization_code', code, redirect_uri: RU, code_verifier: 'wrong' }) });
  ok(tr.status === 400, 'неверный PKCE — отказ (и код сгорел)');
  // заново для токена
  const pg4 = await (await fetch(authUrl)).text(); const req4 = pg4.match(/var R="([^"]+)"/)[1];
  st = await (await fetch(BP + '/oauth/authorize/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ req: req4, user: vasya.userId }) })).json();
  const p4 = (await vasya.oauthPending()).find((x) => x.reqId === req4); await vasya.oauthAnswer(p4.provider, p4.reqId, { allow: true, choice: st.num, profile: true });
  const code4 = new URL((await (await fetch(BP + '/oauth/authorize/status?req=' + req4)).json()).redirect).searchParams.get('code');
  tr = await fetch(BP + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basic }, body: form({ grant_type: 'authorization_code', code: code4, redirect_uri: RU, code_verifier: verifier }) });
  const tok = await tr.json();
  ok(tr.status === 200 && tok.access_token && tok.id_token && tok.refresh_token, 'токены выданы (access, id_token, refresh)');
  const [h64, p64, s64] = tok.id_token.split('.'); const hdr = JSON.parse(Buffer.from(h64, 'base64url')); const claims = JSON.parse(Buffer.from(p64, 'base64url'));
  const jwks = await (await fetch(BP + '/oauth/jwks')).json(); const jwk = jwks.keys.find((k) => k.kid === hdr.kid);
  const sigOk = cVerify('RSA-SHA256', Buffer.from(h64 + '.' + p64), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s64, 'base64url'));
  ok(sigOk && hdr.alg === 'RS256', 'подпись id_token сходится по JWKS');
  ok(claims.iss === BP && claims.sub === vasya.userId && claims.aud === site.client_id && claims.nonce === 'n1' && claims.name === 'Вася' && claims.home_assertion, 'claims: sub = полный адрес, nonce, имя, home_assertion');
  const ui = await (await fetch(BP + '/oauth/userinfo', { headers: { authorization: 'Bearer ' + tok.access_token } })).json();
  ok(ui.sub === vasya.userId && ui.preferred_username === 'vasya' && ui.name === 'Вася', 'userinfo');
  const rt = await (await fetch(BP + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: site.client_id, client_secret: site.client_secret }) })).json();
  ok(rt.access_token && rt.refresh_token && rt.refresh_token !== tok.refresh_token, 'refresh (client_secret_post), токен ротируется');
  // «Входы на сайты» и отзыв
  const gr = await vasya.oauthGrants('list'); ok(gr.grants.length === 1 && gr.grants[0].domain === 'forum.example.com' && gr.grants[0].profile, '«Входы на сайты»: сайт и что отдано');
  await vasya.oauthGrants('revoke', { client_id: site.client_id });
  const rt2 = await fetch(BP + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basic }, body: form({ grant_type: 'refresh_token', refresh_token: rt.refresh_token }) });
  ok(rt2.status === 400, 'отозвал — refresh не работает');
  // QR-вход (свой пользователь provider'а)
  const pg5 = await (await fetch(authUrl)).text(); const qrText = (pg5.match(/prizrak-login:[^"<]+/) || [])[0] || '';
  const req5 = pg5.match(/var R="([^"]+)"/)[1];
  // qr-текст внутри svg не лежит — берём из хранилища для проверки разбора
  const qr = PrizrakClient.parseLoginQr(`prizrak-login:${DP}:${req5}:${P.store.oauthGet('req', req5).qrNonce}`);
  ok(qr && qr.provider === DP && qr.reqId === req5, 'разбор QR входа');
  const claim = await fox.oauthQr(qr.provider, qr.reqId, qr.nonce);
  ok(claim.reqId === req5 && claim.options.length === 1 && claim.qr, 'QR: запрос привязан к отсканировавшему');
  await fox.oauthAnswer(claim.provider, claim.reqId, { allow: true, choice: claim.options[0] });
  const s5 = await (await fetch(BP + '/oauth/authorize/status?req=' + req5)).json(); ok(s5.status === 'approved', 'QR-вход подтверждён');
  e = await errOf(() => fox.oauthQr(qr.provider, qr.reqId, qr.nonce)); ok(e && e.status === 409, 'QR второй раз не работает');
  // запрет в приватности
  const pv = await vasya.getPrivacy(); await vasya.setPrivacy({ ...pv, oauthLogin: false });
  const pg6 = await (await fetch(authUrl)).text(); const req6 = pg6.match(/var R="([^"]+)"/)[1];
  st = await (await fetch(BP + '/oauth/authorize/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ req: req6, user: vasya.userId }) })).json();
  ok(st.error && /запретил/.test(st.error), 'выключил «вход через Призрак» — сервер отказывает');
  // админ блокирует сайт
  const all = await boss.adminOauthSites(); ok(all.some((s) => s.client_id === site.client_id && s.owner === vasya.userId), 'админ видит все сайты');
  e = await errOf(() => fox.adminOauthSites()); ok(e && e.status === 403, 'не админ — нет');
  await boss.adminOauthBlock(site.client_id, true);
  const blk = await fetch(authUrl, { redirect: 'manual' }); ok(blk.status === 302 && /access_denied/.test(blk.headers.get('location')), 'заблокированный сайт: вход не работает');
} catch (e) { fail++; console.log('  ✗ исключение:', e.stack || e.message); }
finally { try { P?.closeAll?.(); } catch {} try { H?.closeAll?.(); } catch {} try { rmSync(dirP, { recursive: true, force: true }); rmSync(dirH, { recursive: true, force: true }); } catch {} }
console.log(`\noauth: ${pass} ok, ${fail} fail`);
process.exit(fail ? 1 : 0);
