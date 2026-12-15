#!/usr/bin/env bash
# release-node.sh — собрать архив консольного узла-тайника (headless Prizrak-Node) в releases/prizrak-node-<ver>.zip.
# Версия — из packages/deaddrop/package.json. Структура — как у prizrak-node-2.1.8.zip (02.09.2026):
#   prizrak-node/package.json (бандл), install.sh, packages/deaddrop/** (без node_modules, data, dist),
#   packages/transport/{package.json,src,certs} — стелс-транспорт узла (stealth-front.js импортирует его).
# Запуск из корня: bash scripts/release-node.sh   → затем ./update.sh выложит его на сайт как /download/prizrak-node.zip.
# 21.09.2026: сайт полтора месяца раздавал prizrak-node.zip = 0.9.0 (24.08) — update.sh про консольный узел не знал,
# и узел 81.163.253.85 переустановили из него. Теперь update.sh берёт самый свежий releases/prizrak-node-*.zip.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
VER=$(node -p "require('./packages/deaddrop/package.json').version")
# одна версия: package.json узла = константа VERSION в node.js = настольное приложение (prizrak-node-app/package.json)
NJS_VER=$(grep -o "export const VERSION = '[^']*'" packages/deaddrop/src/node.js | sed "s/.*'\([^']*\)'.*/\1/")
[ "$NJS_VER" = "$VER" ] || { echo "❌ packages/deaddrop/package.json ($VER) и node.js VERSION ($NJS_VER) расходятся — выровняйте"; exit 1; }
if [ -f prizrak-node-app/package.json ]; then
  APP_VER=$(node -p "require('./prizrak-node-app/package.json').version")
  [ "$APP_VER" = "$VER" ] || { node -e "const fs=require('fs');const p='prizrak-node-app/package.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.version='$VER';fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');"; echo "→ версия настольного Prizrak-Node выровнена с узлом: $VER"; }
fi
OUT="releases/prizrak-node-${VER}.zip"
mkdir -p releases
STAGE="$(mktemp -d)"; DEST="$STAGE/prizrak-node"; mkdir -p "$DEST/packages"
cp -R packages/deaddrop "$DEST/packages/deaddrop"
mkdir -p "$DEST/packages/transport"
cp -R packages/transport/package.json packages/transport/src "$DEST/packages/transport/"
[ -d packages/transport/certs ] && cp -R packages/transport/certs "$DEST/packages/transport/"   # запасная пара на случай отсутствия openssl (Windows); своя генерируется при первом запуске (tls-cert.js)
cp packages/deaddrop/install.sh "$DEST/install.sh"
cat > "$DEST/package.json" <<JSON
{
  "name": "prizrak-node-bundle",
  "version": "${VER}",
  "private": true,
  "type": "module",
  "description": "Prizrak — узел-тайник (dead-drop relay) + Ghost Drive порт + стелс-транспорт. Установка/апдейт: sudo ./install.sh",
  "scripts": { "start": "node packages/deaddrop/src/node.js", "test": "npm --prefix packages/deaddrop test" },
  "dependencies": { "@noble/curves": "^1.8.1", "@noble/hashes": "^1.7.1", "@noble/ciphers": "^1.2.1", "ws": "^8.17.0" }
}
JSON
find "$DEST" -type d \( -name node_modules -o -name data -o -name dist -o -name .git \) -prune -exec rm -rf {} + 2>/dev/null || true
find "$DEST" -name '.DS_Store' -delete 2>/dev/null || true
# zip В МОНТИРОВАННУЮ папку (device bridge) падает «Operation not permitted» — зипуем во ВРЕМЕННЫЙ файл вне
# монтирования, затем копируем готовый архив в releases/ (cp — обычная запись, проходит; zip с rename — нет).
TMPZIP="$STAGE/prizrak-node-${VER}.zip"
( cd "$STAGE" && zip -r -q -X "$TMPZIP" prizrak-node )
cp -f "$TMPZIP" "$ROOT/$OUT"
rm -rf "$STAGE"
echo "✅ Консольный Prizrak-Node ${VER}: $OUT ($(du -h "$OUT" | cut -f1))"
echo "   выложить: ./update.sh (→ web/download/prizrak-node.zip и prizrak-node-${VER}.zip) и ./scripts/deploy.sh"
