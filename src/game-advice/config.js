'use strict';

// Configuration for the game-advice module (PR #3 foundation).
//
// Everything is OFF by default, mirroring src/muse-feedback/config.js.
// Collection additionally requires an explicit gameplay-channel allowlist and
// acknowledgement that a data-use notice was published, so merging/deploying
// this module changes nothing until Alfadil opts in through Railway variables.
//
// NOTE: the parse helpers are intentionally duplicated from muse-feedback for
// now. Once the shared core at src/message-collection/ settles, these should
// be imported from there instead (see collector.js for the assumed API).

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function parseIntInRange(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseFloatInRange(value, fallback, min, max) {
  const parsed = Number.parseFloat(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseIdList(value) {
  if (!value) return [];
  const ids = String(value)
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter((part) => /^\d{17,20}$/.test(part));
  return [...new Set(ids)];
}

function parseId(value) {
  const trimmed = String(value || '').trim();
  return /^\d{17,20}$/.test(trimmed) ? trimmed : null;
}

const DEFAULT_CATEGORIES = [
  'general',
  'beginner',
  'combat',
  'economy',
  'diplomacy',
  'nation-building',
  'events',
];

function parseCategories(value) {
  if (!value) return [...DEFAULT_CATEGORIES];
  const categories = String(value)
    .split(/[,\s]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => /^[a-z0-9][a-z0-9-]{0,39}$/.test(part));
  return categories.length ? [...new Set(categories)] : [...DEFAULT_CATEGORIES];
}

function loadConfig(env = process.env) {
  return {
    // Master switch for the whole module (commands, collector, bridge).
    enabled: parseBool(env.GAME_ADVICE_ENABLED, false),
    // Live collection switch. Requires noticeAcknowledged + allowlisted channels.
    collectionEnabled: parseBool(env.GAME_ADVICE_COLLECTION_ENABLED, false),
    noticeAcknowledged: parseBool(env.GAME_ADVICE_NOTICE_ACKNOWLEDGED, false),
    // Only these gameplay channels (or threads under them) are ever collected.
    channelIds: parseIdList(env.GAME_ADVICE_CHANNEL_IDS),
    // Optional: restrict collection/commands to one guild.
    guildId: parseId(env.GAME_ADVICE_GUILD_ID),
    // Where candidate tips are posted for approve/reject. Empty = tips are
    // stored only and can be listed through the bridge API.
    reviewChannelId: parseId(env.GAME_ADVICE_REVIEW_CHANNEL_ID),
    retentionDays: parseIntInRange(env.GAME_ADVICE_RETENTION_DAYS, 90, 1, 365),
    backfillMaxDays: parseIntInRange(env.GAME_ADVICE_BACKFILL_MAX_DAYS, 30, 1, 90),
    backfillMaxPerChannel: parseIntInRange(env.GAME_ADVICE_BACKFILL_MAX_PER_CHANNEL, 1000, 1, 5000),
    // Tip quality model.
    categories: parseCategories(env.GAME_ADVICE_CATEGORIES),
    // Candidates below this confidence are refused at creation time.
    minConfidence: parseFloatInRange(env.GAME_ADVICE_MIN_CONFIDENCE, 0.5, 0, 1),
    // Non-staff candidates must cite source message IDs (grounding).
    requireSources: parseBool(env.GAME_ADVICE_REQUIRE_SOURCES, true),
    // Anti-spam for !game-tip, per user+channel.
    serveCooldownSeconds: parseIntInRange(env.GAME_ADVICE_SERVE_COOLDOWN_SECONDS, 30, 0, 3600),
    // Bridge. Standalone listening is OFF unless explicitly enabled with its
    // own port: the muse-feedback bridge already owns Railway's PORT, so the
    // preferred integration is mounting this module's router on that bridge
    // (see bridge.js). The secret falls back to the muse-feedback bridge
    // secret so one credential can serve both; a dedicated secret is cleaner.
    bridgeEnabled: parseBool(env.GAME_ADVICE_BRIDGE_ENABLED, false),
    bridgeSecret: String(env.GAME_ADVICE_BRIDGE_SECRET || env.MUSE_FEEDBACK_BRIDGE_SECRET || ''),
    bridgePort: parseIntInRange(env.GAME_ADVICE_BRIDGE_PORT, 0, 0, 65535),
    // Automatic tip posting is deliberately NOT implemented in this PR.
    // This flag is reserved/documented only; nothing reads it yet.
    autoPostEnabled: false,
  };
}

const config = loadConfig();

function collectionReady(cfg = config) {
  return Boolean(
    cfg.enabled && cfg.collectionEnabled && cfg.noticeAcknowledged && cfg.channelIds.length > 0,
  );
}

module.exports = {
  config,
  loadConfig,
  collectionReady,
  DEFAULT_CATEGORIES,
  parseBool,
  parseIntInRange,
  parseFloatInRange,
  parseIdList,
  parseId,
  parseCategories,
};
