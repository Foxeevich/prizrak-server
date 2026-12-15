// @упоминания в группах: резолв токенов, автодополнение, вставка, «это про меня», разметка.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mentionsRef, memberIndex, mentionText, mentionTokens, resolveToken, resolveMentions, mentionQuery, mentionCandidates, insertMention, mentionsMe, splitMentions, MAX_MENTIONS, ALL_REF, isAllToken } from '../src/mentions.js';

const MEMBERS = ['fox:prizrak.im', 'anna:prizrak.im', 'bob:prizrak.im', 'bob:other.net', 'Ирина:prizrak.im'];
const IDX = memberIndex(MEMBERS);
const names = { 'anna:prizrak.im': 'Анна К.', 'bob:prizrak.im': 'Боб' };
const nameOf = (id) => names[id] || id.split(':')[0];

test('mentionsRef: только валидные userId, уникальные, не больше MAX', () => {
  assert.equal(mentionsRef(null), null);
  assert.equal(mentionsRef([]), null);
  assert.deepEqual(mentionsRef(['fox:prizrak.im', 'fox:prizrak.im', 'bad', '', 'a b:c', 'x:y']), ['fox:prizrak.im', 'x:y']);
  assert.equal(mentionsRef(Array.from({ length: 100 }, (_, i) => `u${i}:d`)).length, MAX_MENTIONS);
});

test('mentionText: @local, а при совпадении локальных частей — полный id', () => {
  assert.equal(mentionText('anna:prizrak.im', IDX), '@anna');
  assert.equal(mentionText('bob:prizrak.im', IDX), '@bob:prizrak.im');
  assert.equal(mentionText('Ирина:prizrak.im', IDX), '@Ирина');
});

test('mentionTokens: @ в начале / после пробела и пунктуации, но не в e-mail', () => {
  const t = mentionTokens('@anna привет, (@bob:other.net) и mail@x.ru, а @Ирина?');
  assert.deepEqual(t.map((x) => x.token), ['anna', 'bob:other.net', 'Ирина']);
  assert.equal(t[0].start, 0); assert.equal(t[0].end, 5);
});

test('resolveToken / resolveMentions: регистр локальной части не важен, неоднозначный @bob не резолвится', () => {
  assert.equal(resolveToken('ANNA', IDX), 'anna:prizrak.im');
  assert.equal(resolveToken('bob', IDX), null);
  assert.equal(resolveToken('bob:other.net', IDX), 'bob:other.net');
  assert.equal(resolveToken('nobody', IDX), null);
  assert.deepEqual(resolveMentions('@anna @anna @bob @bob:prizrak.im @nobody', IDX), ['anna:prizrak.im', 'bob:prizrak.im']);
  assert.equal(resolveMentions('без упоминаний', IDX), null);
});

test('mentionQuery: что набирают после @ перед курсором', () => {
  assert.deepEqual(mentionQuery('привет @an', 10), { q: 'an', start: 7, end: 10 });
  assert.deepEqual(mentionQuery('@', 1), { q: '', start: 0, end: 1 });
  assert.equal(mentionQuery('mail@x', 6), null, 'внутри e-mail — не упоминание');
  assert.equal(mentionQuery('привет @an и дальше', 10).q, 'an', 'курсор в середине текста');
  assert.equal(mentionQuery('привет @an и дальше', 19), null, 'курсор далеко от @');
  assert.equal(mentionQuery('без собаки', 10), null);
});

test('mentionCandidates: пусто → все кроме меня; префикс раньше вхождения; ищет по имени', () => {
  const all = mentionCandidates('', MEMBERS, nameOf, { me: 'fox:prizrak.im' });
  assert.equal(all.length, 4); assert.ok(!all.some((r) => r.id === 'fox:prizrak.im'));
  assert.equal(all.find((r) => r.id === 'anna:prizrak.im').name, 'Анна К.');
  assert.equal(all.find((r) => r.id === 'Ирина:prizrak.im').name, '', 'имя совпадает с локальной частью — не дублируем');
  const b = mentionCandidates('bo', MEMBERS, nameOf, { me: 'fox:prizrak.im' });
  assert.deepEqual(b.map((r) => r.id), ['bob:other.net', 'bob:prizrak.im']);
  assert.deepEqual(mentionCandidates('анн', MEMBERS, nameOf).map((r) => r.id), ['anna:prizrak.im'], 'по отображаемому имени');
  assert.deepEqual(mentionCandidates('nn', MEMBERS, nameOf).map((r) => r.id), ['anna:prizrak.im'], 'вхождение тоже находится');
  assert.equal(mentionCandidates('zzz', MEMBERS, nameOf).length, 0);
  assert.equal(mentionCandidates('', MEMBERS, nameOf, { limit: 2 }).length, 2);
});

test('insertMention: заменяет набираемое @q на @local + пробел, курсор после', () => {
  const q = mentionQuery('привет @an', 10);
  assert.deepEqual(insertMention('привет @an', q, 'anna:prizrak.im', IDX), { text: 'привет @anna ', caret: 13 });
  const q2 = mentionQuery('@b тут', 2);
  assert.deepEqual(insertMention('@b тут', q2, 'bob:prizrak.im', IDX), { text: '@bob:prizrak.im  тут', caret: 16 });
});

test('mentionsMe: по полю mentions или по токену в тексте (старые клиенты)', () => {
  assert.equal(mentionsMe({ text: 'эй', mentions: ['fox:prizrak.im'] }, 'fox:prizrak.im'), true);
  assert.equal(mentionsMe({ text: 'эй @FOX, глянь' }, 'fox:prizrak.im'), true);
  assert.equal(mentionsMe({ text: 'эй @fox:prizrak.im' }, 'fox:prizrak.im'), true);
  assert.equal(mentionsMe({ text: 'эй @foxy' }, 'fox:prizrak.im'), false);
  assert.equal(mentionsMe({ text: 'fox@mail.ru' }, 'fox:prizrak.im'), false);
  assert.equal(mentionsMe(null, 'fox:prizrak.im'), false);
});

test('splitMentions: подсвечиваются только участники (или из mentions), остальное — текст', () => {
  const parts = splitMentions('@anna и @nobody, @bob:other.net!', IDX);
  assert.deepEqual(parts, [
    { t: 'mention', s: '@anna', userId: 'anna:prizrak.im' },
    { t: 'text', s: ' и @nobody, ' },
    { t: 'mention', s: '@bob:other.net', userId: 'bob:other.net' },
    { t: 'text', s: '!' },
  ]);
  // без справочника участников, но с полем mentions от отправителя
  assert.deepEqual(splitMentions('привет @Anna', null, ['anna:prizrak.im']), [{ t: 'text', s: 'привет ' }, { t: 'mention', s: '@Anna', userId: 'anna:prizrak.im' }]);
  assert.deepEqual(splitMentions('просто текст', IDX), [{ t: 'text', s: 'просто текст' }]);
  assert.deepEqual(splitMentions('', IDX), []);
});

test('@все/@all: обращение ко всем участникам группы', () => {
  // резолв в спецмаркер ALL_REF
  assert.deepEqual(resolveMentions('привет @все, кто тут?', IDX), [ALL_REF]);
  assert.deepEqual(resolveMentions('yo @all and @anna', IDX), [ALL_REF, 'anna:prizrak.im']);
  assert.deepEqual(resolveMentions('@everyone @here @channel', IDX), [ALL_REF], 'синонимы схлопываются в один маркер');
  // mentionsMe: любой участник упомянут
  assert.equal(mentionsMe({ text: 'всем привет @все', mentions: [ALL_REF] }, 'bob:prizrak.im'), true);
  assert.equal(mentionsMe({ text: 'всем привет @все' }, 'bob:prizrak.im'), true, 'и без поля mentions (старый отправитель)');
  // mentionsRef пропускает маркер
  assert.deepEqual(mentionsRef([ALL_REF, 'fox:prizrak.im', ALL_REF, 'bad']), [ALL_REF, 'fox:prizrak.im']);
  // splitMentions подсвечивает @все как ALL_REF
  assert.deepEqual(splitMentions('эй @все!', IDX), [{ t: 'text', s: 'эй ' }, { t: 'mention', s: '@все', userId: ALL_REF }, { t: 'text', s: '!' }]);
  // кандидат «Все участники» первым, только при allLabel
  const c = mentionCandidates('', MEMBERS, nameOf, { me: 'fox:prizrak.im', allLabel: 'Все участники' });
  assert.equal(c[0].id, ALL_REF); assert.equal(c[0].name, 'Все участники'); assert.equal(c[0].token, '@все');
  assert.ok(!mentionCandidates('', MEMBERS, nameOf, { me: 'fox:prizrak.im' }).some((r) => r.id === ALL_REF), 'без allLabel — нет строки «все»');
  assert.equal(mentionCandidates('al', MEMBERS, nameOf, { allLabel: 'All members' })[0].token, '@all', 'латиница → @all');
  // вставка по явному токену
  assert.deepEqual(insertMention('эй ', { q: '', start: 3, end: 3 }, ALL_REF, IDX, '@все'), { text: 'эй @все ', caret: 8 });
  assert.equal(isAllToken('ВСЕ'), true); assert.equal(isAllToken('all'), true); assert.equal(isAllToken('fox'), false);
});
