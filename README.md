# Prizrak Server

> The self-hosted **server** for the **Prizrak** end-to-end encrypted messenger. This repository is the server, not the app.

**Website:** https://prizrak.im · **Get the messenger app:** https://prizrak.im/download.html · **Server page:** https://prizrak.im/server.html

> **Just want to chat?** You don't need this. Download the Prizrak messenger app (Windows, macOS, Linux, Android) at **https://prizrak.im/download.html** and sign up on a public server.
>
> **Want to run your own server?** That's what this repository is for — read on.

**Prizrak** is a decentralized, end-to-end encrypted messenger (with voice/video calls and a built-in VPN). **Prizrak Server** is its server half: run it on your own domain and your users become part of a federation of independent servers — no central authority, your users and your infrastructure. The server only ever handles sealed envelopes, so message content is out of reach even for you as the operator.

## Features

- **Federation out of the box** — your users talk to users of any other Prizrak server right away; discovery via `/.well-known`, like email. Identifiers are `user:domain`.
- **Zero knowledge of messages** — the server stores and forwards only encrypted envelopes (OpenPGP root of trust + Double Ratchet).
- **Call relay** — a built-in relay and rendezvous for voice and video, NAT traversal without STUN, wrapped in the stealth transport; media is end-to-end encrypted.
- **Stealth transport** — looks like ordinary HTTPS (VLESS + Reality style), probe-resistant, so it keeps working under DPI.
- **Resilient delivery** — if the direct path between servers is blocked, delivery routes through hidden nodes; node and server lists propagate through the network, no static configs.
- **Self-updating** — verifies a signed update manifest (Ed25519) and SHA-256, then updates in place without touching your data or config.

## Install on Proxmox VE (one line)

On a **Proxmox VE 8+** host shell, as root:

```bash
bash -c "$(curl -fsSL https://prizrak.im/proxmox/prizrak-server.sh)"
```

This creates a Debian 13 LXC with the server, **Caddy** (automatic HTTPS via Let's Encrypt) and an admin account. A friendly dialog asks for the container resources, your domain and the admin account. Defaults: 2 vCPU / 2 GB RAM / 10 GB disk, Debian 13, unprivileged.

Requirements: a **domain** with an A record pointing to the host, and ports **80/443** reachable from the internet (Caddy issues the TLS certificate automatically). See [`proxmox/`](proxmox/).

## Manual install (Debian / Ubuntu)

Requires **Node.js 22+** (the server uses the built-in `node:sqlite`, available in Node ≥ 22.5).

```bash
# 1. unpack a server release and install dependencies
npm install --omit=dev

# 2. create the config and an admin (behind a reverse proxy, pin one port)
export PRIZRAK_CONFIG=/opt/prizrak/prizrak.config.json
./deploy/prizrak-deploy.sh init \
  --domain your.domain --admin admin --registration on \
  --relay-url wss://your.domain/_prizrak/relay \
  --store /opt/prizrak/data/store.json --storage-path /opt/prizrak/storage
./deploy/prizrak-deploy.sh create-admin --name admin --password 'YOUR_STRONG_PASSWORD'

# 3. run (put Caddy or nginx in front for TLS)
node packages/server/src/server.js
```

Health check: `curl https://your.domain/health`. A full Debian + Caddy guide is in [`docs/`](docs/).

## Links

- **Website** — https://prizrak.im
- **Get the messenger app** (Windows / macOS / Linux / Android) — https://prizrak.im/download.html
- **Changelog** — [`CHANGELOG.md`](CHANGELOG.md)
- **License** — [`LICENSE`](LICENSE)

---

# Prizrak Server (на русском)

> Самостоятельно разворачиваемый **сервер** для E2E-мессенджера **Prizrak**. Это репозиторий сервера, а не приложения.

**Сайт:** https://prizrak.im · **Скачать приложение-мессенджер:** https://prizrak.im/download.html · **Страница сервера:** https://prizrak.im/server.html

> **Просто хотите общаться?** Этот репозиторий вам не нужен. Скачайте приложение Prizrak (Windows, macOS, Linux, Android) на **https://prizrak.im/download.html** и зарегистрируйтесь на публичном сервере.
>
> **Хотите поднять свой сервер?** Для этого и нужен этот репозиторий — читайте дальше.

**Prizrak** — децентрализованный мессенджер с end-to-end шифрованием (плюс аудио/видео-звонки и встроенный VPN). **Prizrak Server** — его серверная часть: поднимите его на своём домене, и ваши пользователи становятся частью федерации независимых серверов — нет единого центра, ваши пользователи и ваша инфраструктура. Сервер работает только с запечатанными конвертами, поэтому содержимое сообщений недоступно даже вам как оператору.

## Возможности

- **Федерация из коробки** — ваши пользователи сразу общаются с пользователями любого другого сервера Prizrak; обнаружение через `/.well-known`, как у почты. Идентификаторы — `user:domain`.
- **Нулевое знание о сообщениях** — сервер хранит и пересылает только зашифрованные конверты (OpenPGP как корень доверия + Double Ratchet).
- **Релей звонков** — встроенный релей и rendezvous для аудио/видео, обход NAT без STUN, завёрнутый в stealth-транспорт; медиа шифруется end-to-end.
- **Stealth-транспорт** — выглядит как обычный HTTPS (принцип VLESS + Reality), устойчив к пробам, поэтому работает под DPI/ТСПУ.
- **Устойчивая доставка** — если прямой путь между серверами перекрыт, доставка идёт через узлы-тайники; списки узлов и серверов расходятся по сети без статических конфигов.
- **Самообновление** — проверяет подписанный манифест (Ed25519) и SHA-256, затем обновляется на месте, не трогая ваши данные и конфиг.

## Установка на Proxmox VE (одной строкой)

В шелле хоста **Proxmox VE 8+** под root:

```bash
bash -c "$(curl -fsSL https://prizrak.im/proxmox/prizrak-server.sh)"
```

Создаёт LXC-контейнер на Debian 13 с сервером, **Caddy** (автоматический HTTPS через Let's Encrypt) и учёткой администратора. Дружелюбный мастер спросит ресурсы контейнера, ваш домен и администратора. По умолчанию: 2 vCPU / 2 ГБ RAM / 10 ГБ диск, Debian 13, unprivileged.

Нужны: **домен** с A-записью на хост и открытые порты **80/443** из интернета (сертификат TLS Caddy выпустит сам). См. [`proxmox/`](proxmox/).

## Ручная установка (Debian / Ubuntu)

Нужен **Node.js 22+** (сервер использует встроенный `node:sqlite`, он есть в Node ≥ 22.5).

```bash
# 1. распакуйте серверный релиз и поставьте зависимости
npm install --omit=dev

# 2. создайте конфиг и администратора (за реверс-прокси — пин одного порта)
export PRIZRAK_CONFIG=/opt/prizrak/prizrak.config.json
./deploy/prizrak-deploy.sh init \
  --domain your.domain --admin admin --registration on \
  --relay-url wss://your.domain/_prizrak/relay \
  --store /opt/prizrak/data/store.json --storage-path /opt/prizrak/storage
./deploy/prizrak-deploy.sh create-admin --name admin --password 'ВАШ_СИЛЬНЫЙ_ПАРОЛЬ'

# 3. запуск (поставьте Caddy или nginx впереди для TLS)
node packages/server/src/server.js
```

Проверка: `curl https://your.domain/health`. Полный гайд по Debian + Caddy — в [`docs/`](docs/).

## Ссылки

- **Сайт** — https://prizrak.im
- **История изменений** — [`CHANGELOG.md`](CHANGELOG.md)
- **Лицензия** — [`LICENSE`](LICENSE)
