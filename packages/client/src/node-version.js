// node-version.js — версия узла-тайника в «Мои узлы» (2.1.153 / Android 2.1.191, Fox 29.09: «показывать версию моих
// узлов»). Версию узла Банк уже знает из своей пробы (`nodeVer` в /api/nodes/mine); последняя — из манифеста узлов
// на зеркалах обновлений (manifest-node.json). Чистые функции.
export function cmpVer(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}
/** { ver: 'v2.1.12' | '', outdated: bool } — outdated, только если обе версии известны и узел отстаёт. */
export function nodeVerInfo(nodeVer, latest) {
  const v = String(nodeVer || '').trim();
  if (!v) return { ver: '', outdated: false };
  return { ver: 'v' + v.replace(/^v/i, ''), outdated: !!latest && cmpVer(v, latest) < 0 };
}
