#!/usr/bin/env bash
# build-vpn-package.sh — собрать установочный пакет узла «Призрак-Транспорта»
# deploy/prizrak-vpn-<версия>.tgz из packages/vpn (реле/выход, install.sh, gre-tunnel.sh, README).
# Версия берётся из packages/vpn/deploy/package.json (линия пакета узла 2.1.x).
# Запуск: bash scripts/build-vpn-package.sh   [OUT_DIR=/tmp/…  чтобы писать не в deploy/]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG="$ROOT/packages/vpn"
VER="$(node -e "console.log(require('$PKG/deploy/package.json').version)")"
OUT_DIR="${OUT_DIR:-$ROOT/deploy}"
STAGE="$(mktemp -d)"; DEST="$STAGE/prizrak-vpn"
mkdir -p "$DEST/src" "$DEST/bin"

# Только то, что нужно узлу: bin + замыкание относительных импортов от bin/relay/exit.
node - "$PKG" "$DEST" <<'JS'
const fs = require('fs'), path = require('path');
const [pkg, dest] = process.argv.slice(2);
const src = path.join(pkg, 'src');
const seen = new Set(); const queue = ['relay-node.js', 'exit-node.js', 'socks.js', 'shadow.js', 'wire.js', 'estafeta.js'];
// импорты самого bin
// 2.1.22: bin = запускатель prizrak-vpn.mjs (страж автообновления) + node-main.mjs (сам узел)
const BINS = ['prizrak-vpn.mjs', 'node-main.mjs'];
for (const b of BINS) { const bin = fs.readFileSync(path.join(pkg, 'bin', b), 'utf8'); for (const m of bin.matchAll(/(?:from\s+|import\()'\.\.\/src\/([^']+)'/g)) queue.push(m[1]); }
while (queue.length) {
  const f = queue.shift(); if (seen.has(f)) continue; seen.add(f);
  const code = fs.readFileSync(path.join(src, f), 'utf8');
  for (const m of code.matchAll(/from\s+'\.\/([^']+)'/g)) queue.push(m[1]);
}
for (const f of [...seen].sort()) fs.copyFileSync(path.join(src, f), path.join(dest, 'src', f));
for (const b of BINS) fs.copyFileSync(path.join(pkg, 'bin', b), path.join(dest, 'bin', b));
console.log('src:', [...seen].sort().join(' '));
JS
cp "$PKG/deploy/install.sh" "$PKG/deploy/gre-tunnel.sh" "$PKG/deploy/README.md" "$PKG/deploy/package.json" "$PKG/deploy/config.relay.example.json" "$PKG/deploy/config.exit.example.json" "$DEST/"
chmod +x "$DEST/install.sh" "$DEST/gre-tunnel.sh"
mkdir -p "$OUT_DIR"
tar -C "$STAGE" -czf "$OUT_DIR/prizrak-vpn-$VER.tgz" prizrak-vpn
rm -rf "$STAGE"
echo "✅ deploy/prizrak-vpn-$VER.tgz ($(du -h "$OUT_DIR/prizrak-vpn-$VER.tgz" | cut -f1))"
echo "   обновить узел: tar xzf prizrak-vpn-$VER.tgz && cd prizrak-vpn && sudo bash install.sh relay|exit  (конфиг и ключи сохраняются)"
