# Telegram Parser Setup Guide

The Telegram parser can work in two modes:

1. **Bot API mode** (limited - bot must be admin in channel)
2. **MTProto mode** (recommended - uses your user account)

## MTProto Setup (Recommended)

This allows you to use your Telegram account to read messages from channels you're subscribed to.

### Step 1: Get API Credentials

1. Go to https://my.telegram.org/apps
2. Log in with your phone number
3. Create a new application
4. Copy your **API ID** and **API Hash**

### Step 2: Configure Environment Variables

Add these to your `.env` file:

```env
# Multi-channel Telegram parser (recommended)
# Format: @channel:profile or @channel:profile:Label or -100…:profile:Label
# Profiles: flowers | cosmetics | household
TELEGRAM_CHANNELS=@your_flowers_channel:flowers:32-61/63,@dilshod_cosmetica:cosmetics:SABBI,@gegemoonofficialopt:cosmetics:GEGEMOON,-1004211535264:household:Парсинг на сайт

# Legacy single channel (used only if TELEGRAM_CHANNELS is unset; profile=flowers)
# TELEGRAM_CHANNEL_ID=@your_channel_username

# Telegram User Account (for MTProto - direct channel access)
TELEGRAM_API_ID=your_api_id                 # From https://my.telegram.org/apps
TELEGRAM_API_HASH=your_api_hash             # From https://my.telegram.org/apps
TELEGRAM_PHONE=+1234567890                  # Your phone number with country code
TELEGRAM_SESSION_STRING=                    # Will be generated after first auth
```

### Step 3: Authenticate Your Account

Run the authentication script:

```bash
cd web
npx tsx scripts/setup-telegram-auth.ts
```

This will:

1. Connect to Telegram
2. Send you a code via Telegram
3. Ask you to enter the code
4. Generate a session string
5. Save the session string to your `.env` file

**Note:** If you have 2FA enabled, you may need to temporarily disable it or use a different account.

Subscribe the authenticated account to every channel listed in `TELEGRAM_CHANNELS`.

### Step 4: Test the Parser

```bash
cd web
# All configured channels, last 48h
npx tsx scripts/test-telegram-parser.ts

# One channel
npx tsx scripts/test-telegram-parser.ts --channel @dilshod_cosmetica --hours 48

# Household megagroup (private, numeric id)
npx tsx scripts/test-telegram-parser.ts --channel -1004211535264 --hours 168

# Last 6 months (same window as backfill, without parsing-history bookkeeping)
npx tsx scripts/test-telegram-parser.ts --channel @dilshod_cosmetica --months 6
```

### Step 5: Historical Backfill (any channel)

```bash
cd web
npx tsx src/scripts/backfill-telegram-channel.ts --channel @dilshod_cosmetica
npx tsx src/scripts/backfill-telegram-channel.ts --channel -1004211535264 --profile household
```

Idempotent: already saved `(chatId, tgMessageId)` rows are skipped; `processed=true` messages are not turned into products again.

## Bot API Setup (Alternative)

If you prefer to use a bot:

1. Create a bot via @BotFather on Telegram
2. Add the bot as an admin to your channel
3. Set only `TELEGRAM_BOT_TOKEN` and channel config in `.env`

The parser will automatically fall back to Bot API mode if MTProto credentials are not available.
**Backfill (last N months) requires MTProto.**

## How It Works

1. **List metadata**: Pages through the channel (text/ids only — no bulk photo download). Backfill defaults to **last 6 months**.
2. **One Telegram post = one product**: album parts share `groupedId`; standalone posts need media + caption in the same message. No time-window merging of different posts.
3. **One post at a time**: download media → create product → GROQ → next
4. **Profile**:
   - `flowers` — price `180₽×20шт＝3600Руб`, flower GROQ prompts, category `flowers`, sell = buy × 1.3
   - `cosmetics` — price `ряд 4 шт 360`, cosmetics GROQ prompts, category `cosmetics`, sell = buy × 1.3, fixed sizes qty 24
   - `household` — price `Цена: 750 ₽` + `N набор(ов)`, place `Место:` / `Пав. … - лин.…`, phone `Тел:`, household GROQ prompts, category `Хозтовары`, sell = buy × 1.3
5. **Product Creation**: `source: TG`, unit `PIECES`

Media download retries on `TIMEOUT` / flood. Already-processed messages are skipped on re-run.

## Cron Job

```bash
0 0 * * * cd /path/to/web && npx tsx src/scripts/telegram-parser-cron.ts
```

## Troubleshooting

### "Channel not found"

- Make sure you're subscribed to the channel
- Check that channel id in `TELEGRAM_CHANNELS` is correct (with or without @)

### "Authentication failed"

- Make sure API ID and Hash are correct
- Check that your phone number includes country code
- Try running the auth script again

### "Session expired"

- Re-run the authentication script
- Update `TELEGRAM_SESSION_STRING` in your `.env`
