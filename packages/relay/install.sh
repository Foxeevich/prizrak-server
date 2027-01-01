#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Prizrak UDP-relay — установщик И апдейтер ноды звонков (Linux + systemd).
# Ставит/обновляет на ОТДЕЛЬНОЙ дешёвой VPS две UDP-службы: rendezvous («наш STUN») + UDP-реле медиа.
# Нода сама регистрируется на домашнем сервере и появляется в его админке; можно поднять несколько — будет флот.
#
# Зачем отдельная VPS: основной домашний сервер часто за Cloudflare — UDP на него не доходит. Тогда звонки
# ходят через эти ноды. Если основной сервер НЕ за Cloudflare — пакет НЕ нужен: сервер сам слушает те же порты.
#
#   URP_SERVER=https://ваш-домен URP_TOKEN=<токен из админки сервера: Звонки → Токен UDP-нод> \
#   URP_PUBLIC_HOST=<внешний IP этой VPS> sudo ./install.sh
#
#   свои порты:          PRIZRAK_RENDEZVOUS_PORT=9001 PRIZRAK_UDP_RELAY_PORT=9002 ... sudo ./install.sh
#   без автообновления:  URP_AUTOUPDATE=0 ... sudo ./install.sh
#
# Сервис БЕЗ СОСТОЯНИЯ (трафик E2E-зашифрован — нода видит только шифртекст). data/ нужен лишь автообновлению.
# Переустановка/апдейт безопасны. Сервис перезапускается сам (Restart=always) и стартует при ребуте VPS.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

INSTALL_DIR=/opt/prizrak-udp-relay
SERVICE=prizrak-udp-relay
RUN_USER=prizrak
RZ_PORT="${PRIZRAK_RENDEZVOUS_PORT:-8811}"
UR_PORT="${PRIZRAK_UDP_RELAY_PORT:-8812}"
SRC="$(cd "$(dirname "$0")" && pwd)"

# 1. root
if [ "$(id -u)" -ne 0 ]; then echo "Запустите через sudo:  sudo ./install.sh"; exit 1; fi

# 1b. раскладка бандла
if [ ! -f "$SRC/packages/relay/bin/udp-vps.mjs" ]; then
  echo "✗ Рядом со скриптом нет packages/relay/bin/udp-vps.mjs."
  echo "  Запускайте install.sh из КОРНЯ распакованного архива prizrak-udp-relay/."
  exit 1
fi

# 2. systemd + Node 18+
command -v systemctl >/dev/null 2>&1 || { echo "Нужен systemd (systemctl не найден)."; exit 1; }
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js не найден. Установите Node.js 18+ и повторите. Например (Debian/Ubuntu):"
  echo "  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs"
  exit 1
fi
NODE_BIN="$(command -v node)"
NODE_MAJ="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJ" -ge 18 ] || { echo "Нужен Node.js 18+, а установлен $(node -v)."; exit 1; }
# unzip — нужен автообновлению (пакет — zip с зеркала)
command -v unzip >/dev/null 2>&1 || (apt-get install -y unzip >/dev/null 2>&1 || yum install -y unzip >/dev/null 2>&1 || dnf install -y unzip >/dev/null 2>&1) || echo "⚠ unzip не установился — автообновление не распакует пакет (поставьте вручную)"
echo "→ Node: $NODE_BIN ($(node -v));  порты: rendezvous ${RZ_PORT}/udp, реле ${UR_PORT}/udp"

# 2b. параметры регистрации. Одна нода может обслуживать НЕСКОЛЬКО домашних серверов (у каждого свой токен от его
#     админа). URP_SERVERS="https://a.ru|ТОКЕН_A ; https://b.ru|ТОКЕН_B" — пары URL|ТОКЕН через ';'. Либо один
#     сервер: URP_SERVER + URP_TOKEN. URP_COUNTRY=RU — страна ноды (ISO-2); пусто — определим по IP.
SERVERS="${URP_SERVERS:-}"; SERVER_URL="${URP_SERVER:-}"; TOKEN="${URP_TOKEN:-}"; PUBLIC_HOST="${URP_PUBLIC_HOST:-}"; COUNTRY="${URP_COUNTRY:-}"
if [ -z "$PUBLIC_HOST" ]; then
  GUESS="$(curl -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)"
  printf '%s' "$GUESS" | grep -qE '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' && PUBLIC_HOST="$GUESS"
fi
if [ -z "$COUNTRY" ]; then
  COUNTRY="$(curl -fsS --max-time 8 'http://ip-api.com/line/?fields=countryCode' 2>/dev/null | tr -d '[:space:]' | grep -iE '^[A-Z]{2}$' || true)"
fi
COUNTRY="$(printf '%s' "$COUNTRY" | tr '[:lower:]' '[:upper:]' | tr -cd 'A-Z' | cut -c1-2)"
[ -n "$COUNTRY" ] && echo "→ страна ноды: $COUNTRY (переопределить: URP_COUNTRY=XX)"
if [ -z "$SERVERS" ] && { [ -z "$SERVER_URL" ] || [ -z "$TOKEN" ]; }; then
  echo "⚠ URP_SERVERS (или URP_SERVER+URP_TOKEN) не заданы — нода НЕ будет саморегистрироваться."
  echo "  Возьмите токен в админке каждого сервера (Звонки → UDP-ноды → Токен) и переустановите с ним."
fi

# 3. системный пользователь
if ! id "$RUN_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "$RUN_USER" 2>/dev/null \
    || useradd --system --no-create-home --shell /sbin/nologin "$RUN_USER"
  echo "→ создан системный пользователь $RUN_USER"
fi

# 4. остановить старый сервис
systemctl stop "$SERVICE" 2>/dev/null || true

# 5. копируем код (data/ сохраняем — там кэш автообновления)
mkdir -p "$INSTALL_DIR"
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete --exclude 'data' --exclude 'install.sh' --exclude '.git' "$SRC"/ "$INSTALL_DIR"/
else
  find "$INSTALL_DIR" -mindepth 1 -maxdepth 1 ! -name data -exec rm -rf {} +
  cp -a "$SRC"/. "$INSTALL_DIR"/
  rm -f "$INSTALL_DIR/install.sh"
fi

# 6. зависимости (prod): @noble/* для проверки подписи автообновления
echo "→ npm install (prod)…"
( cd "$INSTALL_DIR" && npm install --omit=dev --no-audit --no-fund )

# 7. данные + владелец всего каталога сервисному пользователю (архив мог прийти с правами root/700)
mkdir -p "$INSTALL_DIR/data"
chown -R "$RUN_USER":"$RUN_USER" "$INSTALL_DIR"
find "$INSTALL_DIR" -type d -exec chmod u+rwx,go+rx {} + 2>/dev/null || true

# 8. firewall (лучшее усилие)
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi active; then
  ufw allow "${RZ_PORT}"/udp >/dev/null 2>&1 || true; ufw allow "${UR_PORT}"/udp >/dev/null 2>&1 || true
  echo "→ ufw: открыл UDP ${RZ_PORT} и ${UR_PORT}"
else
  echo "→ firewall не ufw/не активен — откройте UDP ${RZ_PORT} и ${UR_PORT} сами (панель провайдера / Security Group)"
fi

# 8b. автообновление
if [ "${URP_AUTOUPDATE:-1}" = "0" ]; then AUTOUPD_LINE="Environment=URP_AUTOUPDATE=0"; echo "→ автообновление ВЫКЛЮЧЕНО (URP_AUTOUPDATE=0)"
else AUTOUPD_LINE="# Environment=URP_AUTOUPDATE=0  # выключить автообновление"; echo "→ автообновление с зеркал включено (download.prizrak.im → prizrak.im → ru.prizrak.im)"; fi

# 9. systemd unit — автозапуск при загрузке и перезапуск при падении; ReadWritePaths — чтобы автообновление писало в свой каталог
cat > "/etc/systemd/system/$SERVICE.service" <<UNIT
[Unit]
Description=Prizrak UDP relay node for calls (rendezvous + media relay)
Documentation=https://github.com/Foxeevich/prizrak
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
WorkingDirectory=$INSTALL_DIR
Environment=PRIZRAK_RENDEZVOUS_PORT=$RZ_PORT
Environment=PRIZRAK_UDP_RELAY_PORT=$UR_PORT
Environment=URP_SERVER=$SERVER_URL
Environment=URP_TOKEN=$TOKEN
Environment=URP_PUBLIC_HOST=$PUBLIC_HOST
$AUTOUPD_LINE
# npm при автообновлении кладёт кэш в data/
Environment=HOME=$INSTALL_DIR/data
Environment=npm_config_cache=$INSTALL_DIR/data/npm-cache
ExecStart=$NODE_BIN packages/relay/bin/udp-vps.mjs
Restart=always
RestartSec=3
SuccessExitStatus=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$INSTALL_DIR

[Install]
WantedBy=multi-user.target
UNIT

# 10. запуск + автозагрузка
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1 || true
systemctl restart "$SERVICE"

sleep 0.8
echo
echo "════════════════════════════════════════════════════════════════════════"
if systemctl is-active --quiet "$SERVICE"; then
  echo "  ✅ Нода UDP-реле звонков работает (автозапуск при ребуте включён)."
else
  echo "  ⚠ Сервис не поднялся. Смотрите: journalctl -u $SERVICE -n 30 --no-pager"
fi
echo "────────────────────────────────────────────────────────────────────────"
if [ -n "$SERVER_URL" ] && [ -n "$TOKEN" ]; then
  echo "  Нода регистрируется на: $SERVER_URL"
  echo "  Внешний адрес (клиентам): ${PUBLIC_HOST:-<по входящему IP>}  порты ${RZ_PORT}/${UR_PORT}"
  echo "  Через минуту она появится в админке сервера: Звонки → UDP-ноды."
else
  echo "  Саморегистрация выключена. Впишите в админке сервера вручную:"
  echo "      Хост/IP: ${PUBLIC_HOST:-<внешний IP этой VPS>}   порты ${RZ_PORT}/${UR_PORT}"
fi
echo "════════════════════════════════════════════════════════════════════════"
echo
echo "Лог:     journalctl -u $SERVICE -f"
echo "Статус:  systemctl status $SERVICE --no-pager"
