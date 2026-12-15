# Prizrak homeserver на Debian 12 + Caddy (SSL) + свой сайт

Полный набор команд, чтобы поднять сервер `ru.prizrak.im`, который работает **так же
как `prizrak.im`**: домашний сервер (мессенджер + звонки) и рядом свой веб-сайт со
страницей загрузки — всё на одном домене, автоматический HTTPS от Let's Encrypt.

Схема: **Caddy на 443** отдаёт сайт (статика из `web/`) и проксирует API-namespace
(`/_prizrak/*`, `/.well-known/prizrak/*`, `/health`) на **homeserver `127.0.0.1:8801`**.
Звонки идут через WSS-relay `wss://ru.prizrak.im/_prizrak/relay` (тот же 443, тот же
процесс сервера) — отдельные порты не нужны. Федерация с `prizrak.im` — автоматом по
`https://<домен>` (реальный DNS+TLS), никаких resolver-записей в проде не требуется.

Замените в командах только: **`ru.prizrak.im`** (домен) и **`ВАШ_СИЛЬНЫЙ_ПАРОЛЬ`**.

---

## 0. DNS (сделать заранее, до выпуска сертификата)
На DNS-хостинге домена `prizrak.im` добавьте запись поддомена на IP этого сервера:

```
A    ru    <ПУБЛИЧНЫЙ_IP_СЕРВЕРА>
```
Проверьте, что имя резолвится (может занять до нескольких минут/часов):
```bash
dig +short ru.prizrak.im    # должен вернуть ваш IP
```
Если поддомен за Cloudflare — можно оставить «серое облако» (DNS only). Если включаете
проксирование (оранжевое) — Cloudflare сам даст внешний TLS, но Caddy всё равно нужен
для сайта+API; тогда в Cloudflare режим SSL поставьте **Full (strict)**. Проще всего
для старта — **DNS only**, чтобы Caddy сам выпустил сертификат.

---

## 1. Базовая подготовка сервера (под root)
```bash
apt update && apt -y upgrade
apt -y install curl unzip rsync ufw ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https build-essential

# Firewall: только SSH + web
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
```

## 2. Node.js 22 LTS (NodeSource)
Сервер использует встроенный `node:sqlite` — он есть только в **Node ≥ 22.5** (22 LTS или 24).
Node 18/20 не подойдёт (упадёт `No such built-in module: node:sqlite`).
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt -y install nodejs
node -v      # v22.x  (флаг --experimental-sqlite НЕ нужен — сервер сам глушит ExperimentalWarning)
```
> Уже стоит Node 20? Та же команда обновит на месте: `curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt -y install nodejs`.

## 3. Caddy (официальный репозиторий)
```bash
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list
apt update && apt -y install caddy
caddy version
```

---

## 4. Код сервера и сайт

На **вашем Маке** (в репозитории `1-Prizrak`) соберите свежий серверный архив и
подготовьте сайт:
```bash
# на Маке, в корне 1-Prizrak:
bash scripts/release-server.sh              # → releases/prizrak-server-<версия>.zip
# зальём на сервер архив сервера и папку сайта:
scp releases/prizrak-server-*.zip root@ru.prizrak.im:/root/
rsync -az --delete web/ root@ru.prizrak.im:/opt/prizrak-web/
```

На **сервере** распакуйте и поставьте зависимости:
```bash
mkdir -p /opt/prizrak
unzip -o /root/prizrak-server-*.zip -d /opt/prizrak
# внутри будет каталог prizrak-server-<версия> — перенесём его содержимое в /opt/prizrak/app
SRC=$(ls -d /opt/prizrak/prizrak-server-*/ | head -1)
mkdir -p /opt/prizrak/app && rsync -a "$SRC" /opt/prizrak/app/ && rm -rf "$SRC"
cd /opt/prizrak/app
npm install --omit=dev        # только @noble/*, openpgp, ws — нативной сборки нет
mkdir -p /opt/prizrak/data /opt/prizrak/storage
```

---

## 5. Конфиг homeserver'а
Создаём `prizrak.config.json` через штатный скрипт. **Важно:** `relayUrl` задаём как
WSS на 443 (через Caddy), а НЕ stealth — тогда звонки идут по тому же домену/сертификату.
```bash
cd /opt/prizrak/app
export PRIZRAK_CONFIG=/opt/prizrak/prizrak.config.json

./deploy/prizrak-deploy.sh init \
  --domain ru.prizrak.im \
  --admin root \
  --registration on \
  --relay-url wss://ru.prizrak.im/_prizrak/relay \
  --store /opt/prizrak/data/store.json \
  --storage-path /opt/prizrak/storage \
  --storage-max-gb 50
```
**ОБЯЗАТЕЛЬНО за Caddy:** пиним порт сервера в **один** — только `8801`. Иначе сервер по
умолчанию слушает целый список (`8801, 443, 80, 993, …` — «stealth»-режим для работы без
прокси) и **займёт 443**, из-за чего Caddy не сможет на него сесть (`bind: address already
in use`). Caddy должен единолично владеть 443/80, сервер — сидеть на 8801 за ним:
```bash
node -e 'const f="/opt/prizrak/prizrak.config.json";const o=require(f);o.port=8801;o.ports=[8801];require("fs").writeFileSync(f,JSON.stringify(o,null,2));console.log("ports =",JSON.stringify(o.ports))'
```

Проверьте (в строке запуска должен слушаться ОДИН порт 8801):
```bash
./deploy/prizrak-deploy.sh status
```

Создаём администратора (ник можно любой, не обязательно root):
```bash
./deploy/prizrak-deploy.sh create-admin --name root --password 'ВАШ_СИЛЬНЫЙ_ПАРОЛЬ'
```

> Регистрацию можно закрыть в любой момент:
> `PRIZRAK_CONFIG=/opt/prizrak/prizrak.config.json ./deploy/prizrak-deploy.sh disable-registration && systemctl restart prizrak`
> (по инвайтам: при init добавьте `--invite-code КОД`).

---

## 6. systemd-сервис (автозапуск, рестарт)
Запускаем **node напрямую** по конфигу (не через `deploy.sh start`, чтобы он не
переписывал `relayUrl` на stealth). Relay WSS поднимается внутри процесса сервера сам.
```bash
cat > /etc/systemd/system/prizrak.service <<'UNIT'
[Unit]
Description=Prizrak homeserver (ru.prizrak.im)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/prizrak/app
Environment=PRIZRAK_CONFIG=/opt/prizrak/prizrak.config.json
Environment=NODE_ENV=production
ExecStart=/usr/bin/node /opt/prizrak/app/packages/server/src/server.js
Restart=always
RestartSec=3
# защита процесса
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=/opt/prizrak
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable --now prizrak
systemctl status prizrak --no-pager
# локальная проверка API:
curl -s http://127.0.0.1:8801/health    # → {"ok":true,"domain":"ru.prizrak.im","version":"..."}
```

---

## 7. Caddy: сайт + API + автоматический SSL
Один домен: статика сайта из `/opt/prizrak-web`, API-пути — на homeserver. Caddy сам
получит и продлит сертификат Let's Encrypt. WebSocket (`/_prizrak/ws`, `/_prizrak/relay`)
Caddy проксирует автоматически.
```bash
cat > /etc/caddy/Caddyfile <<'CADDY'
ru.prizrak.im {
    encode zstd gzip

    # ── API homeserver'а: клиент-сервер, федерация, WS, relay звонков, discovery ──
    # /oauth/* и /.well-known/openid-configuration — «Войти через Призрак» (2.1.68). Нужны ТОЛЬКО там,
    # где в конфиге сервера "oauthProvider": true (prizrak.im); на остальных серверах безвредны (404).
    # Страница /oauth.html — статика сайта, под /oauth/* не попадает.
    @api path /_prizrak/* /.well-known/prizrak/* /health /oauth/* /.well-known/openid-configuration
    handle @api {
        reverse_proxy 127.0.0.1:8801
    }

    # ── Всё остальное — статический сайт (как у prizrak.im) ──
    handle {
        root * /opt/prizrak-web
        try_files {path} {path}/ /index.html
        file_server
    }

    header {
        Strict-Transport-Security "max-age=31536000;"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "strict-origin-when-cross-origin"
    }
}
CADDY

caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
systemctl status caddy --no-pager
```

---

## 8. Проверка
```bash
# сертификат и сайт
curl -I https://ru.prizrak.im/                     # 200, сайт отдаётся
# discovery-эндпоинт (федерация)
curl -s https://ru.prizrak.im/.well-known/prizrak/server
# health через Caddy
curl -s https://ru.prizrak.im/health               # {"ok":true,...}
# WSS-relay отвечает на upgrade (101) — быстрый тест «живости»
curl -s -o /dev/null -w "%{http_code}\n" -H "Connection: Upgrade" -H "Upgrade: websocket" \
     -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: x3JJHMbDL1EzLkh9GBhXDw==" \
     https://ru.prizrak.im/_prizrak/relay          # ожидаем 101/426/400 (не 404/502)
```
В браузере откройте `https://ru.prizrak.im/` — должен открыться сайт со страницей
загрузки. В клиенте (десктоп/мобилка) при входе выберите сервер **`ru.prizrak.im`**
(он уже в списке начиная с 2.1.41) и зарегистрируйтесь как `имя:ru.prizrak.im`.

---

## 9. Звонки и федерация — что уже работает
- **Звонки** между `ru.prizrak.im` и `prizrak.im` (и любыми другими) идут через
  WSS-relay звонящего на 443. Ничего дополнительно открывать не надо — только 443.
- **Федерация**: сообщение `alice:ru.prizrak.im → bob:prizrak.im` доставляется
  автоматически — сервер резолвит чужой домен в `https://<домен>` по реальному DNS+TLS.
  Никакого `resolver` в конфиге для публичных доменов не нужно.
- Требование: клиенты и оба сервера должны быть на совместимых версиях (у вас уже 2.1.x).

## 10. Эксплуатация (шпаргалка)
```bash
# логи сервера / caddy
journalctl -u prizrak -f
journalctl -u caddy -f

# перезапуск после правки конфига
systemctl restart prizrak
systemctl reload caddy

# обновление кода сервера (с Мака собрать zip и залить, затем):
systemctl stop prizrak
# распаковать новый архив в /opt/prizrak/app (как в шаге 4), npm install --omit=dev
systemctl start prizrak

# обновить сайт (с Мака):
#   rsync -az --delete web/ root@ru.prizrak.im:/opt/prizrak-web/   → и всё, Caddy отдаёт сразу

# хранилище медиа
PRIZRAK_CONFIG=/opt/prizrak/prizrak.config.json /opt/prizrak/app/deploy/prizrak-deploy.sh storage-max 100
```

## Заметки по безопасности
- Не коммитьте `prizrak.config.json` и `/opt/prizrak/data` в git — там БД и настройки.
- Для регистрации по приглашениям используйте `--invite-code` при init.
- Регулярный бэкап: `/opt/prizrak/data/store.json` (+ `/opt/prizrak/storage`, если важны медиа).
- Обновляйте систему: `apt update && apt upgrade`. Caddy сам продлевает сертификат.
