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

// Style examples should sound like casual conversation, not bot commands,
// bare links, mentions, one-word reactions, or announcements. Long formal
// posts (official updates) taught the AI an authoritative register, so
// announcement-like messages are excluded from the style pool entirely.
function isAnnouncementLike(content) {
  const text = String(content || '').trim();
  if (text.length > 600) return true;
  if (/@everyone|@here/.test(text)) return true;
  if (/^#{1,3}\s/m.test(text)) return true; // markdown heading
  const linkCount = (text.match(/https?:\/\/\S+/gi) || []).length;
  if (linkCount >= 2) return true;
  const boldCount = (text.match(/\*\*[^*]+\*\*/g) || []).length;
  const bulletLines = (text.match(/^\s*[-*•]\s+/gm) || []).length;
  const quoteLines = (text.match(/^>\s/gm) || []).length;
  if (boldCount >= 3 || bulletLines >= 3 || quoteLines >= 3) return true;
  if (boldCount + bulletLines + quoteLines + linkCount >= 4) return true;
  return false;
}

function isUsableStyleExample(content) {
  const text = String(content || '').trim();
  if (text.length < 12) return false;
  if (isAnnouncementLike(text)) return false;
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
  // Casual chat is mostly short/medium. Long examples are capped at ~15-20%
  // (they skew formal/announcement-like); the old 1/3 long share is what
  // pushed the AI towards an authoritative register.
  const bucketSoftCaps = {
    short: Math.max(2, Math.ceil(limit * 0.55)),
    medium: Math.max(2, Math.ceil(limit * 0.5)),
    long: Math.max(1, Math.floor(limit * 0.2)),
  };
  let totalChars = 0;
  const remaining = [...usable];
  while (selected.length < limit && remaining.length) {
    let bestIndex = -1;
    let bestScore = -Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const item = remaining[i];
      const overCap = bucketCounts[item.bucket] >= bucketSoftCaps[item.bucket];
      const bucketPenalty = overCap ? (item.bucket === 'long' ? 8 : 2.5) : 0;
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

// Manual (hand-picked) examples are prioritised: up to 10 are injected
// first and labelled as the strongest voice reference, and the auto sample
// shrinks so the prompt stays balanced. Manual examples never completely
// replace the auto sample.
const MANUAL_EXAMPLE_LIMIT = 30;
const MANUAL_EXAMPLE_INJECT_LIMIT = 10;

function styleExampleBudget(manualCount) {
  const manual = Math.max(0, Math.min(MANUAL_EXAMPLE_INJECT_LIMIT, Number(manualCount) || 0));
  return { manual, auto: manual > 0 ? 14 : 20 };
}

function validateManualExample(content) {
  const text = String(content || '').trim();
  if (text.length < 2) return { ok: false, error: 'Example is too short (minimum 2 characters).' };
  if (text.length > 500) return { ok: false, error: 'Example is too long (maximum 500 characters).' };
  return { ok: true, content: text };
}

// Ephemeral /noam-examples view: manual examples first (with IDs for
// removal), then the auto sample that would be injected. Truncated to fit
// one Discord message, with an omitted-count note.
function formatExamplesView(manualExamples, autoExamples, { sampleQuestion = '', maxLength = 1950 } = {}) {
  const manual = manualExamples || [];
  const auto = autoExamples || [];
  const budget = styleExampleBudget(manual.length);
  const clip = (text, n) => {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    return value.length > n ? value.slice(0, n - 1) + '…' : value;
  };
  const lines = [
    '**Noam style examples**' + (sampleQuestion ? ' (auto sample for: "' + clip(sampleQuestion, 80) + '")' : ''),
    '',
    '**Manual (hand-picked, prioritised — newest ' + budget.manual + ' injected first):**',
  ];
  if (!manual.length) lines.push('None yet. Add real Noam lines with `/noam-examples add`.');
  manual.forEach((item, index) => {
    const injected = index < budget.manual ? ' ★' : '';
    lines.push('`#' + item.id + '`' + injected + ' ' + clip(item.content, 160));
  });
  lines.push('', '**Auto (collected Noam messages, ' + auto.length + ' injected):**');
  if (!auto.length) lines.push('None collected yet — run `!noam-collect`.');
  auto.forEach((item) => lines.push('- ' + clip(item.content, 160)));
  let omitted = 0;
  while (lines.join('\n').length > maxLength && lines.length > 4) {
    lines.pop();
    omitted += 1;
  }
  if (omitted) lines.push('…and ' + omitted + ' more (truncated for display).');
  return lines.join('\n').slice(0, maxLength);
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
  MANUAL_EXAMPLE_LIMIT,
  MANUAL_EXAMPLE_INJECT_LIMIT,
  stripBotMention,
  detectNoamTrigger,
  noamChannelMode,
  isAnnouncementLike,
  isUsableStyleExample,
  selectStyleExamples,
  styleExampleBudget,
  validateManualExample,
  formatExamplesView,
  mergeRecentContext,
};
