'use strict';

// Noam AI collection adapter over the shared message-collection core
// (src/message-collection, introduced in PR #1 for Muse feedback).
//
// What changed vs. Noam's original collector, and why:
// - Eligibility, sensitive-content filtering, opt-out checks, edit/delete
//   sync and bounded backfill now come from the shared core, so privacy
//   behaviour is identical across muse-feedback, Noam AI and future
//   game-advice. This file only owns Noam-specific policy.
// - SAFER DEFAULT: the original collector crawled *every* public channel.
//   The shared core is allowlist-based, so Noam now collects only channels
//   listed in NOAM_COLLECTION_CHANNEL_IDS (threads under them included).
//   Empty allowlist = collects nothing, even if the switches are on.
//   Alfadil can list the official/community channels he wants indexed.
// - The community-readable check is kept as an extra gate on top of the
//   allowlist: a configured channel readable by neither @everyone nor the
//   Verified role (private/logs) is never collected. Most NR:R community
//   channels are Verified-readable rather than @everyone-readable, so an
//   @everyone-only gate would silently skip nearly everything.
// - Historical collection (!noam-collect) still discovers public threads
//   under allowlisted parents and records per-target state, but each
//   target is backfilled through the core with no per-channel cap and no
//   lookback limit (full allowlisted history, Alfadil 2026-12-29).
//   Upserts are idempotent, so re-running rescans and fills gaps; that is
//   also how an interrupted collect is resumed.
// - Noam's tables, opt-outs, notice gate and kill switch are unchanged.

const { config } = require('./config');
const core = require('../message-collection');

// discord.js is required lazily with numeric fallbacks so this module can be
// smoke-tested with plain node and fake channels (no Discord, no database).
let ChannelType;
let PermissionFlagsBits;
try {
  ({ ChannelType, PermissionFlagsBits } = require('discord.js'));
} catch {
  ChannelType = { GuildText: 0, GuildAnnouncement: 5, PublicThread: 11, GuildForum: 15, GuildMedia: 16 };
  PermissionFlagsBits = { ViewChannel: 1024n };
}

const PARENT_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.GuildForum, ChannelType.GuildMedia];
const runningGuilds = new Set();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function roleCanView(channel, role) {
  if (!role) return false;
  try {
    return Boolean(channel.permissionsFor?.(role)?.has(PermissionFlagsBits.ViewChannel));
  } catch {
    return false;
  }
}

// Community-readable = readable by @everyone OR by the Verified role.
// Anything readable by neither (private, logs, staff-only) fails this gate
// even if its ID was allowlisted by mistake.
function isCollectableParent(channel, verifiedRoleId = config.verifiedRoleId) {
  if (!channel?.guild || channel.isDMBased?.() || !PARENT_TYPES.includes(channel.type)) return false;
  if (roleCanView(channel, channel.guild.roles.everyone)) return true;
  const verifiedRole = verifiedRoleId
    ? (channel.guild.roles.cache?.get?.(verifiedRoleId) || verifiedRoleId)
    : null;
  return roleCanView(channel, verifiedRole);
}

function canReadCollectableChannel(channel, verifiedRoleId = config.verifiedRoleId) {
  if (!channel?.guild || channel.isDMBased?.()) return false;
  if (channel.type === ChannelType.PublicThread) return isCollectableParent(channel.parent, verifiedRoleId);
  return [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)
    && isCollectableParent(channel, verifiedRoleId);
}

// Backwards-compatible aliases (older name said "public"; the gate now
// also accepts Verified-readable community channels).
const isPublicParent = isCollectableParent;
const canReadPublicChannel = canReadCollectableChannel;

function collectionReady(cfg) {
  return Boolean(
    cfg.collectionEnabled
    && cfg.collectionNoticeAcknowledged
    && Array.isArray(cfg.collectionChannelIds)
    && cfg.collectionChannelIds.length > 0,
  );
}

// Map a shared-core record onto Noam's existing storeMessages() shape, so
// noam_knowledge_messages, its search vector and the is_noam flag keep
// working exactly as before. storeMessages() re-checks sensitivity and
// opt-outs at the DB layer (defense in depth).
function adaptStore(store, cfg) {
  const noamIds = new Set(cfg.noamUserIds || []);
  return {
    isOptedOut: (userId) => store.isOptedOut(userId),
    async storeMessage(record) {
      await store.storeMessages([{
        messageId: record.messageId,
        guildId: record.guildId,
        channelId: record.channelId,
        userId: record.authorId,
        username: record.authorUsername || 'Unknown',
        content: record.content,
        createdAt: record.createdAt instanceof Date ? record.createdAt.toISOString() : record.createdAt,
        isNoam: noamIds.has(record.authorId),
      }]);
    },
    async deleteMessage(messageId) {
      await store.deleteMessage(messageId);
      return 1;
    },
  };
}

function createNoamCollector({ cfg = config, store } = {}) {
  // Lazy default store so importing this module (e.g. in smoke tests) does
  // not pull in the database/pg stack.
  const lazyStore = {
    isOptedOut: (userId) => (store || require('./database')).isOptedOut(userId),
    storeMessages: (rows) => (store || require('./database')).storeMessages(rows),
    deleteMessage: (id) => (store || require('./database')).deleteMessage(id),
    clearCollectionErrors: () => (store || require('./database')).clearCollectionErrors(),
    recordCollectionError: (...args) => (store || require('./database')).recordCollectionError(...args),
    registerCollectionTarget: (...args) => (store || require('./database')).registerCollectionTarget(...args),
    updateCollectionState: (...args) => (store || require('./database')).updateCollectionState(...args),
  };
  const resolvedStore = lazyStore;
  const adaptedStore = adaptStore(resolvedStore, cfg);

  // Live collection requires the kill switch; historical backfill keeps the
  // original semantics (notice + allowlist, admin-triggered) so the
  // documented "collect history first, then enable live" flow still works.
  function boundCollector(channelIds, { historical = false } = {}) {
    return core.createCollector({
      isReady: () => (historical
        ? Boolean(cfg.collectionNoticeAcknowledged && cfg.collectionChannelIds?.length)
        : collectionReady(cfg)),
      channelIds,
      guildId: cfg.guildId,
      store: adaptedStore,
      // Uncapped: full allowlisted history. Pacing keeps an uncapped
      // walk friendly to Discord rate limits.
      backfillMaxDays: null,
      backfillMaxPerChannel: null,
      backfillPageDelayMs: 200,
    });
  }

  async function storeLiveMessage(message) {
    if (!collectionReady(cfg)) return { stored: false, reason: 'collection-not-ready' };
    if (!message?.guild || message.guild.id !== cfg.guildId) return { stored: false, reason: 'wrong-guild' };
    if (!canReadCollectableChannel(message.channel, cfg.verifiedRoleId)) return { stored: false, reason: 'not-community-readable' };
    return boundCollector(cfg.collectionChannelIds).collectMessage(message);
  }

  async function handleMessageUpdate(oldMessage, newMessage) {
    if (!newMessage?.id) return { stored: false, reason: 'no-message' };
    // If the channel is no longer community-readable, drop any stored copy.
    if (newMessage.channel && !canReadCollectableChannel(newMessage.channel, cfg.verifiedRoleId)) {
      await adaptedStore.deleteMessage(newMessage.id);
      return { stored: false, reason: 'not-community-readable' };
    }
    return boundCollector(cfg.collectionChannelIds || []).handleMessageUpdate(oldMessage, newMessage);
  }

  async function handleMessageDelete(message) {
    if (!message?.id) return 0;
    return adaptedStore.deleteMessage(message.id);
  }

  // Public-thread discovery under allowlisted parents, full archive (kept from the
  // original collector; eligibility/storage still go through the core).
  async function fetchPublicThreads(parent) {
    const threads = [];
    const failures = [];
    try {
      const active = await parent.threads.fetchActive();
      for (const thread of active.threads.values()) {
        if (thread.type === ChannelType.PublicThread) threads.push(thread);
      }
    } catch (error) {
      failures.push({ parentId: parent.id, stage: 'active_threads', error: String(error?.message || error).slice(0, 300) });
      console.warn('[NoamAI] Active public-thread discovery failed', parent.id, error?.message || error);
    }
    if (typeof parent.threads?.fetchArchived !== 'function') return { threads, failures };
    let before = new Date();
    let pageCount = 0;
    const seenCursors = new Set();
    while (true) {
      try {
        const archived = await parent.threads.fetchArchived({ type: 'public', limit: 100, before });
        const values = [...archived.threads.values()];
        if (!values.length) break;
        for (const thread of values) {
          if (thread.type === ChannelType.PublicThread) threads.push(thread);
        }
        const oldest = values.reduce((a, b) => (a.createdTimestamp < b.createdTimestamp ? a : b));
        if (!archived.hasMore) break;
        const nextBefore = oldest.id;
        if (seenCursors.has(nextBefore)) {
          failures.push({ parentId: parent.id, stage: 'archived_threads', error: 'Discord archive pagination cursor did not move; stopped to prevent a repeated-page loop.' });
          break;
        }
        seenCursors.add(nextBefore);
        before = nextBefore;
        pageCount += 1;
        await sleep(pageCount % 10 === 0 ? 500 : 200);
      } catch (error) {
        failures.push({ parentId: parent.id, stage: 'archived_threads', error: String(error?.message || error).slice(0, 300) });
        console.warn('[NoamAI] Archived public-thread discovery failed', parent.id, error?.message || error);
        break;
      }
    }
    return { threads: [...new Map(threads.map((thread) => [thread.id, thread])).values()], failures };
  }

  // Historical collection for !noam-collect. Same report shape as before so
  // !noam-status / !noam-diagnose keep working.
  async function collectGuild(guild) {
    if (!cfg.collectionNoticeAcknowledged) {
      throw new Error('Collection is locked until the server-wide data-use notice is published and acknowledged.');
    }
    if (!cfg.collectionChannelIds?.length) {
      throw new Error('Collection is locked until NOAM_COLLECTION_CHANNEL_IDS lists the channels Noam may index.');
    }
    if (runningGuilds.has(guild.id)) return { started: false, reason: 'already_running' };
    runningGuilds.add(guild.id);
    const report = { started: true, discovered: 0, completed: 0, failed: 0, skipped: 0, newlyStored: 0, discoveryFailures: [] };
    try {
      await resolvedStore.clearCollectionErrors();
      const targets = [];
      for (const channelId of cfg.collectionChannelIds) {
        const channel = guild.channels.cache.get(channelId)
          || await guild.channels.fetch(channelId).catch(() => null);
        if (!channel) {
          report.skipped += 1;
          continue;
        }
        if ([ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type) && isCollectableParent(channel, cfg.verifiedRoleId)) {
          targets.push(channel);
        } else if (channel.type === ChannelType.PublicThread && canReadCollectableChannel(channel, cfg.verifiedRoleId)) {
          targets.push(channel);
        } else if (!isCollectableParent(channel, cfg.verifiedRoleId)) {
          // Configured but readable by neither @everyone nor Verified
          // (private/logs): never collect it.
          report.skipped += 1;
          continue;
        }
        if (PARENT_TYPES.includes(channel.type) && channel.threads) {
          const discovery = await fetchPublicThreads(channel);
          targets.push(...discovery.threads);
          report.discoveryFailures.push(...discovery.failures);
          for (const failure of discovery.failures) {
            await resolvedStore.recordCollectionError(failure.parentId, failure.stage, failure.error);
          }
        }
      }
      const uniqueTargets = [...new Map(targets.map((channel) => [channel.id, channel])).values()];
      report.discovered = uniqueTargets.length;
      for (const channel of uniqueTargets) {
        await resolvedStore.registerCollectionTarget(channel.id, channel.isThread?.() ? 'public_thread' : 'community_channel');
      }
      for (const channel of uniqueTargets) {
        try {
          // One core backfill per target so per-target state stays meaningful.
          const result = await boundCollector([channel.id], { historical: true })
            .backfill(guild);
          if (result.reason) {
            report.skipped += 1;
            await resolvedStore.updateCollectionState(channel.id, null, false, 0, result.reason);
          } else {
            report.completed += 1;
            report.newlyStored += result.stored;
            await resolvedStore.updateCollectionState(channel.id, null, true, result.stored, null);
          }
        } catch (error) {
          report.failed += 1;
          const detail = String(error?.message || error).slice(0, 500);
          await resolvedStore.updateCollectionState(channel.id, null, false, 0, detail)
            .catch((dbError) => console.error('[NoamAI] Could not save collection failure', channel.id, dbError?.message || dbError));
          console.error('[NoamAI] Collection failed for channel/thread', channel.id, detail);
        }
      }
      report.discoveryFailed = report.discoveryFailures.length;
      console.log('[NoamAI] Historical collection audit:', JSON.stringify(report));
      return report;
    } finally {
      runningGuilds.delete(guild.id);
    }
  }

  return { collectGuild, storeLiveMessage, handleMessageUpdate, handleMessageDelete, canReadCollectableChannel, canReadPublicChannel };
}

const defaultCollector = createNoamCollector();

module.exports = {
  createNoamCollector,
  collectionReady,
  canReadCollectableChannel,
  isCollectableParent,
  canReadPublicChannel,
  isPublicParent,
  collectGuild: defaultCollector.collectGuild,
  storeLiveMessage: defaultCollector.storeLiveMessage,
  handleMessageUpdate: defaultCollector.handleMessageUpdate,
  handleMessageDelete: defaultCollector.handleMessageDelete,
};
