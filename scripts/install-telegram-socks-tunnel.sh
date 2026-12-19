#!/usr/bin/env bash
# Install the persistent Telegram SOCKS5 SSH tunnel (systemd) on prod.
# Tunnel: 127.0.0.1:11080 on this host -> microsocks :1080 on Dubai proxy.
# Idempotent: safe to re-run. Run on the Yandex prod host after deploy:
#   bash scripts/install-telegram-socks-tunnel.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UNIT_SRC="${SCRIPT_DIR}/telegram-socks-tunnel.service"
UNIT_DST="/etc/systemd/system/telegram-socks-tunnel.service"

if [[ ! -f "$UNIT_SRC" ]]; then
  echo "Unit file not found: $UNIT_SRC" >&2
  exit 1
fi

# Stop any ad-hoc nohup tunnel holding the port (pattern avoids self-match).
pkill -f 'id_socks_tunn[e]l' 2>/dev/null || true
sleep 1

sudo install -m 644 "$UNIT_SRC" "$UNIT_DST"
sudo systemctl daemon-reload
sudo systemctl enable --now telegram-socks-tunnel.service
sudo systemctl restart telegram-socks-tunnel.service

for _ in 1 2 3 4 5; do
  if nc -z -w 3 127.0.0.1 11080 2>/dev/null; then
    echo "✅ Telegram SOCKS tunnel listening on 127.0.0.1:11080"
    systemctl --no-pager --full status telegram-socks-tunnel.service | head -12
    exit 0
  fi
  sleep 2
done

echo "❌ Tunnel did not come up; recent logs:" >&2
journalctl -u telegram-socks-tunnel --no-pager -n 30 >&2 || true
exit 1
