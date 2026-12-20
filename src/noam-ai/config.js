const NRR_GUILD_ID = '1082454086231801916';
const NOAM_CHANNEL_ID = '1572013456092045423';
const NOAM_AVATAR_URL = 'https://cdn.imageurlgenerator.com/uploads/9835b4aa-ea4b-4a13-97a8-254f69c2c4e5.png';
const NOAM_DISPLAY_NAME = 'noam';

const NOAM_USER_IDS = [
  '830865461021114438',
  '1356667738516357416',
  '1262610664795537503',
];

// Official NRR sources used to rank authoritative Discord history.
// Keep each channel ID listed only once.
const OFFICIAL_CHANNEL_IDS = [
  '1546188498791301173',
  '1553402892784894095',
  '1082455815627215008',
  '1448669216294043802',
  '1082454335142760489',
  '1082455849487843400',
  '1544095202715897916',
  '1487521278591111399',
];

const config = {
  enabled: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_MODEL),
  apiKey: process.env.GEMINI_API_KEY || null,
  model: process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
  guildId: NRR_GUILD_ID,
  channelId: NOAM_CHANNEL_ID,
  avatarUrl: NOAM_AVATAR_URL,
  displayName: NOAM_DISPLAY_NAME,
  noamUserIds: NOAM_USER_IDS,
  officialChannelIds: OFFICIAL_CHANNEL_IDS,
  lookbackDays: 365,
  cooldownMs: 7000,
  maxOutputTokens: Math.max(256, Number.parseInt(process.env.NOAM_AI_MAX_OUTPUT_TOKENS || '1024', 10) || 1024),
  historyLimit: 8,
  // Accept the canonical acknowledged flag and its shorter alias.
  collectionNoticeAcknowledged:
    (process.env.NOAM_COLLECTION_NOTICE_ACKNOWLEDGED ?? process.env.NOAM_COLLECTION_NOTICE_ACK) === 'true',
  collectionEnabled: process.env.NOAM_COLLECTION_ENABLED === 'true',
  // Shared-collector allowlist (PR #2): only these channels (and public
  // threads under them) are indexed. Empty = collect nothing. This replaces
  // the original all-public-channels crawl with a safer explicit list.
  collectionChannelIds: [...new Set(String(process.env.NOAM_COLLECTION_CHANNEL_IDS || '')
    .split(/[,\s]+/).map(value => value.trim()).filter(value => /^\d{17,20}$/.test(value)))],
  collectionMaxPerChannel: Math.min(50000, Math.max(1,
    Number.parseInt(process.env.NOAM_COLLECTION_MAX_PER_CHANNEL || '5000', 10) || 5000)),
};
module.exports = { config };
