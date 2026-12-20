'use strict';

// Pure channel-selection logic for the Muse feedback channel picker.
// No Discord or database imports here so it is smoke-testable anywhere:
// the picker UI (channel-picker.js) builds plain channel descriptors and
// the store (database.js) persists the chosen IDs.
//
// Safety rule: only community-readable text / announcement / forum
// channels may ever be selected. Community-readable means @everyone OR the
// Verified role can view the channel (most NR:R community channels grant
// View to Verified instead of @everyone; unverified members only see the
// official channels). Channels readable only by staff/other roles, DMs,
// voice/category channels, the proposal review channel, and channels whose
// name looks like a logs channel are rejected here even if a stale menu or
// a crafted interaction submits them.

// Discord ChannelType values (kept numeric to stay dependency-free).
const CHANNEL_TYPE = {
  GuildText: 0,
  DM: 1,
  GuildVoice: 2,
  GroupDM: 3,
  GuildCategory: 4,
  GuildAnnouncement: 5,
  GuildForum: 15,
};

const SELECTABLE_TYPES = new Set([
  CHANNEL_TYPE.GuildText,
  CHANNEL_TYPE.GuildAnnouncement,
  CHANNEL_TYPE.GuildForum,
]);

const SELECT_MENU_MAX_OPTIONS = 25; // Discord hard limit per select menu.
const MENUS_PER_PAGE = 3; // 3 menus x 25 = 75 channels per picker page.

function sanitizeChannelIds(value) {
  const parts = Array.isArray(value) ? value : String(value || '').split(/[,\s]+/);
  const ids = parts
    .map((part) => String(part || '').trim())
    .filter((part) => /^\d{17,20}$/.test(part));
  return [...new Set(ids)];
}

// A channel "looks like logs" when any name token is log/logs, e.g.
// "mod-logs", "logs", "audit_log". "blog" or "catalogue" do not match.
function looksLikeLogsChannel(name) {
  return String(name || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((token) => token === 'log' || token === 'logs');
}

// Resolve the Verified role from plain role descriptors [{ id, name }].
// An explicit role ID (cfg.verifiedRoleId) wins; otherwise match
// cfg.verifiedRoleName exactly, case-insensitive. Zero or multiple name
// matches never guess: role is null and warning explains the fallback to
// @everyone-only eligibility.
function resolveVerifiedRole(roles, cfg = {}) {
  const list = roles || [];
  if (cfg.verifiedRoleId) {
    const role = list.find((r) => r.id === cfg.verifiedRoleId) || null;
    return {
      role,
      warning: role ? null
        : `Verified role ID ${cfg.verifiedRoleId} was not found in this server; `
          + 'showing @everyone-readable channels only.',
    };
  }
  const wanted = String(cfg.verifiedRoleName || 'Verified').trim().toLowerCase();
  const matches = list.filter((r) => String(r.name || '').trim().toLowerCase() === wanted);
  if (matches.length === 1) return { role: matches[0], warning: null };
  if (matches.length === 0) {
    return {
      role: null,
      warning: `No role named "${cfg.verifiedRoleName || 'Verified'}" was found; `
        + 'showing @everyone-readable channels only.',
    };
  }
  return {
    role: null,
    warning: `${matches.length} roles are named "${cfg.verifiedRoleName || 'Verified'}"; `
      + 'refusing to guess which is the Verified role, so only '
      + '@everyone-readable channels are shown. Set MUSE_FEEDBACK_VERIFIED_ROLE_ID to disambiguate.',
  };
}

// Descriptor shape: { id, name, type, guildId, publicReadable,
// verifiedReadable, communityReadable, visibility } where visibility is
// 'public' (@everyone), 'verified' (Verified role only) or null.
// Returns null when selectable, otherwise a short rejection reason.
function channelRejectionReason(channel, { reviewChannelId = null, guildId = null } = {}) {
  if (!channel || !channel.id) return 'not-found';
  if (guildId && channel.guildId && channel.guildId !== guildId) return 'wrong-server';
  if (channel.type === CHANNEL_TYPE.DM || channel.type === CHANNEL_TYPE.GroupDM) return 'dm';
  if (!SELECTABLE_TYPES.has(channel.type)) return 'unsupported-type';
  if (reviewChannelId && channel.id === reviewChannelId) return 'review-channel';
  if (looksLikeLogsChannel(channel.name)) return 'logs-channel';
  const communityReadable = channel.communityReadable
    ?? Boolean(channel.publicReadable || channel.verifiedReadable);
  if (!communityReadable) return 'private';
  return null;
}

function isSelectableChannel(channel, options) {
  return channelRejectionReason(channel, options) === null;
}

// Validate a submitted selection against fresh channel descriptors.
// Unknown IDs are rejected as not-found (deleted channel or crafted input).
function validateSelection(ids, channels, options = {}) {
  const byId = new Map((channels || []).map((channel) => [channel.id, channel]));
  const accepted = [];
  const rejected = [];
  for (const id of sanitizeChannelIds(ids)) {
    const channel = byId.get(id);
    const reason = channelRejectionReason(channel, options);
    if (reason) rejected.push({ id, name: channel?.name || null, reason });
    else accepted.push(id);
  }
  return { accepted, rejected };
}

function chunkChannels(channels, size = SELECT_MENU_MAX_OPTIONS) {
  const chunks = [];
  const list = channels || [];
  for (let i = 0; i < list.length; i += size) chunks.push(list.slice(i, i + size));
  return chunks;
}

function pageCount(channelCount, menusPerPage = MENUS_PER_PAGE) {
  return Math.max(1, Math.ceil(channelCount / (SELECT_MENU_MAX_OPTIONS * menusPerPage)));
}

// Apply a selection to the live config object. Collector, status command,
// backfill and bridge /health all read cfg.channelIds at call time, so
// replacing the array takes effect immediately without a redeploy.
function applyChannelSelection(cfg, ids) {
  cfg.channelIds = sanitizeChannelIds(ids);
  return cfg.channelIds;
}

// Load the persisted selection at startup. A stored selection (including a
// stored empty list from Clear + Save) overrides the
// MUSE_FEEDBACK_CHANNEL_IDS env fallback; no stored row keeps the env list.
async function loadChannelSelection({ store, cfg }) {
  const stored = await store.getChannelSelection();
  if (Array.isArray(stored)) {
    applyChannelSelection(cfg, stored);
    return { source: 'database', channelIds: cfg.channelIds };
  }
  return { source: 'env', channelIds: cfg.channelIds };
}

async function saveChannelSelection({ store, cfg, ids, updatedBy = null }) {
  const clean = sanitizeChannelIds(ids);
  await store.saveChannelSelection(clean, updatedBy);
  applyChannelSelection(cfg, clean);
  return cfg.channelIds;
}

module.exports = {
  CHANNEL_TYPE,
  SELECTABLE_TYPES,
  SELECT_MENU_MAX_OPTIONS,
  MENUS_PER_PAGE,
  sanitizeChannelIds,
  looksLikeLogsChannel,
  resolveVerifiedRole,
  channelRejectionReason,
  isSelectableChannel,
  validateSelection,
  chunkChannels,
  pageCount,
  applyChannelSelection,
  loadChannelSelection,
  saveChannelSelection,
};
