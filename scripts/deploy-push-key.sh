#!/usr/bin/env bash
# deploy-push-key.sh — положить ключ Firebase на наши ноды и включить встроенный FCM.
# Одно ssh-соединение на ноду (ControlMaster, как deploy.sh) — авторизуешься один раз.
# Перед запуском убедись, что ключ в агенте:  ssh-add -l   (нет → ssh-add ~/.ssh/prizrak_deploy)
#   bash scripts/deploy-push-key.sh 51.38.221.153 [ru.prizrak.im ...]
set -euo pipefail
SA="$HOME/.prizrak-deaddrop/prizrak-push-sa.json"
[ -f "$SA" ] || { echo "нет ключа: $SA"; exit 1; }
[ "$#" -ge 1 ] || { echo "укажи хосты: bash scripts/deploy-push-key.sh 51.38.221.153 ..."; exit 1; }
mkdir -p "$HOME/.ssh/cm" 2>/dev/null || true
for H in "$@"; do
  echo "━━━ $H"
  CM="$HOME/.ssh/cm/pushkey-$H"
  O="-o ControlMaster=auto -o ControlPath=$CM -o ControlPersist=60 -o StrictHostKeyChecking=accept-new -o ConnectTimeout=20 -o ServerAliveInterval=15"
  # первая команда открывает мастер-соединение (единственная авторизация)
  ssh $O root@"$H" 'mkdir -p /etc/prizrak'
  scp -o "ControlPath=$CM" "$SA" root@"$H":/etc/prizrak/firebase-sa.json
  ssh $O root@"$H" 'bash -s' <<'REMOTE'
set -e
chmod 600 /etc/prizrak/firebase-sa.json
# найти systemd-сервис мессенджера по СОДЕРЖИМОМУ (ExecStart ссылается на сервер), не по имени
SVC=""
for f in /etc/systemd/system/*.service /lib/systemd/system/*.service; do
  [ -f "$f" ] || continue
  if grep -qsE 'server-run\.mjs|packages/server|homeserver|prizrak-server|/server\.js' "$f"; then
    case "$(basename "$f")" in *relay*|*vpn*|*miner*|*drive*|*node*|*coin*) continue;; esac
    SVC="$(basename "$f")"; break
  fi
done
if [ -n "$SVC" ]; then
  mkdir -p "/etc/systemd/system/$SVC.d"
  printf '[Service]\nEnvironment=PRIZRAK_PUSH_SA=/etc/prizrak/firebase-sa.json\n' > "/etc/systemd/system/$SVC.d/push-fcm.conf"
  systemctl daemon-reload && systemctl restart "$SVC"
  echo "OK: сервер $SVC перезапущен с ключом FCM"
else
  echo "WARN: сервис мессенджера не найден автоматически. Ключ лежит в /etc/prizrak/firebase-sa.json."
  echo "Задай вручную: добавь в юнит сервера  Environment=PRIZRAK_PUSH_SA=/etc/prizrak/firebase-sa.json  и рестартни."
  echo "--- сервисы на ноде (найди свой): ---"
  systemctl list-units --type=service --no-legend 2>/dev/null | awk '{print "  "$1}' | head -50
fi
REMOTE
  ssh -O exit -o "ControlPath=$CM" root@"$H" 2>/dev/null || true
  echo "  ✓ $H обработан"
done
