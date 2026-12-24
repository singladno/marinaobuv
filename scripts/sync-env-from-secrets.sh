#!/bin/bash
# Upsert selected variables (passed from GitHub Secrets via ssh-action `envs`)
# into web/.env. Empty/unset variables are skipped so existing values stay intact.
# Values are never printed.
set -euo pipefail

ENV_FILE="${1:-web/.env}"
KEYS=(
  IMAGE_GEN_API_KEY
  IMAGE_GEN_BASE_URL
  IMAGE_GEN_MODEL
  IMAGE_GEN_QUALITY
  TELEGRAM_MARKET_CHANNEL_ID
)

touch "$ENV_FILE"

for key in "${KEYS[@]}"; do
  value="${!key:-}"
  [ -z "$value" ] && continue
  tmp="$(mktemp)"
  grep -v "^${key}=" "$ENV_FILE" > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  cat "$tmp" > "$ENV_FILE"
  rm -f "$tmp"
  echo "🔐 Synced ${key} into ${ENV_FILE}"
done
