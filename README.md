# Prizrak (Призрак) · v1.10.0

Децентрализованный E2E-мессенджер для свободного общения. Федерация как в
Matrix, сквозное шифрование на базе OpenPGP + Double Ratchet, и stealth-транспорт
для звонков, невидимый для DPI/ТСПУ.

История изменений — в [`CHANGELOG.md`](CHANGELOG.md).

Это **рабочий прототип + архитектурный проект**. Полная концепция —
в [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Прототип уже демонстрирует все
три опорных механизма на живом коде.

## Что умеет (v1.4.0)

- **Федерация.** Каждый поднимает свой сервер на своём домене, серверы общаются
  между собой. Идентификаторы `user:domain` (двоеточие, как в Matrix — без «@»).
- **Регистрация без телефона.** Логин `user:domain` + пароль. Админ может открыть
  или закрыть регистрацию (или включить режим по инвайт-коду).
- **Личные чаты, группы и каналы.** E2E: сервер видит только запечатанные
  конверты. OpenPGP — корень доверия и подпись ключей; Double Ratchet — forward
  secrecy; каналы/группы — fan-out по участникам (апгрейд на MLS в планах).
- **Аудио- и видеозвонки без STUN.** Оба собеседника подключаются исходящими к
  stealth-relay — обход NAT без STUN/ICE, для DPI это обычный HTTPS; медиа E2E.
- **Вложения и голосовые.** Файлы и голос шифруются на клиенте; сервер хранит
  только зашифрованный блоб, ключ едет по E2E-каналу.
- **Валюта 👻.** Кошелёк, переводы, покупка-заглушка, грант админом (аналог звёзд).
- **Пуш-уведомления.** WebSocket real-time + нативные уведомления ОС.
- **Запоминание входа.** Токен, личность и сессии хранятся на устройстве
  (safeStorage) — авто-вход без пароля после перезапуска.
- **История с ретеншном.** Сервер хранит зашифрованную историю; админ задаёт
  срок (вечно…1 день), пользовательский срок комнаты клампится к админскому.
  Несколько путей хранения + общий лимит размера.
- **Низколатентные звонки** — SRTP/Opus (20мс-пакеты + jitter) внутри
  stealth-туннеля.
- **Десктоп-клиент (Electron)** для macOS и Windows с иконкой-призраком 👻.
- **Stealth-транспорт**: «настоящий HTTPS» (принцип VLESS+Reality), без
  STUN/DTLS-сигнатур, с probe-resistance.

## Структура

```
packages/
  crypto/     # OpenPGP-идентичность + X3DH + Double Ratchet + шифрование блобов
  server/     # homeserver: федерация, аккаунты, комнаты, 👻-кошелёк, медиа, WS
  client/     # клиент-библиотека: auth, чаты, комнаты, вложения, 👻, звонки
  transport/  # stealth-транспорт против DPI + модель DPI-анализатора
  relay/      # stealth-relay для медиа звонков (без STUN)
  desktop/    # Electron-клиент (иконка 👻) для macOS и Windows
deploy/       # prizrak-deploy.sh (регистрация, admin, relay) + Caddyfile
demo/         # тесты и демонстрации
docs/ARCHITECTURE.md · docker-compose.yml
```

## Быстрый старт

```bash
npm install
npm test                 # крипто + группы/каналы + федерация + desktop-lib

# Отдельные демо:
node demo/crypto-test.js   # X3DH, Double Ratchet, out-of-order, анти-MITM
npm run demo:groups        # регистрация, группы, каналы, E2E
npm run demo               # федерация двух серверов
npm run demo:transport     # обход DPI: STUN палится, stealth проходит как HTTPS
```

### Развернуть сервер (админ)

```bash
./deploy/prizrak-deploy.sh init --domain chat.example.org --admin root --registration on
./deploy/prizrak-deploy.sh create-admin --password 'ВашПароль'   # админ + резерв имени
./deploy/prizrak-deploy.sh start                                 # держать окно открытым
./deploy/prizrak-deploy.sh ping                                  # проверить, что живой
# закрыть/открыть регистрацию:
./deploy/prizrak-deploy.sh disable-registration
```

Подробности — в [`deploy/README.md`](deploy/README.md).

### Десктоп-клиент

```bash
cd packages/desktop && npm install
npm start            # запуск в dev
npm run dist:mac     # установщик .dmg (на macOS)
npm run dist:win     # установщик .exe (на Windows)
```

Подробности — в [`packages/desktop/README.md`](packages/desktop/README.md).

## Сборка релиза

Версия хранится в `VERSION`. Собрать версионированный архив:

```bash
bash scripts/release.sh      # → releases/prizrak-<version>.zip
```

Каждое заметное изменение поднимает версию (semver) и собирается в новый архив
в `releases/`. Актуальный релиз: **1.10.0**.

## Статус и честные оговорки

Прототип — доказательство концепции, **не продакшен**. Криптореализации
учебные и требуют независимого аудита; stealth-транспорт показывает принцип, но
настоящая стойкость требует полноценного Reality/XTLS-Vision и QUIC/MASQUE.
Путь к проду расписан в `docs/ARCHITECTURE.md` (разделы 3–8). Обход блокировок
регулируется законом по-разному в разных странах — ответственность на
пользователе.

## Лицензия

Задумано как opensource для приватности и свободы общения.
