'use strict';

// Private-channel conversation relay between Alfadil and Muse.
//
// Alfadil talks to Muse by mentioning/replying to the NR:R Bot in ONLY the
// private feedback/review channel. The bot stores his prompt; Muse (an
// external agent) polls the bridge, then replies through the bridge and the
// bot posts the answer back in that channel. Muse may also initiate
// messages (digests, independent brainstorm proposals) in that channel only.
// Nothing here ever posts anywhere else, and nothing public executes without
// Alfadil's approval.

const MAX_PROMPT_CHARS = 4000;
const MAX_PENDING_PROMPTS = 20;
const DISCORD_MESSAGE_LIMIT = 1900; // safely under Discord's 2000 cap

function mentionsBot(message, botUserId) {
  if (!botUserId) return false;
  const users = message.mentions?.users;
  if (users?.has?.(botUserId)) return true;
  const content = String(message.content || '');
  return content.includes(`<@${botUserId}>`) || content.includes(`<@!${botUserId}>`);
}

function stripBotMention(content, botUserId) {
  let text = String(content || '');
  if (botUserId) {
    text = text.split(`<@!${botUserId}>`).join(' ').split(`<@${botUserId}>`).join(' ');
  }
  return text.replace(/\s+/g, ' ').trim();
}

// Returns a prompt record when `message` is Alfadil addressing the bot in
// the private channel, otherwise null. `referencedAuthorId` is the author
// of the message being replied to (resolved by the caller), or null.
function detectChatPrompt(message, { cfg, botUserId, referencedAuthorId = null } = {}) {
  if (!message || !cfg) return null;
  if (!message.guildId) return null; // never DMs
  if (cfg.guildId && message.guildId !== cfg.guildId) return null;
  if (message.channelId !== cfg.reviewChannelId) return null; // private channel only
  if (message.author?.bot || message.webhookId) return null;
  if (message.author?.id !== cfg.ownerUserId) return null; // Alfadil only

  const mentioned = mentionsBot(message, botUserId);
  const repliedToBot = Boolean(
    message.reference?.messageId && referencedAuthorId && referencedAuthorId === botUserId,
  );
  if (!mentioned && !repliedToBot) return null;

  const content = stripBotMention(message.content, botUserId).slice(0, MAX_PROMPT_CHARS)
    || '(ping only, no text)';
  return {
    discordMessageId: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    authorId: message.author.id,
    content,
    referencedMessageId: message.reference?.messageId || null,
    createdAt: message.createdAt || new Date(),
  };
}

function chunkText(text, limit = DISCORD_MESSAGE_LIMIT) {
  const value = String(text || '');
  if (value.length <= limit) return value ? [value] : [];
  const chunks = [];
  let rest = value;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

// Orchestrates bridge chat operations against an injected store and poster
// so smoke tests can fake both. Poster interface (implemented in index.js,
// restricted to the private channel):
//   postReply(prompt, body) -> [discordMessageIds]
//   postMessage(body, { pingOwner }) -> [discordMessageIds]
function createChatService({ store, postReply, postMessage, reviewChannelId = null } = {}) {
  if (!store) throw new Error('createChatService requires a store');

  async function listPending({ status = 'pending', limit = 20 } = {}) {
    const prompts = await store.listChatPrompts({ status, limit });
    const context = await store.listChatContext(10);
    return { prompts, context };
  }

  async function replyToPrompt(id, body) {
    const existing = await store.getChatPrompt(id);
    if (!existing) throw Object.assign(new Error('Chat prompt not found'), { status: 404 });
    if (existing.status === 'answered') {
      throw Object.assign(new Error('Chat prompt already answered'), { status: 409 });
    }
    // Atomic claim so a duplicate/concurrent reply cannot double-post.
    const claimed = await store.claimChatPrompt(id);
    if (!claimed) {
      throw Object.assign(new Error('Chat prompt already answered or in progress'), { status: 409 });
    }
    let discordMessageIds;
    try {
      if (!postReply) throw new Error('Chat reply posting is not available');
      discordMessageIds = await postReply(claimed, body);
    } catch (error) {
      await store.failChatPrompt(id, error.message).catch(() => {});
      throw Object.assign(new Error(`Failed to post reply: ${error.message}`), { status: 502 });
    }
    const reply = await store.completeChatPrompt(id, { body, discordMessageIds });
    return { prompt: { ...claimed, status: 'answered' }, reply, discordMessageIds };
  }

  async function sendMessage(body, { pingOwner = false } = {}) {
    const outbound = await store.createOutboundChatMessage({ body, pingOwner, channelId: reviewChannelId });
    let discordMessageIds;
    try {
      if (!postMessage) throw new Error('Chat message posting is not available');
      discordMessageIds = await postMessage(body, { pingOwner });
    } catch (error) {
      await store.failOutboundChatMessage(outbound.id, error.message).catch(() => {});
      throw Object.assign(new Error(`Failed to post message: ${error.message}`), { status: 502 });
    }
    const sent = await store.completeOutboundChatMessage(outbound.id, { discordMessageIds });
    return { message: sent, discordMessageIds };
  }

  return { listPending, replyToPrompt, sendMessage };
}

module.exports = {
  MAX_PROMPT_CHARS,
  MAX_PENDING_PROMPTS,
  DISCORD_MESSAGE_LIMIT,
  mentionsBot,
  stripBotMention,
  detectChatPrompt,
  chunkText,
  createChatService,
};
