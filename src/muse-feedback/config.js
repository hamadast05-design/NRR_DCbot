'use strict';

// Configuration for the Muse feedback module.
//
// Everything is OFF by default. Collection additionally requires an explicit
// channel allowlist and acknowledgement that a data-use notice was published,
// so merging/deploying this module changes nothing until Alfadil opts in
// through Railway variables.

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function parseIntInRange(value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10);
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

// Private feedback/review channel chosen by Alfadil. Stored in the repo so
// no Railway variable is needed; MUSE_FEEDBACK_REVIEW_CHANNEL_ID overrides.
const DEFAULT_REVIEW_CHANNEL_ID = '1584148005286715463';

// Alfadil's Discord user ID: the only person who can talk to Muse through
// the private-channel relay, and who gets pinged on every proposal. Stored
// in the repo; MUSE_FEEDBACK_OWNER_USER_ID overrides.
const DEFAULT_OWNER_USER_ID = '1427371780087222463';

// Community channels in NR:R mostly grant View to the Verified role
// instead of @everyone (unverified members only see official channels).
// The picker treats @everyone-readable OR Verified-readable channels as
// community-readable. The role's name is not exactly "Verified", so it is
// resolved by this repo-stored ID; MUSE_FEEDBACK_VERIFIED_ROLE_ID overrides.
const DEFAULT_VERIFIED_ROLE_ID = '1422995711359848602';

function loadConfig(env = process.env) {
  return {
    // Master switch for the whole module (commands, collector, bridge).
    enabled: parseBool(env.MUSE_FEEDBACK_ENABLED, false),
    // Live collection switch. Requires noticeAcknowledged + allowlisted channels.
    collectionEnabled: parseBool(env.MUSE_FEEDBACK_COLLECTION_ENABLED, false),
    noticeAcknowledged: parseBool(env.MUSE_FEEDBACK_NOTICE_ACKNOWLEDGED, false),
    // Only these channels (or threads under them) are ever collected. This
    // env list is only a fallback: a selection saved through the
    // /muse-feedback-channels picker (Postgres) overrides it at startup.
    channelIds: parseIdList(env.MUSE_FEEDBACK_CHANNEL_IDS),
    // Optional: restrict collection/commands to one guild.
    guildId: parseId(env.MUSE_FEEDBACK_GUILD_ID),
    // Where proposals are posted for approve/reject. Defaults to Alfadil's
    // private feedback channel in the repo; the env variable overrides it.
    reviewChannelId: parseId(env.MUSE_FEEDBACK_REVIEW_CHANNEL_ID) || DEFAULT_REVIEW_CHANNEL_ID,
    // Owner for the private-channel conversation relay + proposal pings.
    ownerUserId: parseId(env.MUSE_FEEDBACK_OWNER_USER_ID) || DEFAULT_OWNER_USER_ID,
    // Verified role for picker eligibility, resolved by ID only. Defaults
    // to the repo-stored ID; the env variable overrides it.
    verifiedRoleId: parseId(env.MUSE_FEEDBACK_VERIFIED_ROLE_ID) || DEFAULT_VERIFIED_ROLE_ID,
    retentionDays: parseIntInRange(env.MUSE_FEEDBACK_RETENTION_DAYS, 90, 1, 365),
    backfillMaxDays: parseIntInRange(env.MUSE_FEEDBACK_BACKFILL_MAX_DAYS, 30, 1, 90),
    backfillMaxPerChannel: parseIntInRange(env.MUSE_FEEDBACK_BACKFILL_MAX_PER_CHANNEL, 1000, 1, 5000),
    bridgeEnabled: parseBool(env.MUSE_FEEDBACK_BRIDGE_ENABLED, false),
    bridgeSecret: String(env.MUSE_FEEDBACK_BRIDGE_SECRET || ''),
    // bot-hosting.net assigns the primary port via SERVER_PORT; Railway used PORT.
    bridgePort: parseIntInRange(
      env.MUSE_FEEDBACK_BRIDGE_PORT || env.PORT || env.SERVER_PORT, 3000, 1, 65535,
    ),
  };
}

const config = loadConfig();

function collectionReady(cfg = config) {
  return Boolean(
    cfg.enabled && cfg.collectionEnabled && cfg.noticeAcknowledged && cfg.channelIds.length > 0,
  );
}

module.exports = {
  DEFAULT_REVIEW_CHANNEL_ID,
  DEFAULT_OWNER_USER_ID,
  DEFAULT_VERIFIED_ROLE_ID,
  config,
  loadConfig,
  collectionReady,
  parseBool,
  parseIntInRange,
  parseIdList,
  parseId,
};
