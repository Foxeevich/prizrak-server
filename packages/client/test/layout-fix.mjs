// «Не та раскладка»: ye ukfdyjt xnj → ну главное что. Без словаря, на статистике языка.
import test from 'node:test';
import assert from 'node:assert/strict';
import L from '../src/layout-fix.cjs';

const fix = (s) => { const r = L.suggest(s); return r ? r.text : null; };

test('русский, набранный в английской раскладке — исправляется целиком', () => {
  assert.equal(fix('ye ukfdyjt xnj, herfv ,skj rjvajhnyj'), 'ну главное что, рукам было комфортно');
  assert.equal(fix('ghbdtn rfr ltkf'), 'привет как дела');
  assert.equal(fix('Ghbdtn! Rfr ltkf&'), 'Привет! Как дела?');   // регистр и Shift+7 → «?»
  assert.equal(fix('crjkmrj cnjbn'), 'сколько стоит');
  assert.equal(fix('ghjcnj cegth'), 'просто супер');
  assert.equal(fix('xnj'), 'что');
});

test('английский, набранный в русской раскладке', () => {
  assert.equal(fix('руддщ црфе ыгз'), 'hello what sup');
  assert.equal(fix('руддщ'), 'hello');
});

test('нормальный текст не трогаем', () => {
  for (const s of ['hello how are you', 'Привет, как дела?', 'the quick brown fox jumps over the lazy dog', 'Thanks a lot, will do it tomorrow morning', 'Хорошо, договорились. Жду завтра.', 'Я думаю, что это отличная идея', 'ok', 'lol', 'hi', 'test', 'brb', 'fyi', 'GG WP', 'ok thanks', 'ага', 'ты где', 'ыыы', 'привет, see you tomorrow', 'пиши мне в prizrak', 'I am here'])
    assert.equal(fix(s), null, s);
});

test('ссылки, адреса, числа и код — никогда', () => {
  for (const s of ['fox:prizrak.im', 'https://prizrak.im/?dm=fox%3Aprizrak.im', 'Z ,ele d 5', '@fox', 'x = a + b', '#tag'])
    assert.equal(fix(s), null, s);
  // адрес внутри исправляемого сообщения остаётся адресом
  assert.equal(fix('yfgbib fox:prizrak.im'), 'напиши fox:prizrak.im');
});

test('смешанный текст: исправляются только уверенные слова, короткие служебные — рядом с ними', () => {
  assert.equal(fix('ok, ghbdtn'), 'ok, привет');
  assert.equal(fix('see you, ghbdtn'), 'see you, привет');
  assert.equal(fix('ЗЫ pfdnhf d 10'), 'ЗЫ завтра в 10');
});

test('suggest отдаёт направление и уверенность', () => {
  const r = L.suggest('ghbdtn rfr ltkf');
  assert.equal(r.from, 'en'); assert.equal(r.to, 'ru'); assert.ok(r.confidence > 0.5); assert.equal(r.words, 3);
  assert.equal(L.suggest(''), null); assert.equal(L.suggest('   '), null);
});
