#!/bin/bash
# publish-server.sh — подписать и выложить ТОЛЬКО headless-сервер (последний zip из releases/),
# не трогая десктоп/Android/Drive/узлы (их выкладывает update.sh). Затем: ./scripts/deploy.sh
# Ключ мейнтейнера — как у publish-update.mjs (~/.prizrak-keys/update-maintainer.key).
set -e
cd "$(dirname "$0")/.."
SERVER_ZIP=$(ls releases/prizrak-server-*.zip | sort -t- -k3 -V | tail -1)
SERVER_VER=$(basename "$SERVER_ZIP" .zip | sed 's/^prizrak-server-//')
[ "$SERVER_VER" = "$(tr -d '[:space:]' < VERSION)" ] || { echo "❌ последний zip ($SERVER_VER) ≠ VERSION ($(cat VERSION)) — сначала bash scripts/release-server.sh"; exit 1; }
SERVER_NOTES="Server $SERVER_VER: a repeated send of the same group message (offline queue, retry) now keeps its subfolder: if the first attempt reached the server without the subfolder tag, the repeat puts it in the right subfolder (previously the message stayed in «General» for everyone). Since 2.1.88: sign-in to Prizrak VPN (the standalone VPN app for a computer) with login and password — only for users who allowed it in Privacy; the server checks the password and gives the Bank a one-time confirmation for the computer key only (no session, no key backup), and reports every such sign-in on all the user's devices. Since 2.1.87: the Prizrak-Server app gets a dark window title bar and a thin scrollbar shown only while scrolling, like in Prizrak (the server itself is unchanged). Since 2.1.86: chat background on all devices (self-sync) and a group background set by the owner (encrypted picture, key under the group key); editing your own Favorites messages without the 48-hour window. Since 2.1.85: subfolder owners now manage a subfolder, and «only owners can write» is a separate switch (existing subfolders with owners keep working as before; older clients see correct rights); a subfolder owner changes its name, who writes and comments. Since 2.1.84: subfolder owners (only they and the group owner post in the subfolder and nested ones; an owner posts even in a read-only group or as a channel subscriber, renames the subfolder, switches its comments, deletes posts and comments in it) and comments for a single subfolder (in a closed subfolder encrypted with its key, only its readers get them). Since 2.1.83: comments on posts in channels and shared-key groups."
node scripts/publish-update.mjs "$SERVER_VER" --notes "$SERVER_NOTES" \
  --server "$SERVER_ZIP" --base-url https://prizrak.im/download --out manifest-server-headless.json
for d in web/download prizrak-bank/download; do
  mkdir -p "$d"
  cp -p "$SERVER_ZIP" "$d/"; cp -p "$SERVER_ZIP" "$d/prizrak-server.zip"
  cp -p dist/manifest-server-headless.json "$d/manifest-server-headless.json"
done
# Канал обновлений на зеркалах (download.prizrak.im — первый в списке у серверов): пакет в корень, манифест в api/.
MIR=dist/update-mirror; mkdir -p "$MIR/api"
cp -p "$SERVER_ZIP" "$MIR/"; cp -p dist/manifest-server-headless.json "$MIR/api/manifest-server-headless.json"
node scripts/make-sha256sums.mjs web/download prizrak-bank/download || echo "⚠️  SHA256SUMS не собраны"
echo "✅ headless-сервер $SERVER_VER: манифест подписан, zip выложен в web/download и prizrak-bank/download"
echo "   дальше: ./scripts/deploy.sh"
