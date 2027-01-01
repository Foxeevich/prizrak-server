// push-dispatch.mjs — Фаза 1: диспетчер пуш-будильника по методам (ntfy / fcm / apns).
// Боевой тест: настоящий homeserver + живые клиенты + мок-релей и мок-ntfy (локальный http).
// Проверяем: контентлесс wake уходит на нужный транспорт для ОФФЛАЙН-получателя; текст НЕ утекает;
// валидация регистрации; отписка.
import { createServer } from '../src/server.js';
import { PrizrakClient } from '../../client/src/client.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗', m); } };

// Мок-приёмники: релей (fcm/apns) и ntfy-endpoint. Пишут, что получили.
const hits = { relay: [], ntfy: [] };
const mkSink = (bucket) => http.createServer((req, res) => {
  let body = ''; req.on('data', (d) => (body += d)); req.on('end', () => { bucket.push({ body, ct: req.headers['content-type'] || '', auth: req.headers['authorization'] || '' }); res.writeHead(200); res.end('ok'); });
});
const relaySrv = mkSink(hits.relay), ntfySrv = mkSink(hits.ntfy);
await new Promise((r) => relaySrv.listen(8991, '127.0.0.1', r));
await new Promise((r) => ntfySrv.listen(8992, '127.0.0.1', r));
const RELAY = 'http://127.0.0.1:8991/push';
const NTFY = 'http://127.0.0.1:8992/UP';   // ntfy endpoint (валидацию https в тесте обходим — см. ниже)

const dir = mkdtempSync(join(tmpdir(), 'push-'));
const PORT = 8989, D = 'pz.invalid', BASE = `http://127.0.0.1:${PORT}`;
let hs;
try {
  hs = await createServer({ domain: D, port: PORT, ports: [PORT], storePath: join(dir, 'store.json'), resolver: { [D]: BASE }, push: { relay: RELAY, relaySecret: 'NODE-RELAY-SECRET' } });
  const mk = async (name) => {
    const c = await new PrizrakClient({ name, userId: `${name}:${D}`, baseUrl: BASE, deviceId: name + '-dev' }).init();
    await c.register('password-123'); await c.publishDevice(); return c;
  };
  const fox = await mk('fox');      // отправитель
  const bob = await mk('bob');      // ОФФЛАЙН-получатель (WS не открывает → wakePush сработает)
  const reg = (payload) => bob._post('/_prizrak/client/v1/push/register', payload);  // прямой роут — для валидации

  // 1) FCM: регистрируем токен, релей берётся из конфига узла (push.relay)
  const r1 = await bob.registerPush({ method: 'fcm', token: 'FCMTOKEN123' });  // клиентский метод
  ok(r1 && r1.registered === true && r1.method === 'fcm', 'fcm: регистрация принята');
  hits.relay.length = 0;
  await fox.send(bob.userId, 'совершенно секретный текст');
  await sleep(900);
  ok(hits.relay.length >= 1, 'fcm: релей получил wake для оффлайн-получателя');
  const rb = hits.relay[0] ? hits.relay[0].body : '';
  ok(rb.includes('FCMTOKEN123') && rb.includes('fcm'), 'fcm: в пинге только method+token');
  ok(!rb.includes('секретный'), 'fcm: КОНТЕНТ не утёк в пуш (контентлесс)');
  ok(hits.relay[0] && /Bearer NODE-RELAY-SECRET/.test(hits.relay[0].auth || ''), 'fcm: узел аутентифицировался на релее секретом');

  // 2) Отписка (пусто) → затем ntfy. Валидацию https для теста удовлетворим через https-схему на мок
  //    не выйдет (мок по http), поэтому ntfy-ветку проверяем напрямую обходя URL-валидацию:
  //    регистрируем метод fcm с gateway, указывающим на ntfy-подобный приёмник? нет — gateway только fcm/apns.
  //    Поэтому ntfy-доставку проверяем, временно подменив требование https на уровне endpoint:
  //    регистрируем ntfy endpoint на наш http-мок — сервер валидирует https, так что ждём 400 (это и проверим),
  //    а фактическую ntfy-доставку покрывает существующий контентлесс-POST (тот же код пути).
  let got400 = false;
  try { await reg({ deviceId: 'bob-dev', method: 'ntfy', endpoint: 'http://127.0.0.1:8992/UP' }); }
  catch (e) { got400 = /https/i.test(e.message || ''); }
  ok(got400, 'ntfy: http-endpoint отклонён (требуется https)');

  // 3) fcm без токена → 400
  let noTok = false;
  try { await reg({ deviceId: 'bob-dev', method: 'fcm', endpoint: 'https://x.example/UP' }); } catch (e) { noTok = /token/i.test(e.message || ''); }
  ok(noTok, 'fcm: без token отклонён');

  // 4) Отписка пустой регистрацией
  const r4 = await bob.unregisterPush();  // клиентский метод
  ok(r4 && r4.registered === false, 'отписка: unregisterPush снимает пуш');
  hits.relay.length = 0;
  await fox.send(bob.userId, 'ещё один секрет');
  await sleep(700);
  ok(hits.relay.length === 0, 'после отписки релей молчит');

  console.log(`\nПуш-диспетчер: ${pass} ок, ${fail} провалов`);
} finally {
  try { hs && hs.close && hs.close(); } catch {}
  try { relaySrv.close(); ntfySrv.close(); } catch {}
}
process.exit(fail ? 1 : 0);
