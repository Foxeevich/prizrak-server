#!/bin/bash
# deploy.sh — выложить собранное на оба зеркала. Уезжает ТОЛЬКО изменённое.
#
#   ./scripts/deploy.sh             — сайт, канал обновлений, кнопки «Скачать» на оба зеркала
#   ./scripts/deploy.sh -n          — ничего не заливать, только показать, что уехало бы
#   ./scripts/deploy.sh --models    — плюс модели распознавания (2,4 ГБ; нужно, только если они менялись)
#   ./scripts/deploy.sh ru          — одно зеркало (ru | world | download)
#   ./scripts/deploy.sh --no-prune  — не подчищать старые версии на серверах
#
# Подчистка (Fox 30.09.2026): после успешной выкладки на зеркало в /update и /download остаются только ТЕКУЩАЯ версия
# каждого пакета и ОДНА предыдущая (PZ_KEEP=2 — сколько версий держать). Решает scripts/prune-versions.mjs: «пакет» =
# имя файла без номера версии (Prizrak-{v}-universal.apk, prizrak-server-{v}.zip, …); файлы без версии (Prizrak.apk,
# манифесты, SHA256SUMS), папки api/ и models/ и всё, на что ссылаются текущие манифесты, не трогаются никогда.
# При -n показывает, что было бы убрано, ничего не удаляя. Старые версии из web/download/ больше не заливаются заново.
#
# Почему раньше гонялись гигабайты:
#   • модели лежат на зеркалах в /update/models/, а web/download/models/ при «rsync web/download/»
#     ехали в /download/models/, где их никто не читает, — 2,4 ГБ в пустоту. Здесь download/
#     заливается без models/, а модели — отдельно и только по --models;
#   • update.sh пересобирал dist/update-mirror обычным cp, и у каждого пакета каждый раз была новая
#     дата — rsync считал все файлы изменёнными и перечитывал их целиком. Теперь update.sh копирует
#     с сохранением дат (cp -p), и неизменный пакет rsync пропускает мгновенно.
#
# Сверка у rsync — по размеру и дате (быстро). Модели сверяются только по размеру: их имена
# уникальны, а содержимое не меняется, так что даже при другой дате второй раз они не поедут.
set -e
cd "$(dirname "$0")/.."

DRY=""; MODELS=0; ONLY=""; PRUNE=1; KEEP="${PZ_KEEP:-2}"
for a in "$@"; do
  case "$a" in
    -n|--dry-run) DRY="-n" ;;
    --models)     MODELS=1 ;;
    --no-prune)   PRUNE=0 ;;
    ru|world|download) ONLY="$a" ;;
    *) echo "неизвестный аргумент: $a"; exit 1 ;;
  esac
done

# имя | ssh-хост | корень сайта на сервере
# ssh идёт на IP сервера НАПРЯМУЮ: prizrak.im спрятан за Cloudflare, и его DNS отдаёт адреса
# прокси (104.21.x / 172.67.x) — ssh туда не пройдёт. ru.prizrak.im за Cloudflare не стоит.
# Переопределить без правки скрипта: PZ_WORLD_SSH=root@… PZ_RU_SSH=root@… ./scripts/deploy.sh
WORLD_SSH="${PZ_WORLD_SSH:-root@51.38.221.153}"   # prizrak.im
RU_SSH="${PZ_RU_SSH:-root@ru.prizrak.im}"          # ru.prizrak.im (81.163.253.86, без прокси)
# download.prizrak.im (с 21.09.2026) — ОСНОВНОЙ сервер обновлений для всех модулей: клиенты опрашивают его
# первым, ru/world — запасные. На нём только канал обновлений (/update, /update/api, /update/models),
# сайта и кнопок «Скачать» там нет. Пользователь ssh — по умолчанию root; другой: PZ_DL_SSH=user@81.163.253.16.
DL_SSH="${PZ_DL_SSH:-root@81.163.253.16}"
# имя | ssh-хост | корень на сервере | что заливать (full — сайт+обновления+download; updates — только канал обновлений)
MIRRORS=(
  "download|$DL_SSH|/home/download/public_html|updates"
  "world|$WORLD_SSH|/var/www/prizrak|full"
  "ru|$RU_SSH|/opt/prizrak-web|full"
)

# Одно ssh-соединение на зеркало (мультиплексирование): без него каждый rsync и каждый ssh открывал
# новое TCP-соединение — 5–6 подряд за несколько секунд, и ufw limit / fail2ban на сервере начинали
# сбрасывать («kex_exchange_identification: Connection reset by peer», 21.09.2026). Мастер-соединение
# живёт 2 минуты после последнего использования, повторный запуск скрипта его переиспользует.
mkdir -p ~/.ssh/cm && chmod 700 ~/.ssh/cm
SSH_OPTS="-o ControlMaster=auto -o ControlPath=$HOME/.ssh/cm/%r@%h:%p -o ControlPersist=120 -o ServerAliveInterval=15 -o ServerAliveCountMax=8 -o TCPKeepAlive=yes"
# -i: одна строка на каждый реально отправленный файл — видно, что уехало, остальное молчит.
RS=(rsync -az --partial --timeout=120 -i $DRY -e "ssh $SSH_OPTS")
# Обрыв rsync НЕ должен выглядеть как успех: 19.09.2026 заливка на ru оборвалась молча — пакеты
# 2.1.101 доехали, а манифест нет, и российские десктопы считали 2.1.100 последней. Поэтому код
# возврата rsync проверяем явно и при ошибке останавливаемся с понятным сообщением.
sync() {
  local out rc=0
  out=$("${RS[@]}" "$@" 2>&1) || rc=$?
  local files; files=$(printf '%s\n' "$out" | grep -E '^[<>ch.*][fdLDS]' | grep -v '/$' || true)
  if [ -n "$files" ]; then printf '%s\n' "$files" | sed 's/^/    /'; echo "    — файлов: $(printf '%s\n' "$files" | wc -l | tr -d ' ')"
  else echo "    — без изменений"; fi
  if [ $rc -ne 0 ]; then
    printf '%s\n' "$out" | grep -viE '^[<>ch.*][fdLDS]' | sed 's/^/    ! /'
    echo "❌ rsync завершился с ошибкой (код $rc) — выкладка НЕ завершена. Повторите: докачает с места обрыва."
    exit $rc
  fi
}

# Права выставляем ЛОКАЛЬНО до заливки: в репозитории файлы лежат 600, rsync -a переносит их как есть,
# и пока не отработает chmod на сервере, свежий пакет отдаётся 403 (19.09 это окно поймала проверка
# посреди выкладки). macOS rsync 2.6.9 не знает --chmod, поэтому так.
# Версия в URL у своих скриптов (?v=хэш) — браузер и Cloudflare берут свежий словарь сразу после выкладки.
node scripts/web-cachebust.mjs || echo "⚠️  web-cachebust: не удалось проставить версии скриптов"

# Старые версии из web/download/ (там копится вся история) на зеркала больше не едут — иначе подчищенное вернулось бы
# следующей же выкладкой. Список «древностей» — по тому же правилу, что и подчистка на серверах.
OLD_DL="$(mktemp)"; trap 'rm -f "$OLD_DL"' EXIT
node scripts/prune-versions.mjs --dir web/download --keep "$KEEP" --protect dist/update-mirror/api 2>/dev/null | sed 's|^|/|' > "$OLD_DL" || : > "$OLD_DL"
# Подчистка папки на сервере: список файлов — find по ssh, решение — локально (на download.prizrak.im может не быть node).
prune_remote() {
  local host="$1" dir="$2" list
  list=$(ssh $SSH_OPTS "$host" "cd '$dir' 2>/dev/null && find . -type f -not -path './api/*' -not -path './models/*'" | node scripts/prune-versions.mjs --stdin --keep "$KEEP" --protect dist/update-mirror/api 2>/dev/null) || { echo "    ⚠️  не удалось получить список файлов $dir — подчистка пропущена"; return 0; }
  if [ -z "$list" ]; then echo "    — древностей нет"; return 0; fi
  printf '%s\n' "$list" | sed 's|^\./||; s/^/    − /'
  if [ -n "$DRY" ]; then echo "    — было бы убрано: $(printf '%s\n' "$list" | wc -l | tr -d ' ') (пробный прогон — ничего не удалено)"; return 0; fi
  if printf '%s\n' "$list" | ssh $SSH_OPTS "$host" "cd '$dir' && xargs -d '\n' rm -f --"; then echo "    — убрано: $(printf '%s\n' "$list" | wc -l | tr -d ' ')"
  else echo "    ⚠️  подчистка $dir на $host не удалась (выкладка при этом прошла)"; fi
}
[ -z "$DRY" ] && chmod -R a+rX web dist/update-mirror

for m in "${MIRRORS[@]}"; do
  IFS='|' read -r name host root kind <<<"$m"
  [ -n "$ONLY" ] && [ "$ONLY" != "$name" ] && continue
  echo; echo "━━━ $name ($host) ${DRY:+— ПРОБНЫЙ ПРОГОН, ничего не заливается}"
  # Открываем ОДНО мастер-соединение явно (rsync и ssh ниже ходят через него). Сервер сбрасывает
  # часть новых соединений (защита sshd/файрвола от перебора) → до 5 попыток с паузой.
  opened=0
  for try in 1 2 3 4 5; do
    if ssh $SSH_OPTS -o ConnectTimeout=20 -fN "$host" 2>/dev/null && ssh $SSH_OPTS -O check "$host" >/dev/null 2>&1; then opened=1; break; fi
    echo "    … соединение с $host сброшено, попытка $try из 5 — жду $((try * 10)) с"; sleep $((try * 10))
  done
  if [ "$opened" != 1 ]; then echo "❌ не удалось открыть ssh к $host — выкладка на $name пропущена"; continue; fi

  if [ "$kind" = "full" ]; then
    echo "▸ сайт (страницы, переводы, иконки)"
    sync --exclude 'download/' web/ "$host:$root/"
  fi

  # Сначала пакеты, потом манифесты: иначе клиент может увидеть новый манифест раньше, чем доедет
  # пакет, на который он ссылается, и получить 404 при скачивании.
  [ -z "$DRY" ] && ssh $SSH_OPTS "$host" "mkdir -p '$root/update/api'"   # первый прогон на новом сервере: rsync сам родительские папки не создаёт
  echo "▸ канал обновлений: пакеты (/update)"
  sync -L --exclude 'api/' dist/update-mirror/ "$host:$root/update/"
  echo "▸ канал обновлений: манифесты (/update/api)"
  sync -L dist/update-mirror/api/ "$host:$root/update/api/"

  if [ "$kind" = "full" ]; then
    echo "▸ кнопки «Скачать» (/download, без моделей)"
    sync --exclude 'models/' --exclude '.sha256cache.json' --exclude-from "$OLD_DL" web/download/ "$host:$root/download/"
  fi

  if [ "$MODELS" = 1 ]; then
    echo "▸ модели распознавания (/update/models, сверка по размеру)"
    sync --size-only web/download/models/ "$host:$root/update/models/"
  fi

  if [ -z "$DRY" ]; then
    # Молча не проходим: без этого шага свежие пакеты отдаются 403 и обновление у людей падает.
    tgt="$root"; [ "$kind" = "updates" ] && tgt="$root/update"
    if ssh $SSH_OPTS "$host" "chmod -R a+rX '$tgt'"; then echo "✓ права выставлены"
    else echo "❌ не удалось выставить права на $host — свежие файлы могут отдаваться 403"; exit 1; fi
  fi
  # Подчистка — только после того, как всё новое доехало и права выставлены (при ошибке выше скрипт уже остановился).
  if [ "$PRUNE" = 1 ]; then
    echo "▸ подчистка: оставляю текущую и $((KEEP - 1)) предыдущ. версию каждого пакета (/update)"
    prune_remote "$host" "$root/update"
    if [ "$kind" = "full" ]; then echo "▸ подчистка (/download)"; prune_remote "$host" "$root/download"; fi
  fi
  ssh $SSH_OPTS -O exit "$host" >/dev/null 2>&1 || true   # закрыть мастер-соединение
done

echo
echo "Банк (prizrak.paymoney.online) этим скриптом не трогается — prizrak-bank/download/ туда как обычно.
download.prizrak.im получает только канал обновлений; сайт и /download живут на prizrak.im и ru.prizrak.im."
echo "Проверка после выкладки: попросить Claude «проверь обновления на всех серверах»."
