'use strict';

// Shared message-collection core for the NR:R Bot.
//
// One implementation of the privacy-sensitive parts — channel allowlisting,
// sensitive-content filtering, opt-out checks, edit/delete sync, bounded
// backfill — reused by every feature that learns from community messages:
//   - src/muse-feedback  (community feedback for Muse)
//   - src/noam-ai        (planned: Noam knowledge collection, PR #2)
//   - src/game-advice    (planned: gameplay tips, PR #3)
//
// Each feature keeps its own config (switches, allowlist, notice gate), its
// own tables, and its own opt-out list; this core only decides *whether* a
// message may be stored and hands a serialized record to the feature's
// store. The store is injectable so everything here is smoke-testable
// without Discord or a database.
//
// Store contract:
//   isOptedOut(userId) -> Promise<boolean>
//   storeMessage(record) -> Promise<void>   (upsert by messageId)
//   deleteMessage(messageId) -> Promise<number>

const SENSITIVE_PATTERNS = [
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i, // email
  /\b(?:\d[ -]?){13,19}\b/, // card-like digit runs
  /\b(password|passwd|secret|api[_-]?key|access[_-]?token|bot[_-]?token)\b\s*[:=]/i,
  /[\w-]{24,}\.[\w-]{6,}\.[\w-]{27,}/, // Discord-token-shaped strings
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:\+?\d{1,3}[ -]?)?(?:\(?\d{3}\)?[ -]?)\d{3}[ -]?\d{4}\b/, // phone-like
];

function hasSensitivePattern(content) {
  const text = String(content || '');
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

function channelAllowlisted(message, channelIds) {
  const channelId = message.channelId || message.channel?.id;
  const parentId = message.channel?.parentId || null;
  return channelIds.includes(channelId) || Boolean(parentId && channelIds.includes(parentId));
}

// Pure eligibility check (no DB): guild message, human author, allowlisted
// channel/thread, non-empty text, nothing sensitive-looking.
function isEligibleMessage(message, { channelIds = [], guildId = null } = {}) {
  if (!message || !message.guildId || !message.author) return false;
  if (message.author.bot || message.webhookId) return false;
  if (guildId && message.guildId !== guildId) return false;
  if (!channelAllowlisted(message, channelIds)) return false;
  const content = String(message.cleanContent || message.content || '').trim();
  if (!content) return false;
  if (hasSensitivePattern(content)) return false;
  return true;
}

function serializeMessage(message, { maxContentLength = 4000 } = {}) {
  return {
    messageId: message.id,
    guildId: message.guildId,
    channelId: message.channelId || message.channel?.id,
    parentChannelId: message.channel?.parentId || null,
    authorId: message.author.id,
    authorUsername: message.member?.displayName || message.author.globalName || message.author.username || null,
    // cleanContent resolves mentions to readable names (Noam parity);
    // fall back to raw content for partial/test messages.
    content: String(message.cleanContent || message.content || '').trim().slice(0, maxContentLength),
    replyToMessageId: message.reference?.messageId || null,
    attachmentsCount: message.attachments?.size ?? message.attachments?.length ?? 0,
    createdAt: message.createdAt || new Date(message.createdTimestamp || Date.now()),
    editedAt: message.editedAt || null,
  };
}

// Create a collector bound to one feature's config + store.
//   isReady()  -> whether collection may run at all (switches/notice/allowlist)
//   channelIds -> allowlisted channel IDs (threads under them included)
//   guildId    -> optional single-guild restriction
//   store      -> see contract above
function createCollector({
  isReady = () => false,
  channelIds = [],
  guildId = null,
  store,
  backfillMaxDays = 30,
  backfillMaxPerChannel = 1000,
  maxContentLength = 4000,
} = {}) {
  if (!store) throw new Error('createCollector requires a store');
  const eligibility = { channelIds, guildId };

  async function collectMessage(message) {
    if (!isReady()) return { stored: false, reason: 'collection-not-ready' };
    if (!isEligibleMessage(message, eligibility)) return { stored: false, reason: 'not-eligible' };
    if (await store.isOptedOut(message.author.id)) return { stored: false, reason: 'opted-out' };
    await store.storeMessage(serializeMessage(message, { maxContentLength }));
    return { stored: true };
  }

  async function handleMessageUpdate(oldMessage, newMessage) {
    if (!newMessage?.id) return { stored: false, reason: 'no-message' };
    // An edit can make a stored message sensitive or empty: drop the copy.
    if (!isEligibleMessage(newMessage, eligibility)) {
      await store.deleteMessage(newMessage.id);
      return { stored: false, reason: 'not-eligible-after-edit' };
    }
    return collectMessage(newMessage);
  }

  async function handleMessageDelete(message) {
    if (!message?.id) return 0;
    return store.deleteMessage(message.id);
  }

  // Bounded historical backfill for allowlisted channels. Callers enforce
  // admin permission; this enforces readiness, caps, eligibility, opt-outs.
  async function backfill(guild, { days } = {}) {
    if (!isReady()) return { stored: 0, scanned: 0, reason: 'collection-not-ready' };
    const boundedDays = Math.min(backfillMaxDays, Math.max(1, Number.parseInt(days, 10) || 7));
    const cutoff = Date.now() - boundedDays * 24 * 60 * 60 * 1000;
    const optOutCache = new Map();
    let stored = 0;
    let scanned = 0;

    for (const channelId of channelIds) {
      const channel = guild.channels.cache.get(channelId)
        || await guild.channels.fetch(channelId).catch(() => null);
      if (!channel?.messages?.fetch) continue;
      let before;
      let channelStored = 0;
      while (channelStored < backfillMaxPerChannel) {
        const batch = await channel.messages.fetch({ limit: 100, before }).catch(() => null);
        if (!batch || batch.size === 0) break;
        let reachedCutoff = false;
        for (const message of batch.values()) {
          scanned += 1;
          before = message.id;
          if (message.createdTimestamp < cutoff) { reachedCutoff = true; continue; }
          if (!isEligibleMessage(message, eligibility)) continue;
          if (!optOutCache.has(message.author.id)) {
            optOutCache.set(message.author.id, await store.isOptedOut(message.author.id));
          }
          if (optOutCache.get(message.author.id)) continue;
          await store.storeMessage(serializeMessage(message, { maxContentLength }));
          stored += 1;
          channelStored += 1;
          if (channelStored >= backfillMaxPerChannel) break;
        }
        if (reachedCutoff || batch.size < 100) break;
      }
    }
    return { stored, scanned, days: boundedDays };
  }

  return { collectMessage, handleMessageUpdate, handleMessageDelete, backfill };
}

module.exports = {
  SENSITIVE_PATTERNS,
  hasSensitivePattern,
  channelAllowlisted,
  isEligibleMessage,
  serializeMessage,
  createCollector,
};
