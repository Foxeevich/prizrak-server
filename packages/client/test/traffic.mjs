// Статистика трафика: счётчик по дням/категориям, сводка, fetch-обёртка, категории вложений.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TrafficMeter, meteredFetch, trafficCatOfMime, trafficCatOfAtt, trafficDayKey, TRAFFIC_CATS } from '../src/client.js';

const DAY = 86400000;
const _d = new Date(); const T = new Date(_d.getFullYear(), _d.getMonth(), _d.getDate(), 12, 0, 0).getTime(); // сегодняшний локальный полдень (meteredFetch пишет «сейчас»)

test('категории по mime и флагам', () => {
  assert.equal(trafficCatOfMime('image/jpeg'), 'image');
  assert.equal(trafficCatOfMime('video/mp4'), 'video');
  assert.equal(trafficCatOfMime('audio/mp4'), 'audio');
  assert.equal(trafficCatOfMime('application/pdf'), 'file');
  assert.equal(trafficCatOfMime(''), 'file');
  assert.equal(trafficCatOfAtt({ mime: 'audio/mp4', voice: true }), 'audio');
  assert.equal(trafficCatOfAtt({ mime: 'application/octet-stream', videoNote: true }), 'video');
});

test('add: копит по дню и категории, неизвестная категория → app', () => {
  const m = new TrafficMeter();
  m.add('image', 1000, 200, T); m.add('image', 50, 0, T); m.add('bogus', 10, 10, T);
  const k = trafficDayKey(T);
  assert.deepEqual(m.days[k].image, { rx: 1050, tx: 200 });
  assert.deepEqual(m.days[k].app, { rx: 10, tx: 10 });
  m.add('app', 0, 0, T); // пустое — ничего
  assert.equal(Object.keys(m.days).length, 1);
});

test('summary: сегодня / 7 дней / 30 дней / всё, ряд из 30 точек', () => {
  const m = new TrafficMeter();
  m.add('app', 100, 0, T);
  m.add('video', 5000, 0, T - 3 * DAY);
  m.add('vpn', 0, 70000, T - 20 * DAY);
  m.add('call', 999, 0, T - 100 * DAY);
  const s = m.summary(T);
  assert.equal(s.sums.today.total, 100);
  assert.equal(s.sums.week.total, 5100);
  assert.equal(s.sums.month.total, 75100);
  assert.equal(s.sums.total.total, 76099);
  assert.equal(s.series.length, 30);
  assert.equal(s.series[29].day, trafficDayKey(T));
  assert.equal(s.series[26].cats.video, 5000);
  assert.equal(s.periods.month.vpn.tx, 70000);
  assert.deepEqual(s.cats, TRAFFIC_CATS);
  assert.equal(s.since, trafficDayKey(T - 100 * DAY));
});

test('onChange дебаунсится и отдаёт toJSON-совместимые данные; load/reset', async () => {
  const m = new TrafficMeter(); let n = 0; m.onChange = () => n++;
  m.add('app', 1, 1, T); m.add('app', 1, 1, T);
  assert.equal(n, 0); m.flush(); assert.equal(n, 1);
  const m2 = new TrafficMeter().load(JSON.parse(JSON.stringify(m.toJSON())));
  assert.equal(m2.summary(T).sums.total.total, 4);
  m2.reset(); assert.equal(m2.summary(T).sums.total.total, 0);
});

test('meteredFetch: tx = тело + заголовки, rx по Content-Length', async () => {
  const m = new TrafficMeter();
  const fake = async () => ({ ok: true, headers: { get: (h) => (h === 'content-length' ? '5000' : null) }, text: async () => 'x', json: async () => ({}) });
  const f = meteredFetch(m, 'image', fake);
  await f('http://x/', { method: 'POST', body: 'привет' }); // 12 байт utf-8
  const s = m.summary(T).periods.today.image;
  assert.equal(s.tx, 12 + 320); assert.equal(s.rx, 5000 + 200);
});

test('meteredFetch: без Content-Length считает прочитанное тело (json/arrayBuffer), один раз', async () => {
  const m = new TrafficMeter();
  const body = JSON.stringify({ hello: 'мир' });
  const fake = async () => ({ ok: true, headers: { get: () => null }, text: async () => body, arrayBuffer: async () => new ArrayBuffer(777) });
  const f = meteredFetch(m, 'app', fake);
  const r = await f('http://x/'); const j = await r.json(); assert.equal(j.hello, 'мир');
  await r.text(); // повторное чтение не удваивает счёт
  assert.equal(m.summary(T).periods.today.app.rx, Buffer.byteLength(body) + 200);
  const r2 = await f('http://x/'); await r2.arrayBuffer();
  assert.equal(m.summary(T).periods.today.app.rx, Buffer.byteLength(body) + 200 + 777 + 200);
});

test('meteredFetch: ошибка сети пробрасывается, tx уже учтён', async () => {
  const m = new TrafficMeter();
  const f = meteredFetch(m, 'app', async () => { throw new Error('offline'); });
  await assert.rejects(() => f('http://x/', { body: new Uint8Array(10) }));
  assert.equal(m.summary(T).periods.today.app.tx, 330);
});

test('merge: сохранённое вливается в уже накопленное', () => {
  const m = new TrafficMeter(); m.add('app', 10, 5, T);
  m.merge({ days: { [trafficDayKey(T)]: { app: { rx: 100, tx: 50 }, vpn: { rx: 7, tx: 0 } } } });
  const p = m.summary(T).periods.today; assert.deepEqual(p.app, { rx: 110, tx: 55 }); assert.deepEqual(p.vpn, { rx: 7, tx: 0 });
});

test('session: накопительные счётчики с запуска процесса (для живого индикатора)', () => {
  const m = new TrafficMeter(); m.add('app', 10, 5, T); m.add('vpn', 100, 50, T - 5 * DAY);
  assert.deepEqual(m.session, { rx: 110, tx: 55 });
  m.reset(); assert.deepEqual(m.session, { rx: 110, tx: 55 }); // сброс статистики по дням не трогает сессию
});
