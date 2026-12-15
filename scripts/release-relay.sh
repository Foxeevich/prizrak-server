#!/usr/bin/env bash
# release-relay.sh — собрать архив ноды Prizrak-UDP-relay (rendezvous + UDP-реле звонков) в
#   releases/prizrak-udp-relay-<ver>.zip. Версия — из packages/relay/package.json.
# Структура (как у prizrak-node): prizrak-udp-relay/{package.json (бандл), install.sh, packages/relay/**}.
# Ставится на отдельной дешёвой VPS: sudo ./install.sh (см. шапку install.sh). Нода сама регистрируется на
# домашнем сервере и обновляется с зеркал. Выложить: ./update.sh (→ /download/prizrak-udp-relay.zip + манифест).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
VER=$(node -p "require('./packages/relay/package.json').version")
OUT="releases/prizrak-udp-relay-${VER}.zip"
mkdir -p releases
STAGE="$(mktemp -d)"; DEST="$STAGE/prizrak-udp-relay"; mkdir -p "$DEST/packages/relay"
cp -R packages/relay/src packages/relay/bin "$DEST/packages/relay/"
cp packages/relay/package.json "$DEST/packages/relay/package.json"
cp packages/relay/install.sh "$DEST/install.sh"
cat > "$DEST/package.json" <<JSON
{
  "name": "prizrak-udp-relay-bundle",
  "version": "${VER}",
  "private": true,
  "type": "module",
  "description": "Prizrak — UDP-нода звонков (rendezvous + udp-relay) с саморегистрацией и автообновлением. Установка/апдейт: sudo ./install.sh",
  "scripts": { "start": "node packages/relay/bin/udp-vps.mjs" },
  "dependencies": { "@noble/curves": "^1.8.1", "@noble/hashes": "^1.7.1" }
}
JSON
find "$DEST" -type d \( -name node_modules -o -name data -o -name dist -o -name .git \) -prune -exec rm -rf {} + 2>/dev/null || true
find "$DEST" -name '.DS_Store' -delete 2>/dev/null || true
rm -f "$OUT" 2>/dev/null || true
( cd "$STAGE" && zip -r -q -X "$ROOT/$OUT" prizrak-udp-relay )
rm -rf "$STAGE"
echo "✅ Prizrak-UDP-relay ${VER}: $OUT ($(du -h "$OUT" | cut -f1))"
echo "   выложить: ./update.sh (→ web/download/prizrak-udp-relay.zip и prizrak-udp-relay-${VER}.zip + подписанный manifest-udp-relay.json)"
