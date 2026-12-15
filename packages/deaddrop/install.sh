#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Prizrak node — установщик И апдейтер узла (Linux + systemd).
# Ставит/обновляет узел-тайник в /opt/prizrak-node и сервис prizrak-node.
#
#   sudo ./install.sh                      # обычная установка/обновление
#   DD_DRIVE=0 sudo ./install.sh           # БЕЗ Ghost Drive порта (по умолчанию с 2.1.9 он включён: WS /drive/v1)
#   DD_WAN_IP=1.2.3.4 sudo ./install.sh    # задать внешний адрес без вопросов
#   DD_SEEDS=http://узел:8820 sudo ./install.sh   # войти в сеть через сид
#   DD_AUTOUPDATE=0 sudo ./install.sh      # без автообновления (по умолчанию узел сам обновляется с зеркал)
#
# С 2.1.9 узел ОБНОВЛЯЕТСЯ САМ: раз в 60–120 мин спрашивает download.prizrak.im (запасные prizrak.im, ru.prizrak.im),
# ставит подписанный пакет и перезапускается; после трёх неудачных стартов откатывается. Для этого юнит даёт
# сервису право писать в свой каталог (ReadWritePaths) и Restart=always — старые узлы (≤2.1.8) нужно один раз
# переустановить этим скриптом, дальше руками ничего не надо.
#
# Переустановка/апдейт безопасны: данные и идентичность узла (data/) сохраняются.
# Скрипт САМ ставит зависимости (npm install) и выставляет права — то, чего не хватало.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail
export PATH="/usr/sbin:/sbin:/usr/local/sbin:$PATH"  # Debian/минимальные образы: useradd/systemctl/nologin лежат в sbin, которого у root может не быть в PATH

INSTALL_DIR=/opt/prizrak-node
SERVICE=prizrak-node
RUN_USER=prizrak
PORT="${DD_PORT:-8820}"
SRC="$(cd "$(dirname "$0")" && pwd)"

# 1. root
if [ "$(id -u)" -ne 0 ]; then echo "Запустите через sudo:  sudo ./install.sh"; exit 1; fi

# 1b. проверка раскладки бандла (install.sh должен лежать рядом с packages/deaddrop)
if [ ! -f "$SRC/packages/deaddrop/src/node.js" ]; then
  echo "✗ Рядом со скриптом нет packages/deaddrop/src/node.js."
  echo "  Запускайте install.sh из КОРНЯ распакованного архива prizrak-node/."
  exit 1
fi

# 2. systemd
command -v systemctl >/dev/null 2>&1 || { echo "Нужен systemd (systemctl не найден)."; exit 1; }

# 3. Node.js 18+
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js не найден. Установите Node.js 18+ и повторите. Например (Debian/Ubuntu):"
  echo "  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs"
  exit 1
fi
NODE_BIN="$(command -v node)"
# unzip — нужен автообновлению (пакет — zip с сайта)
if ! command -v unzip >/dev/null 2>&1; then
  echo "→ ставлю unzip (нужен автообновлению)…"
  (apt-get install -y unzip >/dev/null 2>&1 || yum install -y unzip >/dev/null 2>&1 || dnf install -y unzip >/dev/null 2>&1) || echo "⚠ unzip не установился — автообновление не сможет распаковать пакет (поставьте вручную)"
fi
NODE_MAJ="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJ" -ge 18 ] || { echo "Нужен Node.js 18+, а установлен $(node -v)."; exit 1; }
echo "→ Node: $NODE_BIN ($(node -v))"

# 3b. LAN / WAN.
#   Нода СЛУШАЕТ на LAN (DD_HOST=0.0.0.0 — все интерфейсы), а в реестр отдаёт WAN-адрес
#   (DD_PUBLIC) — ВНЕШНИЙ ip:порт, на который проброшен порт. За NAT/VPN указывайте явно:
#       DD_WAN_IP=81.163.253.85 sudo ./install.sh   (внешний порт: DD_WAN_PORT=...)
LAN_HOST="${DD_HOST:-0.0.0.0}"
WAN_PORT="${DD_WAN_PORT:-$PORT}"
PUB_URL=""
if [ -n "${DD_PUBLIC:-}" ]; then
  PUB_URL="${DD_PUBLIC%/}"; echo "→ WAN (DD_PUBLIC задан): ${PUB_URL}"
elif [ -n "${DD_WAN_IP:-}" ]; then
  PUB_URL="http://${DD_WAN_IP}:${WAN_PORT}"; echo "→ WAN: ${PUB_URL}"
else
  GUESS="$(curl -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)"
  printf '%s' "$GUESS" | grep -qE '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' || GUESS=""
  if [ -t 0 ]; then
    echo
    echo "─── Внешний (WAN) адрес узла ───────────────────────────────────────────"
    echo "На него проброшен порт; сервер по нему достукивается до узла и метит online."
    echo "За NAT/VPN вводите ВНЕШНИЙ IP, не локальный."
    [ -n "$GUESS" ] && echo "Автоподсказка (проверьте!): $GUESS"
    read -rp "Внешний IP узла${GUESS:+ [$GUESS]}: " ANS
    ANS="${ANS:-$GUESS}"
    if printf '%s' "$ANS" | grep -qE '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'; then
      read -rp "Внешний порт [${WAN_PORT}]: " PANS
      PANS="${PANS:-$WAN_PORT}"
      PUB_URL="http://${ANS}:${PANS}"
      echo "→ WAN: ${PUB_URL}  ·  LAN: ${LAN_HOST}:${PORT}"
    else
      echo "⚠ IP не распознан — нода будет OFFLINE, пока не впишете DD_PUBLIC в юнит."
    fi
  else
    echo "⚠ Нет терминала для ввода. Задайте: DD_WAN_IP=внешний_ip sudo ./install.sh"
  fi
fi
if [ -n "$PUB_URL" ]; then PUB_LINE="Environment=DD_PUBLIC=${PUB_URL}"; else PUB_LINE="# Environment=DD_PUBLIC=http://ВАШ_ВНЕШНИЙ_IP:${PORT}  # WAN — впишите вручную, иначе offline"; fi

# Сиды сети (через кого войти).
if [ -n "${DD_SEEDS:-}" ]; then
  SEEDS_LINE="Environment=DD_SEEDS=${DD_SEEDS}"; echo "→ сиды: ${DD_SEEDS}"
else
  SEEDS_LINE="# Environment=DD_SEEDS=http://известный-узел:${PORT}  # чтобы войти в сеть — впишите сид"
fi

# Ghost Drive порт (приём воркеров Prizrak-Drive по WS /drive/v1). С 2.1.9 ВКЛЮЧЁН ПО УМОЛЧАНИЮ (Fox 21.09:
# узлы ставили без флага — и Prizrak-Drive к ним не цеплялся). Выключить: DD_DRIVE=0 sudo ./install.sh
if [ "${DD_DRIVE:-1}" != "0" ] && [ "${DD_DRIVE:-1}" != "false" ]; then
  DRIVE_LINE="Environment=DD_DRIVE=1"
  [ -n "${DD_DRIVE_PORT:-}" ] && DRIVE_LINE="${DRIVE_LINE}
Environment=DD_DRIVE_PORT=${DD_DRIVE_PORT}"
  echo "→ Ghost Drive порт включён (по умолчанию; выключить: DD_DRIVE=0)"
else
  DRIVE_LINE="Environment=DD_DRIVE=0  # Ghost Drive порт выключен (DD_DRIVE=0 при установке)"
  echo "→ Ghost Drive порт ВЫКЛЮЧЕН (DD_DRIVE=0)"
fi

# 4. системный пользователь
if ! id "$RUN_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "$RUN_USER" 2>/dev/null \
    || useradd --system --no-create-home --shell /sbin/nologin "$RUN_USER"
  echo "→ создан системный пользователь $RUN_USER"
fi

# 5. остановить старый сервис (при обновлении) — data сохраняем
systemctl stop "$SERVICE" 2>/dev/null || true

# 6. копируем код (data/ не трогаем)
mkdir -p "$INSTALL_DIR"
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete --exclude 'data' --exclude 'install.sh' --exclude '.git' "$SRC"/ "$INSTALL_DIR"/
else
  find "$INSTALL_DIR" -mindepth 1 -maxdepth 1 ! -name data -exec rm -rf {} +
  cp -a "$SRC"/. "$INSTALL_DIR"/
  rm -f "$INSTALL_DIR/install.sh"
fi

# 7. зависимости (prod) — ОБЯЗАТЕЛЬНО: без этого нет ws → узел не стартует
echo "→ npm install (prod)…"
( cd "$INSTALL_DIR" && npm install --omit=dev --no-audit --no-fund )

# 8. каталог данных + ВЛАДЕЛЕЦ ВСЕГО каталога сервисному пользователю.
#    Критично: код из архива может прийти с правами 700/root — тогда сервис (User=prizrak)
#    не прочитает node.js (MODULE_NOT_FOUND). chown всего каталога это чинит раз и навсегда.
mkdir -p "$INSTALL_DIR/data"
chown -R "$RUN_USER":"$RUN_USER" "$INSTALL_DIR"
find "$INSTALL_DIR" -type d -exec chmod u+rwx,go+rx {} + 2>/dev/null || true

# 8b. автообновление (2.1.9+): включено, если не сказано DD_AUTOUPDATE=0
if [ "${DD_AUTOUPDATE:-1}" = "0" ]; then AUTOUPD_LINE="Environment=DD_AUTOUPDATE=0"; echo "→ автообновление ВЫКЛЮЧЕНО (DD_AUTOUPDATE=0)"
else AUTOUPD_LINE="# Environment=DD_AUTOUPDATE=0  # выключить автообновление с зеркал"; echo "→ автообновление с зеркал включено (download.prizrak.im → prizrak.im → ru.prizrak.im)"; fi

# 9. systemd unit
cat > "/etc/systemd/system/$SERVICE.service" <<UNIT
[Unit]
Description=Prizrak hidden node (dead-drop relay)
Documentation=https://github.com/Foxeevich/prizrak
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
Group=$RUN_USER
WorkingDirectory=$INSTALL_DIR
Environment=DD_DATA=$INSTALL_DIR/data
Environment=DD_HOST=$LAN_HOST
Environment=DD_PORT=$PORT
$PUB_LINE
$SEEDS_LINE
$DRIVE_LINE
$AUTOUPD_LINE
# Автообновление пишет в свой каталог (packages/, package.json, node_modules) и в data/.update; npm — кэш в data/.
Environment=HOME=$INSTALL_DIR/data
Environment=npm_config_cache=$INSTALL_DIR/data/npm-cache
# Удалённый доступ к /status по секретному ключу (SSH-туннель безопаснее):
# Environment=DD_STATUS_KEY=придумайте_длинный_секрет
ExecStart=$NODE_BIN packages/deaddrop/src/node.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$INSTALL_DIR

[Install]
WantedBy=multi-user.target
UNIT

# 10. запуск
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1 || true
systemctl restart "$SERVICE"

# 11. дождаться ID и показать
echo "→ жду старта узла…"
IDFILE="$INSTALL_DIR/data/node-id.txt"
for _ in $(seq 1 20); do [ -s "$IDFILE" ] && break; sleep 0.5; done

echo
echo "════════════════════════════════════════════════════════════════════════"
if systemctl is-active --quiet "$SERVICE" && [ -s "$IDFILE" ]; then
  echo "  ✅ Узел работает.  NODE ID (для регистрации):"
  echo
  echo "     $(cat "$IDFILE")"
else
  echo "  ⚠ Узел не поднялся. Смотрите: journalctl -u $SERVICE -n 30 --no-pager"
fi
echo "════════════════════════════════════════════════════════════════════════"
echo
echo "Проверка:   curl http://127.0.0.1:$PORT/dd/health   (поле update — состояние автообновления)"
echo "Лог:        journalctl -u $SERVICE -f"
echo "Код привязки к аккаунту:  curl \"http://127.0.0.1:$PORT/dd/claim?user=ВАШ_НИК:ДОМЕН\""
if [ "${DD_DRIVE:-1}" != "0" ] && [ "${DD_DRIVE:-1}" != "false" ]; then
  echo "Ghost Drive: в логе должно быть «Ghost Drive порт включён: WS /drive/v1»."
fi
echo
