#!/usr/bin/env bash
# Install authenticated SOCKS5 (microsocks) on the Serverspace VPS for Telegram egress.
# Intended host: marinaobuv-proxy (Dubai). Allowlist Yandex prod only.
set -euo pipefail

SOCKS_PORT="${SOCKS_PORT:-1080}"
SOCKS_USER="${SOCKS_USER:-tgproxy}"
SOCKS_PASS="${SOCKS_PASS:-}"
ALLOW_IP="${ALLOW_IP:-130.193.56.134}"
LISTEN_IP="${LISTEN_IP:-0.0.0.0}"

if [[ -z "$SOCKS_PASS" ]]; then
  SOCKS_PASS="$(openssl rand -base64 24 | tr -d '/+=' | head -c 24)"
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq build-essential git ufw curl

if ! command -v microsocks >/dev/null 2>&1; then
  tmp="$(mktemp -d)"
  git clone --depth 1 https://github.com/rofl0r/microsocks.git "$tmp/microsocks"
  make -C "$tmp/microsocks"
  install -m 755 "$tmp/microsocks/microsocks" /usr/local/bin/microsocks
  rm -rf "$tmp"
fi

install -d -m 700 /etc/telegram-socks
cat >/etc/telegram-socks/env <<EOF
SOCKS_USER=${SOCKS_USER}
SOCKS_PASS=${SOCKS_PASS}
SOCKS_PORT=${SOCKS_PORT}
LISTEN_IP=${LISTEN_IP}
EOF
chmod 600 /etc/telegram-socks/env

# Embed credentials in a 700 wrapper — systemd EnvironmentFile expansion
# is unreliable for microsocks -u/-P, and argv may be scrubbed in /proc.
cat >/usr/local/bin/telegram-socks-run <<EOF
#!/bin/bash
exec /usr/local/bin/microsocks -i ${LISTEN_IP} -p ${SOCKS_PORT} -u ${SOCKS_USER} -P ${SOCKS_PASS}
EOF
chmod 700 /usr/local/bin/telegram-socks-run

cat >/etc/systemd/system/telegram-socks.service <<'EOF'
[Unit]
Description=Telegram SOCKS5 proxy (microsocks)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/telegram-socks-run
Restart=always
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now telegram-socks.service

# Firewall: SSH + SOCKS only from prod (keep SSH open for admin from anywhere;
# tighten SSH separately if desired).
ufw --force reset >/dev/null 2>&1 || true
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw allow from "${ALLOW_IP}" to any port "${SOCKS_PORT}" proto tcp comment 'telegram socks from yandex prod'
ufw --force enable

systemctl --no-pager --full status telegram-socks.service | head -20
ss -tlnp | grep -E ":${SOCKS_PORT}\\b" || true

PUBLIC_IP="$(curl -sS --connect-timeout 5 ifconfig.me || hostname -I | awk '{print $1}')"
echo
echo "READY"
echo "TELEGRAM_PROXY=socks5://${SOCKS_USER}:${SOCKS_PASS}@${PUBLIC_IP}:${SOCKS_PORT}"
echo "Allowlist: ${ALLOW_IP} -> :${SOCKS_PORT}"
