#!/usr/bin/env bash
# Alert when root disk usage crosses WARN/CRIT thresholds.
# Uses existing Telegram notify helper if present; otherwise logs only.

set -euo pipefail

ROOT="${ROOT:-/var/www/marinaobuv}"
WEB="$ROOT/web"
LOG_FILE="$ROOT/logs/disk-alert.log"
WARN_PCT="${DISK_WARN_PCT:-85}"
CRIT_PCT="${DISK_CRIT_PCT:-92}"
STATE_FILE="/tmp/marinaobuv-disk-alert.state"

mkdir -p "$(dirname "$LOG_FILE")" || true

pct=$(df -P / | awk 'NR==2 {gsub(/%/,"",$5); print $5}')
avail=$(df -h / | awk 'NR==2 {print $4}')
used=$(df -h / | awk 'NR==2 {print $3}')
stamp=$(date -Is)

level="ok"
if [ "$pct" -ge "$CRIT_PCT" ]; then
  level="crit"
elif [ "$pct" -ge "$WARN_PCT" ]; then
  level="warn"
fi

prev="ok"
[ -f "$STATE_FILE" ] && prev=$(cat "$STATE_FILE" 2>/dev/null || echo ok)

msg="Disk ${level}: ${pct}% used (${used} used, ${avail} free) on $(hostname)"
echo "[$stamp] $msg" >> "$LOG_FILE"
echo "$level" > "$STATE_FILE"

# Only notify on transition into warn/crit or while still critical (hourly cron will re-fire)
if [ "$level" = "ok" ]; then
  exit 0
fi
if [ "$level" = "warn" ] && [ "$prev" = "warn" ]; then
  exit 0
fi

# Prefer existing telegram notifier if available
if [ -f "$WEB/.env" ] && [ -x "$WEB/node_modules/.bin/tsx" ]; then
  (
    cd "$WEB"
    # shellcheck disable=SC1091
    set -a
    # shellcheck disable=SC2046
    export $(grep -v '^#' ./.env | xargs) || true
    set +a
    if [ -f src/scripts/webhook-status-monitor.ts ] || [ -n "${TELEGRAM_BOT_TOKEN:-}" ]; then
      # Lightweight curl to Telegram if configured
      if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_ALERT_CHAT_ID:-}${TELEGRAM_CHAT_ID:-}" ]; then
        chat="${TELEGRAM_ALERT_CHAT_ID:-$TELEGRAM_CHAT_ID}"
        curl -sS -m 10 -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
          -d "chat_id=${chat}" \
          --data-urlencode "text=🚨 MarinaObuv: ${msg}" >/dev/null || true
      fi
    fi
  ) || true
fi

# Always run cleanup on critical
if [ "$level" = "crit" ] && [ -x "$ROOT/scripts/disk-cleanup.sh" ]; then
  bash "$ROOT/scripts/disk-cleanup.sh" >> "$LOG_FILE" 2>&1 || true
fi

exit 0
