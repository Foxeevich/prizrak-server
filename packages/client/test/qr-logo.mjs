// qr-logo.mjs — эмблема в центре QR (2.1.153 / Android 2.1.191): окно по центру, поисковые квадраты целы, коррекция H.
import { qrMatrix, qrRuns, qrSvg, qrLogoBox } from '../src/qr.js';
let fails = 0; const ok = (c, m) => { if (!c) { fails++; console.error('❌', m); } else console.log('✅', m); };
const T = 'https://prizrak.im/?u=fox:prizrak.im';
const plain = qrMatrix(T, 'M'), withH = qrRuns(T, 'M', { logo: true });
ok(withH.size >= plain.size, 'с эмблемой — коррекция H (код не меньше, чем с M)');
const h = withH.hole; ok(h && h.x === h.y && h.x * 2 + h.w === withH.size, 'окно ровно по центру');
ok(h.x - 1 > 8 && h.w / withH.size <= 0.26, 'окно не задевает поисковые квадраты (8×8 по углам) и ≤ ~25 % стороны');
const inHole = (x, y) => x >= h.x - 1 && x < h.x + h.w + 1 && y >= h.y - 1 && y < h.y + h.w + 1;
ok(withH.runs.every((row, y) => row.every(([x, len]) => { for (let k = 0; k < len; k++) if (inHole(x + k, y)) return false; return true; })), 'в окне (и рамке 1 модуль) модулей нет');
const svg = qrSvg(T, { logo: 'appicon.png' });
ok(/<image href="appicon.png"/.test(svg) && /<rect x=/.test(svg), 'SVG: подложка и эмблема');
ok(!/<image/.test(qrSvg(T)), 'без logo — как раньше, без картинки');
ok(qrLogoBox(37).w === 9 && qrLogoBox(49).w === 11, 'размер окна по стороне кода');
console.log(fails ? `❌ провалов: ${fails}` : '🎉 эмблема в QR — ок');
process.exit(fails ? 1 : 0);
