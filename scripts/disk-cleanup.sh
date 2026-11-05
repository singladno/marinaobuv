#!/usr/bin/env bash
# Safe production disk cleanup for marinaobuv-server.
# Truncates/rotates logs, clears caches, prunes git trash. Never touches .env or DB data.

set -euo pipefail

ROOT="${ROOT:-/var/www/marinaobuv}"
WEB="$ROOT/web"
LOG_DIR="$ROOT/logs"
WEB_LOG_DIR="$WEB/logs"
CLEAN_LOG="$LOG_DIR/disk-cleanup.log"
MAX_LOG_BYTES=$((50 * 1024 * 1024))   # keep last 50MB of active app logs
KEEP_BACKUPS=3
KEEP_APP_TARBALLS=5

mkdir -p "$LOG_DIR" "$WEB_LOG_DIR" || true

log() {
  echo "[$(date -Is)] $*" | tee -a "$CLEAN_LOG"
}

bytes_human() {
  numfmt --to=iec --suffix=B "$1" 2>/dev/null || echo "$1B"
}

df_pct() {
  df -P / | awk 'NR==2 {gsub(/%/,"",$5); print $5}'
}

truncate_keep_tail() {
  local file="$1"
  local max_bytes="${2:-$MAX_LOG_BYTES}"
  [ -f "$file" ] || return 0
  local size
  size=$(stat -c%s "$file" 2>/dev/null || echo 0)
  if [ "$size" -le "$max_bytes" ]; then
    return 0
  fi
  local tmp="${file}.trunc.$$"
  tail -c "$max_bytes" "$file" > "$tmp" && mv "$tmp" "$file"
  log "Truncated $(basename "$file"): $(bytes_human "$size") -> $(bytes_human "$max_bytes")"
}

before=$(df -P / | awk 'NR==2 {print $3}')
before_pct=$(df_pct)
log "START cleanup (used=${before}K, ${before_pct}%)"

# 1) App / cron logs (biggest historical offenders)
for f in \
  "$LOG_DIR"/proxy-cron.log \
  "$LOG_DIR"/proxy-auto-restart.log \
  "$LOG_DIR"/boot-restart.log \
  "$WEB_LOG_DIR"/parsing-cron.log \
  "$WEB_LOG_DIR"/webhook-config.log \
  "$WEB_LOG_DIR"/webhook-config-admin.log \
  "$WEB_LOG_DIR"/webhook-monitor.log \
  "$WEB_LOG_DIR"/batch-poll.log \
  "$WEB_LOG_DIR"/green-queue.log \
  "$WEB_LOG_DIR"/telegram-parser.log \
  "$WEB_LOG_DIR"/supplier-poll-scheduled.log \
  "$WEB_LOG_DIR"/product-export.log \
  "$WEB_LOG_DIR"/backup.log
do
  truncate_keep_tail "$f" || true
done

# Drop old rotated/pm2-dated logs older than 14 days
find "$LOG_DIR" "$WEB_LOG_DIR" -type f \( \
  -name '*.log.[0-9]*' -o -name '*.log.*.gz' -o -name '*__[0-9][0-9][0-9][0-9]-*.log' -o -name 'groq-token-usage-*.json' \
\) -mtime +14 -print -delete 2>/dev/null | while read -r p; do log "Deleted old log $p"; done || true

# 2) System journals / syslog pressure
sudo journalctl --vacuum-size=200M >/dev/null 2>&1 || true
# Force-rotate oversized syslog if logrotate lagged
if [ -f /var/log/syslog ]; then
  sz=$(stat -c%s /var/log/syslog 2>/dev/null || echo 0)
  if [ "$sz" -gt $((200 * 1024 * 1024)) ]; then
    sudo bash -c 'truncate -s 0 /var/log/syslog' || true
    log "Truncated /var/log/syslog ($(bytes_human "$sz"))"
  fi
fi
# Remove already-rotated giant syslog.1 if present
if [ -f /var/log/syslog.1 ]; then
  sz=$(stat -c%s /var/log/syslog.1 2>/dev/null || echo 0)
  if [ "$sz" -gt $((100 * 1024 * 1024)) ]; then
    sudo rm -f /var/log/syslog.1
    log "Removed /var/log/syslog.1 ($(bytes_human "$sz"))"
  fi
fi

# 3) Package / npm / tooling caches (safe)
sudo apt-get clean >/dev/null 2>&1 || true
npm cache clean --force >/dev/null 2>&1 || true
rm -rf /home/ubuntu/.npm/_cacache 2>/dev/null || true
# Playwright browsers are not needed on the app VM in production
rm -rf /home/ubuntu/.cache/ms-playwright 2>/dev/null || true
rm -rf /tmp/* 2>/dev/null || true

# 4) Next.js build cache only (keep standalone/.next runtime artifacts)
if [ -d "$WEB/.next/cache" ]; then
  cache_size=$(du -sk "$WEB/.next/cache" 2>/dev/null | awk '{print $1}')
  rm -rf "$WEB/.next/cache"
  log "Removed web/.next/cache (${cache_size:-0}K)"
fi

# 5) Git trash: interrupted fetch packs + aggressive prune of unreachable objects
if [ -d "$ROOT/.git" ]; then
  find "$ROOT/.git/objects/pack" -type f -name 'tmp_pack_*' -print -delete 2>/dev/null \
    | while read -r p; do log "Deleted $p"; done || true
  (
    cd "$ROOT"
    git reflog expire --expire=now --all >/dev/null 2>&1 || true
    git gc --prune=now >/dev/null 2>&1 || true
  )
  log "Ran git gc --prune=now"
fi

# 6) SQL backups: keep newest N
if [ -d "$WEB/backups" ]; then
  mapfile -t backups < <(ls -1t "$WEB/backups"/backup-*.sql 2>/dev/null || true)
  if [ "${#backups[@]}" -gt "$KEEP_BACKUPS" ]; then
    for old in "${backups[@]:$KEEP_BACKUPS}"; do
      rm -f "$old"
      log "Removed old DB backup $(basename "$old")"
    done
  fi
fi

# App tarball backups under /var/www/marinaobuv/backups
if [ -d "$ROOT/backups" ]; then
  mapfile -t tars < <(ls -1t "$ROOT/backups"/app_*.tar.gz 2>/dev/null || true)
  if [ "${#tars[@]}" -gt "$KEEP_APP_TARBALLS" ]; then
    for old in "${tars[@]:$KEEP_APP_TARBALLS}"; do
      sudo rm -f "$old"
      log "Removed old app tarball $(basename "$old")"
    done
  fi
fi

# 7) Docker dangling (optional / small)
if command -v docker >/dev/null 2>&1; then
  docker volume prune -f >/dev/null 2>&1 || true
fi

after=$(df -P / | awk 'NR==2 {print $3}')
after_pct=$(df_pct)
freed=$((before - after))
log "DONE cleanup (used=${after}K, ${after_pct}%, freed≈${freed}K)"
df -h / | tee -a "$CLEAN_LOG"
