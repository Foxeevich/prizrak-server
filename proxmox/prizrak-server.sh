#!/usr/bin/env bash
# Prizrak Server — Proxmox VE helper-script (self-hosted).
# Copyright (c) 2026 Prizrak. License: MIT.
# Source: https://prizrak.im/proxmox/   Repo: https://github.com/<pending>
#
# One-liner (run on a Proxmox VE 8+ host shell, as root):
#   bash -c "$(curl -fsSL https://prizrak.im/proxmox/prizrak-server.sh)"
#
# Creates a Debian 13 unprivileged LXC, installs the Prizrak homeserver (Node 22) +
# Caddy (automatic HTTPS via Let's Encrypt), a systemd service, and an admin account.
# A real domain pointing to this host (A record) and open ports 80/443 are required.

set -euo pipefail

# ─────────────────────────── looks (community-scripts style) ───────────────────────────
RD=$'\033[01;31m'; GN=$'\033[1;92m'; YW=$'\033[33m'; BL=$'\033[36m'; CL=$'\033[m'
BFR="\\r\\033[K"; HOLD=" "; CM="${GN}✓${CL}"; CROSS="${RD}✗${CL}"
msg_info(){ echo -ne " ${HOLD}${YW}$1...${CL}"; }
msg_ok(){ echo -e "${BFR} ${CM} ${GN}$1${CL}"; }
msg_err(){ echo -e "${BFR} ${CROSS} ${RD}$1${CL}"; }
die(){ msg_err "$1"; exit 1; }

header(){
cat <<'EOF'
   ___       _             _       ___
  / _ \_ __ (_)_______ __ | |_____/ __| ___ _ ___ _____ _ _
 |  _/ '_|| |_ / _ / _` ||  _| -_)__ \/ -_) '_\ V / -_) '_|
 |_| |_|  |_/__|___\__,_| \__|___|___/\___|_|  \_/\___|_|
            Prizrak Server · Proxmox VE LXC installer
EOF
}

# ─────────────────────────── preflight ───────────────────────────
clear; header
[ "$(id -u)" -eq 0 ] || die "Run as root on the Proxmox VE host."
command -v pct >/dev/null 2>&1 || die "This must run on a Proxmox VE host (pct not found)."
command -v whiptail >/dev/null 2>&1 || die "whiptail not found."
command -v pvesm >/dev/null 2>&1 || die "pvesm not found (Proxmox VE required)."

MANIFEST="https://prizrak.im/download/manifest-server-headless.json"
TEMPLATE_STORAGE="local"
DEFAULT_BRIDGE="vmbr0"

# ─────────────────────────── friendly dialog ───────────────────────────
whiptail --title "Prizrak Server" --yesno \
"This will create a new Debian 13 LXC container and install the Prizrak homeserver with automatic HTTPS (Caddy).\n\nYou will need:\n  • a domain name with an A record pointing to THIS host's public IP\n  • ports 80 and 443 reachable from the internet\n\nContinue?" 16 72 || { echo "Cancelled."; exit 0; }

# Container ID
NEXTID="$(pvesh get /cluster/nextid 2>/dev/null || echo 100)"
CTID="$(whiptail --title "Container ID" --inputbox "LXC container ID:" 8 60 "$NEXTID" 3>&1 1>&2 2>&3)" || exit 0
[[ "$CTID" =~ ^[0-9]+$ ]] || die "Container ID must be a number."
pct status "$CTID" >/dev/null 2>&1 && die "Container $CTID already exists."

# Hostname
HOSTNAME="$(whiptail --title "Hostname" --inputbox "Container hostname:" 8 60 "prizrak-server" 3>&1 1>&2 2>&3)" || exit 0

# Resources
CORES="$(whiptail --title "CPU" --inputbox "vCPU cores:" 8 60 "2" 3>&1 1>&2 2>&3)" || exit 0
RAM="$(whiptail --title "RAM" --inputbox "RAM (MB):" 8 60 "2048" 3>&1 1>&2 2>&3)" || exit 0
DISK="$(whiptail --title "Disk" --inputbox "Disk (GB):" 8 60 "10" 3>&1 1>&2 2>&3)" || exit 0

# Rootfs storage (pick from storages that hold rootdir)
mapfile -t STORES < <(pvesm status -content rootdir 2>/dev/null | awk 'NR>1{print $1}')
[ "${#STORES[@]}" -gt 0 ] || die "No storage with content 'rootdir' found."
if [ "${#STORES[@]}" -eq 1 ]; then STORAGE="${STORES[0]}"; else
  ARGS=(); for s in "${STORES[@]}"; do ARGS+=("$s" ""); done
  STORAGE="$(whiptail --title "Storage" --menu "Storage for the container disk:" 15 60 6 "${ARGS[@]}" 3>&1 1>&2 2>&3)" || exit 0
fi

# Bridge
BRIDGE="$(whiptail --title "Network" --inputbox "Network bridge:" 8 60 "$DEFAULT_BRIDGE" 3>&1 1>&2 2>&3)" || exit 0

# Domain (REQUIRED)
DOMAIN=""
while :; do
  DOMAIN="$(whiptail --title "Domain (required)" --inputbox "Domain for this server (A record must point here), e.g. chat.example.com:" 9 72 "" 3>&1 1>&2 2>&3)" || exit 0
  DOMAIN="$(echo "$DOMAIN" | tr 'A-Z' 'a-z' | tr -d ' ')"
  [[ "$DOMAIN" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] && break
  whiptail --title "Domain" --msgbox "A valid domain is required (not an IP). Example: chat.example.com" 8 66
done

# Admin account
ADMINUSER="$(whiptail --title "Admin" --inputbox "Admin username (you will log in as <name>:${DOMAIN}):" 9 72 "admin" 3>&1 1>&2 2>&3)" || exit 0
ADMINUSER="$(echo "$ADMINUSER" | tr -d ' ')"
[ -n "$ADMINUSER" ] || die "Admin username required."
while :; do
  ADMINPW="$(whiptail --title "Admin password" --passwordbox "Admin password (min 8 chars):" 9 60 3>&1 1>&2 2>&3)" || exit 0
  ADMINPW2="$(whiptail --title "Admin password" --passwordbox "Repeat password:" 9 60 3>&1 1>&2 2>&3)" || exit 0
  [ "$ADMINPW" = "$ADMINPW2" ] && [ "${#ADMINPW}" -ge 8 ] && break
  whiptail --title "Admin password" --msgbox "Passwords must match and be at least 8 characters." 8 60
done

# Registration
if whiptail --title "Registration" --yesno "Allow open registration of new users on this server?\n\n(You can change this later.)" 10 66; then REG="on"; else REG="off"; fi

# Confirm
whiptail --title "Confirm" --yesno "Create container $CTID ($HOSTNAME)?\n\n  Domain:    $DOMAIN\n  Admin:     $ADMINUSER\n  Register:  $REG\n  CPU/RAM:   ${CORES} vCPU / ${RAM} MB\n  Disk:      ${DISK} GB on ${STORAGE}\n  Network:   ${BRIDGE} (DHCP)\n  HTTPS:     Caddy + Let's Encrypt (ports 80/443)\n\nProceed?" 18 72 || { echo "Cancelled."; exit 0; }

# ─────────────────────────── Debian 13 template ───────────────────────────
msg_info "Updating template catalog"
pveam update >/dev/null 2>&1 || true
msg_ok "Template catalog updated"

TEMPLATE="$(pveam available -section system 2>/dev/null | awk '/debian-13-standard/{print $2}' | sort -V | tail -1)"
[ -n "$TEMPLATE" ] || die "Debian 13 template not available in the catalog."
if ! pveam list "$TEMPLATE_STORAGE" 2>/dev/null | grep -q "$TEMPLATE"; then
  msg_info "Downloading $TEMPLATE"
  pveam download "$TEMPLATE_STORAGE" "$TEMPLATE" >/dev/null 2>&1 || die "Template download failed."
  msg_ok "Downloaded template"
fi
TEMPLATE_REF="${TEMPLATE_STORAGE}:vztmpl/${TEMPLATE}"

# ─────────────────────────── create & start LXC ───────────────────────────
msg_info "Creating LXC $CTID"
pct create "$CTID" "$TEMPLATE_REF" \
  --hostname "$HOSTNAME" \
  --cores "$CORES" --memory "$RAM" --swap 512 \
  --rootfs "${STORAGE}:${DISK}" \
  --net0 "name=eth0,bridge=${BRIDGE},ip=dhcp" \
  --unprivileged 1 --features nesting=1 \
  --onboot 1 >/dev/null 2>&1 || die "pct create failed."
msg_ok "Created LXC $CTID"

msg_info "Starting container"
pct start "$CTID" >/dev/null 2>&1 || die "pct start failed."
# wait for network (DHCP)
for i in $(seq 1 30); do
  pct exec "$CTID" -- bash -c "getent hosts deb.nodesource.com >/dev/null 2>&1" && break
  sleep 2
done
msg_ok "Container is up"

# ─────────────────────────── inner install payload ───────────────────────────
INNER="$(mktemp)"
cat >"$INNER" <<'INSTALL'
#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
DOMAIN="$PZ_DOMAIN"; ADMINUSER="$PZ_ADMIN"; REG="$PZ_REG"
APPROOT="/opt/prizrak"; APPDIR="$APPROOT/app"; CFG="$APPROOT/prizrak.config.json"
MANIFEST="https://prizrak.im/download/manifest-server-headless.json"

say(){ echo "::$1"; }

say "Updating OS"
apt-get update -qq && apt-get -y -qq upgrade >/dev/null
apt-get -y -qq install curl unzip ca-certificates gnupg apt-transport-https jq >/dev/null

say "Installing Node.js 22"
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null 2>&1
apt-get -y -qq install nodejs >/dev/null
node -v

say "Installing Caddy"
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' >/etc/apt/sources.list.d/caddy-stable.list
apt-get update -qq && apt-get -y -qq install caddy >/dev/null

say "Downloading Prizrak Server"
mkdir -p "$APPROOT/data" "$APPROOT/storage"
MJSON="$(curl -fsSL "$MANIFEST")"
VER="$(echo "$MJSON" | jq -r '.version')"
URL="$(echo "$MJSON" | jq -r '.files.server2.url')"
SHA="$(echo "$MJSON" | jq -r '.files.server2.sha256')"
[ -n "$URL" ] && [ "$URL" != "null" ] || { echo "no download url in manifest"; exit 1; }
cd /tmp
curl -fsSL "$URL" -o pzsrv.zip
GOT="$(sha256sum pzsrv.zip | cut -d' ' -f1)"
[ "$GOT" = "$SHA" ] || { echo "SHA-256 mismatch ($GOT != $SHA)"; exit 1; }
rm -rf "$APPDIR"; mkdir -p "$APPDIR"
unzip -o -q pzsrv.zip -d /tmp/pzext
SRC="$(ls -d /tmp/pzext/prizrak-server-*/ | head -1)"
cp -a "$SRC". "$APPDIR"/
rm -rf /tmp/pzext pzsrv.zip

say "Installing dependencies"
cd "$APPDIR"
npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1

say "Configuring server"
export PRIZRAK_CONFIG="$CFG"
./deploy/prizrak-deploy.sh init \
  --domain "$DOMAIN" \
  --admin "$ADMINUSER" \
  --registration "$REG" \
  --relay-url "wss://$DOMAIN/_prizrak/relay" \
  --store "$APPROOT/data/store.json" \
  --storage-path "$APPROOT/storage" \
  --storage-max-gb 50 >/dev/null
# Pin to a single port 8801 (Caddy owns 80/443)
node -e 'const f=process.env.PRIZRAK_CONFIG;const o=require(f);o.port=8801;o.ports=[8801];require("fs").writeFileSync(f,JSON.stringify(o,null,2))'
# Admin password from a mode-600 file (never on the command line)
./deploy/prizrak-deploy.sh create-admin --name "$ADMINUSER" --password "$(cat /root/.pzadminpw)" >/dev/null
shred -u /root/.pzadminpw 2>/dev/null || rm -f /root/.pzadminpw

say "Creating service"
cat >/etc/systemd/system/prizrak.service <<UNIT
[Unit]
Description=Prizrak homeserver ($DOMAIN)
After=network-online.target
Wants=network-online.target
[Service]
Type=simple
WorkingDirectory=$APPDIR
Environment=PRIZRAK_CONFIG=$CFG
Environment=NODE_ENV=production
ExecStart=/usr/bin/node $APPDIR/packages/server/src/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=$APPROOT
PrivateTmp=true
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable -q --now prizrak

say "Configuring HTTPS (Caddy)"
cat >/etc/caddy/Caddyfile <<CADDY
$DOMAIN {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8801
    header {
        Strict-Transport-Security "max-age=31536000;"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "strict-origin-when-cross-origin"
    }
}
CADDY
caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1 || { echo "Caddyfile invalid"; exit 1; }
systemctl restart caddy
systemctl enable -q caddy

# local health check
sleep 3
curl -fsS http://127.0.0.1:8801/health >/dev/null 2>&1 && say "Server healthy ($VER)" || say "Server started ($VER) — health pending"
INSTALL

# push password (mode 600) + payload into the container, run it
echo -n "$ADMINPW" | pct exec "$CTID" -- bash -c 'umask 077; cat > /root/.pzadminpw'
pct push "$CTID" "$INNER" /root/pzsetup.sh >/dev/null
rm -f "$INNER"; unset ADMINPW ADMINPW2

msg_info "Installing Prizrak Server inside the container (a few minutes)"
if pct exec "$CTID" -- env PZ_DOMAIN="$DOMAIN" PZ_ADMIN="$ADMINUSER" PZ_REG="$REG" bash /root/pzsetup.sh 2>&1 | sed -u 's/^::/   ▸ /'; then
  pct exec "$CTID" -- rm -f /root/pzsetup.sh 2>/dev/null || true
  msg_ok "Prizrak Server installed"
else
  die "Install failed inside the container (see output above). The container $CTID was created — inspect with: pct enter $CTID"
fi

# container IP for info
CT_IP="$(pct exec "$CTID" -- bash -c "hostname -I | awk '{print \$1}'" 2>/dev/null | tr -d '\r')"

clear; header
echo -e "${GN} Prizrak Server is installed in LXC ${CTID}.${CL}\n"
echo -e "  ${BL}Access:${CL}        https://${DOMAIN}/"
echo -e "  ${BL}Health:${CL}        https://${DOMAIN}/health"
echo -e "  ${BL}Sign in as:${CL}    ${ADMINUSER}:${DOMAIN}"
echo -e "  ${BL}Container IP:${CL}  ${CT_IP:-?}  (bridge ${BRIDGE}, DHCP)\n"
echo -e "  ${YW}Make sure:${CL}"
echo -e "    • DNS A record  ${DOMAIN} → this host's public IP"
echo -e "    • ports 80 and 443 are forwarded/open to this host"
echo -e "  Caddy issues the TLS certificate automatically once DNS + ports are correct."
echo -e "  The server keeps itself updated (signed auto-update).\n"
echo -e "  Logs:   ${BL}pct exec ${CTID} -- journalctl -u prizrak -f${CL}"
echo -e "  Shell:  ${BL}pct enter ${CTID}${CL}\n"
