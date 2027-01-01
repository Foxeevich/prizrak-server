#!/usr/bin/env bash
# deploy-relay.sh — поставить Prizrak FCM push-relay на ноды мессенджера + прописать env серверу.
# Запуск с Mac (ssh-ключи в агенте, как для deploy.sh):
#   bash scripts/deploy-relay.sh 51.38.221.153 [81.163.253.86 ...]
set -euo pipefail
DD="$HOME/.prizrak-deaddrop/push-relay-deploy"
SECRET="$(tr -d '[:space:]' < "$HOME/.prizrak-deaddrop/relay-secret.txt")"
[ -f "$DD/relay.mjs" ] || { echo "нет $DD/relay.mjs"; exit 1; }
[ -f "$DD/service-account.json" ] || { echo "нет ключа Firebase"; exit 1; }
[ -n "$SECRET" ] || { echo "нет relay-secret"; exit 1; }
SO="-o StrictHostKeyChecking=accept-new -o ConnectTimeout=15"
[ "$#" -ge 1 ] || { echo "укажи хосты нод мессенджера: bash scripts/deploy-relay.sh 51.38.221.153 ..."; exit 1; }
for H in "$@"; do
  echo "━━━ $H"
  ssh $SO root@"$H" 'mkdir -p /opt/prizrak-relay'
  scp $SO "$DD/relay.mjs" "$DD/service-account.json" root@"$H":/opt/prizrak-relay/
  ssh $SO root@"$H" "chmod 600 /opt/prizrak-relay/service-account.json"
  ssh $SO root@"$H" "cat > /etc/systemd/system/prizrak-relay.service" <<UNIT
[Unit]
Description=Prizrak FCM push relay (contentless wake)
After=network.target
[Service]
Type=simple
Environment=PORT=8097
Environment=RELAY_SECRET=${SECRET}
Environment=FIREBASE_SA=/opt/prizrak-relay/service-account.json
ExecStart=/usr/bin/node /opt/prizrak-relay/relay.mjs
Restart=always
RestartSec=3
User=root
[Install]
WantedBy=multi-user.target
UNIT
  ssh $SO root@"$H" 'systemctl daemon-reload && systemctl enable --now prizrak-relay && sleep 1 && echo -n "  health: " && curl -s http://127.0.0.1:8097/health && echo'
  # авто-найти systemd-сервис мессенджера и прописать ему env релея
  SVC=$(ssh $SO root@"$H" "systemctl list-unit-files --type=service 2>/dev/null | grep -oE '[a-z0-9_-]*(prizrak|homeserver)[a-z0-9_-]*\.service' | grep -vE 'relay|miner|vpn|node' | head -1" || true)
  if [ -n "$SVC" ]; then
    echo "  сервер мессенджера: $SVC → прописываю env релея"
    ssh $SO root@"$H" "mkdir -p /etc/systemd/system/$SVC.d && cat > /etc/systemd/system/$SVC.d/push-relay.conf" <<CONF
[Service]
Environment=PRIZRAK_PUSH_RELAY=http://127.0.0.1:8097/push
Environment=PRIZRAK_PUSH_RELAY_SECRET=${SECRET}
CONF
    ssh $SO root@"$H" "systemctl daemon-reload && systemctl restart $SVC && echo '  ✓ сервер перезапущен с env релея'"
  else
    echo "  ⚠ systemd-сервис мессенджера не найден автоматически. Пропиши вручную в его окружение:"
    echo "      PRIZRAK_PUSH_RELAY=http://127.0.0.1:8097/push"
    echo "      PRIZRAK_PUSH_RELAY_SECRET=${SECRET}"
    echo "    и перезапусти сервер."
  fi
  echo "  ✓ $H готов"
done
