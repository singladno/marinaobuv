/**
 * Telegram channel sources for product parsing.
 * Supports multiple channels with per-channel parser profiles
 * (flowers | cosmetics | household).
 */

import { env } from './env';

export type TelegramParserProfile =
  | 'flowers'
  | 'cosmetics'
  | 'household'
  | 'market';

export interface TelegramChannelConfig {
  /** Channel username (@name) or numeric id (-100...) */
  id: string;
  profile: TelegramParserProfile;
  /** Admin UI label */
  name: string;
}

const PROFILE_DEFAULT_NAMES: Record<TelegramParserProfile, string> = {
  flowers: 'Telegram — цветы',
  cosmetics: 'Telegram — косметика',
  household: 'Telegram — хозтовары',
  market: 'Telegram — рынок (AI-карточки)',
};

/** Normalize channel id: ensure @ for usernames; keep numeric / -100 ids as-is. */
export function normalizeChannelId(channelId: string): string {
  const trimmed = channelId.trim();
  if (!trimmed) return trimmed;
  // Fix mistaken "@-100…" / "@3681…" from env (numeric ids must not have @).
  if (/^@-?\d+$/.test(trimmed)) return trimmed.slice(1);
  if (trimmed.startsWith('@')) return trimmed;
  if (trimmed.startsWith('-100') || /^-?\d+$/.test(trimmed)) return trimmed;
  return `@${trimmed}`;
}

function isProfile(value: string): value is TelegramParserProfile {
  return (
    value === 'flowers' ||
    value === 'cosmetics' ||
    value === 'household' ||
    value === 'market'
  );
}

/**
 * Parse TELEGRAM_CHANNELS env.
 * Format: @channel1:flowers,@dilshod_cosmetica:cosmetics,-100…:household
 * Optional label: @dilshod_cosmetica:cosmetics:SABBI
 * Falls back to TELEGRAM_CHANNEL_ID with profile "flowers".
 */
export function getTelegramChannels(): TelegramChannelConfig[] {
  const channels = getConfiguredChannels();
  const marketId = env.TELEGRAM_MARKET_CHANNEL_ID?.trim();
  if (marketId) {
    const id = normalizeChannelId(marketId);
    if (!channels.some(c => normalizeChannelId(c.id) === id)) {
      channels.push({
        id,
        profile: 'market',
        name: PROFILE_DEFAULT_NAMES.market,
      });
    }
  }
  return channels;
}

function getConfiguredChannels(): TelegramChannelConfig[] {
  const raw = env.TELEGRAM_CHANNELS;
  if (raw && raw.length > 0) {
    return raw.map(entry => {
      const parts = entry
        .split(':')
        .map(p => p.trim())
        .filter(Boolean);
      if (parts.length < 2) {
        throw new Error(
          `Invalid TELEGRAM_CHANNELS entry "${entry}". Expected id:profile or id:profile:name`
        );
      }
      const id = normalizeChannelId(parts[0]);
      const profileRaw = parts[1].toLowerCase();
      if (!isProfile(profileRaw)) {
        throw new Error(
          `Invalid Telegram parser profile "${parts[1]}" for ${id}. Use flowers, cosmetics, household, or market`
        );
      }
      const name =
        parts.slice(2).join(':') || PROFILE_DEFAULT_NAMES[profileRaw];
      return { id, profile: profileRaw, name };
    });
  }

  if (env.TELEGRAM_CHANNEL_ID) {
    return [
      {
        id: normalizeChannelId(env.TELEGRAM_CHANNEL_ID),
        profile: 'flowers',
        name: '32-61/63 Telegram',
      },
    ];
  }

  return [];
}

export function getTelegramChannelById(
  channelId: string
): TelegramChannelConfig | undefined {
  const normalized = normalizeChannelId(channelId);
  return getTelegramChannels().find(
    c => normalizeChannelId(c.id) === normalized
  );
}
