'use strict';

// Pure Noam AI helpers (no Discord, database, or Gemini imports) so trigger
// detection, style-example selection, and recent-context merging can be
// unit-tested with plain node.

const NOAM_NAME_PATTERN = /\bnoam\b/i;

function stripBotMention(content, botUserId) {
  let text = String(content || '');
  if (botUserId) {
    text = text.replace(new RegExp(`<@!?${botUserId}>`, 'g'), ' ');
  }
  return text.replace(/\s+/g, ' ').trim();
}

// Noam lives in General Chat, so he must not answer every message. He is
// triggered only by: mentioning the NR:R bot, replying to a Noam webhook
// message, or addressing him by name (word-boundary "noam").
function detectNoamTrigger({
  content = '',
  botUserId = null,
  mentionedUserIds = [],
  repliedToWebhookId = null,
  noamWebhookId = null,
} = {}) {
  const text = String(content || '');
  const mentionedBot = Boolean(botUserId) && (
    mentionedUserIds.map(String).includes(String(botUserId))
    || text.includes(`<@${botUserId}>`)
    || text.includes(`<@!${botUserId}>`)
  );
  const repliedToNoam = Boolean(
    repliedToWebhookId && noamWebhookId
    && String(repliedToWebhookId) === String(noamWebhookId),
  );
  const namedNoam = NOAM_NAME_PATTERN.test(text);
  const reason = mentionedBot ? 'bot-mention'
    : repliedToNoam ? 'reply-to-noam'
      : namedNoam ? 'name' : null;
  return {
    triggered: Boolean(reason),
    reason,
    question: stripBotMention(text, botUserId),
  };
}

// Two chat homes with different behaviour:
// - General Chat ('general'): trigger-only, never answer every message.
// - Testing channel ('testing', old Talk to Noam): answer every human
//   message, no trigger needed.
// Anything else is not a Noam chat channel.
function noamChannelMode(channelId, { channelId: generalId, testChannelId } = {}) {
  if (channelId && testChannelId && String(channelId) === String(testChannelId)) return 'testing';
  if (channelId && generalId && String(channelId) === String(generalId)) return 'general';
  return null;
}

function normalizeForDedupe(content) {
  return String(content || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// Style examples should sound like conversation, not bot commands, bare
// links, mentions, or one-word reactions.
function isUsableStyleExample(content) {
  const text = String(content || '').trim();
  if (text.length < 12) return false;
  if (/^[!/.]/.test(text)) return false; // command-like
  const withoutLinks = text.replace(/https?:\/\/\S+/gi, '').trim();
  if (withoutLinks.length < 12) return false; // link-only / link + tag
  const withoutMentions = withoutLinks.replace(/<@[!&]?\d+>|<#\d+>|<a?:\w+:\d+>/g, '').trim();
  if (withoutMentions.length < 8) return false;
  if (!/\p{L}/u.test(withoutMentions)) return false;
  return true;
}

function questionTerms(question) {
  return [...new Set(String(question || '').toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((term) => term.length >= 3 && term !== 'noam'))]
    .slice(0, 12);
}

function lengthBucket(length) {
  if (length < 60) return 'short';
  if (length < 180) return 'medium';
  return 'long';
}

// Pick a diverse, relevant sample instead of only the most recent messages:
// keyword relevance to the question, recency, the pool a candidate came
// from (recent / relevant / varied), and a spread of message lengths.
// Deterministic: same candidates + question always select the same sample.
function selectStyleExamples(candidates, { question = '', limit = 20, maxChars = 6000 } = {}) {
  const terms = questionTerms(question);
  const seen = new Set();
  const usable = [];
  for (const candidate of candidates || []) {
    const content = String(candidate?.content || '').trim();
    if (!isUsableStyleExample(content)) continue;
    const key = candidate.message_id ? `id:${candidate.message_id}` : `text:${normalizeForDedupe(content)}`;
    const textKey = `text:${normalizeForDedupe(content)}`;
    if (seen.has(key) || seen.has(textKey)) continue;
    seen.add(key);
    seen.add(textKey);
    const lower = content.toLowerCase();
    const relevance = terms.reduce((score, term) => score + (lower.includes(term) ? 1 : 0), 0);
    const created = candidate.created_at ? new Date(candidate.created_at).getTime() : 0;
    usable.push({ ...candidate, content, relevance, created, bucket: lengthBucket(content.length) });
  }
  if (!usable.length) return [];

  const newest = Math.max(...usable.map((item) => item.created || 0));
  const oldest = Math.min(...usable.map((item) => item.created || 0));
  const span = Math.max(1, newest - oldest);
  for (const item of usable) {
    const recency = item.created ? (item.created - oldest) / span : 0; // 0..1
    const poolBonus = item.source_pool === 'relevant' ? 1.5
      : item.source_pool === 'recent' ? 1 : 0.5;
    item.score = item.relevance * 3 + recency * 2 + poolBonus;
  }

  const selected = [];
  const bucketCounts = { short: 0, medium: 0, long: 0 };
  const bucketSoftCap = Math.max(2, Math.ceil(limit / 3));
  let totalChars = 0;
  const remaining = [...usable];
  while (selected.length < limit && remaining.length) {
    let bestIndex = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const item = remaining[i];
      const bucketPenalty = bucketCounts[item.bucket] >= bucketSoftCap ? 2.5 : 0;
      const adjusted = item.score - bucketPenalty;
      if (adjusted > bestScore) { bestScore = adjusted; bestIndex = i; }
    }
    const [picked] = remaining.splice(bestIndex, 1);
    const clippedLength = Math.min(picked.content.length, 400);
    if (selected.length && totalChars + clippedLength > maxChars) continue;
    selected.push(picked);
    bucketCounts[picked.bucket] += 1;
    totalChars += clippedLength;
  }
  return selected;
}

// Merge keyword-relevant recent messages with the latest General Chat
// messages into one deduplicated, newest-last context list.
function mergeRecentContext(relevant, latest, { limit = 12, excludeMessageId = null } = {}) {
  const byKey = new Map();
  for (const item of [...(relevant || []), ...(latest || [])]) {
    if (!item?.content) continue;
    if (excludeMessageId && String(item.message_id || '') === String(excludeMessageId)) continue;
    const key = item.message_id ? `id:${item.message_id}` : `text:${normalizeForDedupe(item.content)}:${item.username || ''}`;
    if (!byKey.has(key)) byKey.set(key, item);
  }
  const merged = [...byKey.values()]
    .sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
  return merged.slice(-limit);
}

module.exports = {
  NOAM_NAME_PATTERN,
  stripBotMention,
  detectNoamTrigger,
  noamChannelMode,
  isUsableStyleExample,
  selectStyleExamples,
  mergeRecentContext,
};
