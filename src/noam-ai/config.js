const NRR_GUILD_ID = '1082454086231801916';
// Noam lives in General Chat (Alfadil, 2026-12-29) and only replies when
// triggered (bot mention, reply to his webhook message, or his name), so
// activity is not redirected out of General into a separate AI channel.
const NOAM_CHANNEL_ID = '1487521278591111399';
// The old Talk to Noam channel stays active as the testing channel
// (Alfadil, 2026-12-29): there Noam replies to every human message, so he
// can be tested privately before/while he is live in General Chat.
const NOAM_TEST_CHANNEL_ID = '1572013456092045423';
// Most NR:R community channels are readable by the Verified role rather
// than @everyone. Collection accepts @everyone-readable OR
// Verified-readable allowlisted channels; anything readable by neither
// (private/logs/DM) is never collected. Resolved by ID (name is styled).
const VERIFIED_ROLE_ID = '1422995711359848602';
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
  enabled: Boolean(process.env.GEMINI_API_KEY), // GEMINI_MODEL is optional; see default below
  apiKey: process.env.GEMINI_API_KEY || null,
  model: process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
  guildId: NRR_GUILD_ID,
  channelId: NOAM_CHANNEL_ID,
  testChannelId: NOAM_TEST_CHANNEL_ID,
  avatarUrl: NOAM_AVATAR_URL,
  displayName: NOAM_DISPLAY_NAME,
  noamUserIds: NOAM_USER_IDS,
  officialChannelIds: OFFICIAL_CHANNEL_IDS,
  verifiedRoleId: VERIFIED_ROLE_ID,
  // No cooldown / quota guard (Alfadil, 2026-12-29): expected volume is
  // ~100-150 requests/day against the free tier, so Noam answers every
  // trigger. Historical collection is likewise uncapped (full allowlisted
  // history, no per-channel or lookback limit).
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
};
module.exports = { config };
