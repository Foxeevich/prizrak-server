# Prizrak Server on Proxmox VE

Create a Debian 13 LXC with Prizrak Server (Node.js homeserver) + Caddy (automatic HTTPS),
a systemd service and an admin account — from one command on a Proxmox VE 8+ host shell:

```bash
bash -c "$(curl -fsSL https://prizrak.im/proxmox/prizrak-server.sh)"
```

A friendly dialog asks for the container resources, a **domain** (required — an A record must
point to this host) and the admin account. Defaults: 2 vCPU / 2 GB RAM / 10 GB disk, Debian 13,
unprivileged. Ports 80 and 443 must reach the host for the TLS certificate.

The server keeps itself updated (signed auto-update).
