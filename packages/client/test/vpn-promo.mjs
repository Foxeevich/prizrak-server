import test from 'node:test';
import assert from 'node:assert/strict';
import { normPromo, isPromo, promoLink, promoDeepLink, promoFromUrl, discounted, shareText, refEventText } from '../src/vpn-promo.js';

test('нормализация и проверка кода', () => {
  assert.equal(normPromo(' ab-c1 2d3e '), 'ABC12D3E');
  assert.equal(isPromo('ABC12D3E'), false); assert.equal(isPromo('ABC12D3EF'), true); assert.equal(isPromo('abc12d3ef'), false);
});
test('ссылки', () => {
  assert.equal(promoLink('mepy37lje'), 'https://prizrak.im/?vpn=MEPY37LJE');
  assert.equal(promoLink('mepy37lje', true), 'https://ru.prizrak.im/?vpn=MEPY37LJE'); // РФ — российское зеркало сайта
  assert.match(shareText('MEPY37LJE', 10, 'ru', true), /https:\/\/ru\.prizrak\.im\/\?vpn=MEPY37LJE$/);
  assert.equal(promoDeepLink('MEPY37LJE'), 'prizrak://vpn?promo=MEPY37LJE');
});
test('разбор ссылок: наши — да, чужие — нет', () => {
  assert.equal(promoFromUrl('https://prizrak.im/?vpn=MEPY37LJE'), 'MEPY37LJE');
  assert.equal(promoFromUrl('https://ru.prizrak.im/?vpn=mepy37lje&x=1'), 'MEPY37LJE');
  assert.equal(promoFromUrl('prizrak://vpn?promo=MEPY37LJE'), 'MEPY37LJE');
  assert.equal(promoFromUrl('https://prizrak.im/download.html?vpn=MEPY37LJE'), 'MEPY37LJE');
  assert.equal(promoFromUrl('https://evil.com/?vpn=MEPY37LJE'), null);
  assert.equal(promoFromUrl('https://prizrak.im/?dm=fox:prizrak.im'), null);
  assert.equal(promoFromUrl('https://prizrak.im/?vpn=short'), null);
});
test('скидка как в Банке (ceil)', () => {
  assert.equal(discounted(150, 10), 135); assert.equal(discounted(1500, 10), 1350); assert.equal(discounted(4000, 15), 3400); assert.equal(discounted(149, 10), 135); assert.equal(discounted(150, 0), 150);
});
test('тексты', () => {
  assert.match(shareText('MEPY37LJE', 10), /10%.*MEPY37LJE.*https:\/\/prizrak\.im\/\?vpn=MEPY37LJE/);
  assert.equal(refEventText(27), 'Вам зачислено 27 👻 за привлечённого на VPN реферала');
});
