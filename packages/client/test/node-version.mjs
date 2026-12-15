import { cmpVer, nodeVerInfo } from '../src/node-version.js';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.error('❌', m); } else console.log('✅', m); };
ok(cmpVer('2.1.12', '2.1.9') === 1 && cmpVer('2.1.9', '2.1.12') === -1 && cmpVer('v2.1.12', '2.1.12') === 0, 'сравнение версий (числами, не строками)');
ok(nodeVerInfo('2.1.11', '2.1.12').outdated === true && nodeVerInfo('2.1.11', '2.1.12').ver === 'v2.1.11', 'старая — «устарела»');
ok(nodeVerInfo('2.1.12', '2.1.12').outdated === false, 'последняя — без пометки');
ok(nodeVerInfo('2.1.12', null).outdated === false, 'последняя неизвестна — без пометки');
ok(nodeVerInfo('', '2.1.12').ver === '', 'версия узла неизвестна — не показываем');
console.log(fails ? `❌ ${fails}` : '🎉 версии узлов — ок'); process.exit(fails ? 1 : 0);
