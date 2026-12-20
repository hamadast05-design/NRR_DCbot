'use strict';

// Muse feedback module: independent feedback collector + private bridge API
// + human approve/reject flow for proposals. See README.md in this folder.
//
// Safety posture: everything is off by default (see config.js). The only
// Discord posting this module does is inside Alfadil's private
// feedback/review channel: proposals for approve/reject (pinging him),
// replies to his chat prompts, and Muse-initiated digests/brainstorm
// notes. Approving a proposal only records the decision; nothing public
// posts or executes without Alfadil's approval.

const { config, collectionReady } = require('./config');
const collector = require('./collector');
const { startBridge } = require('./bridge');
const channelSelection = require('./channel-selection');
const { createChannelPicker, command: channelPickerCommand } = require('./channel-picker');
const chat = require('./chat');

let client = null;
let bridgeServer = null;
let pruneTimer = null;

function store() {
  return require('./database');
}

const channelPicker = createChannelPicker({
  cfg: config,
  getStore: store,
  isCollectionOn: () => collectionReady(),
});

function isManager(message) {
  try {
    const { PermissionFlagsBits } = require('discord.js');
    return Boolean(message.member?.permissions?.has(PermissionFlagsBits.ManageGuild));
  } catch {
    return false;
  }
}

function truncate(text, max) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function buildProposalMessage(proposal) {

  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
  const kindLabel = proposal.kind === 'brainstorm'
    ? "Brainstorm (Muse's own idea)"
    : (proposal.kind || 'idea');
  const embed = new EmbedBuilder()
    .setTitle(truncate(`Muse proposal: ${proposal.title}`, 256))
    .setDescription(truncate(proposal.body, 3500))
    .addFields(
      { name: 'Kind', value: truncate(kindLabel, 100), inline: true },
      { name: 'Status', value: 'Pending review', inline: true },
    )
    .setFooter({ text: `Proposal #${proposal.id} — approving only records the decision; nothing runs automatically.` });
  if (proposal.rationale) {
    embed.addFields({ name: 'Why', value: truncate(proposal.rationale, 1000) });
  }
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`muse_feedback:approve:${proposal.id}`)
      .setLabel('Approve')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`muse_feedback:reject:${proposal.id}`)
      .setLabel('Reject')
      .setStyle(ButtonStyle.Danger),
  );
  return {
    content: `<@${config.ownerUserId}>`,
    embeds: [embed],
    components: [row],
    allowedMentions: { users: [config.ownerUserId] },
  };
}

async function postProposalForReview(proposal) {
  if (!client || !config.reviewChannelId) return false;
  const channel = await getReviewChannel();
  if (!channel) return false;
  const sent = await channel.send(buildProposalMessage(proposal));
  await store().setProposalReviewMessage(proposal.id, channel.id, sent.id);
  return true;
}


async function getReviewChannel() {
  if (!client || !config.reviewChannelId) return null;
  const channel = client.channels.cache.get(config.reviewChannelId)
    || await client.channels.fetch(config.reviewChannelId).catch(() => null);
  return channel?.send ? channel : null;
}

// Post Muse's answer as a reply to Alfadil's original prompt when possible.
// Private channel only; mentions restricted to Alfadil.
async function postChatReply(prompt, body) {
  const channel = await getReviewChannel();
  if (!channel) throw new Error('Private feedback channel is not reachable');
  if (channel.id !== config.reviewChannelId) throw new Error('Refusing to post outside the private channel');
  const chunks = chat.chunkText(body);
  const sentIds = [];
  const original = prompt.discord_message_id
    ? await channel.messages.fetch(prompt.discord_message_id).catch(() => null)
    : null;
  for (let i = 0; i < chunks.length; i += 1) {
    const payload = {
      content: chunks[i],
      allowedMentions: i === 0 ? { users: [config.ownerUserId] } : { parse: [] },
    };
    const sent = (i === 0 && original)
      ? await original.reply(payload)
      : await channel.send(payload);
    sentIds.push(sent.id);
  }
  return sentIds;
}

// Muse-initiated message (digest / brainstorm note). Private channel only.
async function postChatMessage(body, { pingOwner = false } = {}) {
  const channel = await getReviewChannel();
  if (!channel) throw new Error('Private feedback channel is not reachable');
  if (channel.id !== config.reviewChannelId) throw new Error('Refusing to post outside the private channel');
  const text = pingOwner ? `<@${config.ownerUserId}> ${body}` : body;
  const chunks = chat.chunkText(text);
  const sentIds = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const sent = await channel.send({
      content: chunks[i],
      allowedMentions: pingOwner && i === 0 ? { users: [config.ownerUserId] } : { parse: [] },
    });
    sentIds.push(sent.id);
  }
  return sentIds;
}

// Capture Alfadil addressing the bot in the private channel. Returns true
// when the message was in the private channel (handled or deliberately
// ignored) so it is never collected as community feedback.
async function handleChatPrompt(message) {
  if (message.channelId !== config.reviewChannelId) return false;
  let referencedAuthorId = null;
  if (message.reference?.messageId) {
    const referenced = await message.channel.messages
      .fetch(message.reference.messageId).catch(() => null);
    referencedAuthorId = referenced?.author?.id || null;
  }
  const prompt = chat.detectChatPrompt(message, {
    cfg: config,
    botUserId: client?.user?.id,
    referencedAuthorId,
  });
  if (!prompt) return true; // private channel chatter is never collected
  const pending = await store().countPendingChatPrompts();
  if (pending >= chat.MAX_PENDING_PROMPTS) {
    await message.react('⏳').catch(() => {});
    return true;
  }
  const { inserted } = await store().createChatPrompt(prompt);
  if (inserted) await message.react('👀').catch(() => {});
  return true;
}

async function initialize(discordClient) {
  client = discordClient;
  if (!config.enabled) {
    console.log('[MuseFeedback] Disabled (MUSE_FEEDBACK_ENABLED is not true).');
    return;
  }
  try {
    await store().migrate();
    // A selection saved via /muse-feedback-channels overrides the
    // MUSE_FEEDBACK_CHANNEL_IDS env fallback (including a saved empty list).
    const loaded = await channelSelection.loadChannelSelection({ store: store(), cfg: config });
    console.log(`[MuseFeedback] Channel selection from ${loaded.source}: ${loaded.channelIds.length} channel(s).`);
    const pruned = await store().pruneExpired(config.retentionDays);
    if (pruned) console.log(`[MuseFeedback] Pruned ${pruned} expired message(s).`);
    pruneTimer = setInterval(() => {
      store().pruneExpired(config.retentionDays).catch((error) => {
        console.error('[MuseFeedback] Retention prune failed:', error);
      });
    }, 24 * 60 * 60 * 1000);
    pruneTimer.unref?.();
  } catch (error) {
    console.error('[MuseFeedback] Database setup failed; module stays inactive:', error);
    return;
  }
  bridgeServer = startBridge({ onProposal: postProposalForReview, postChatReply, postChatMessage });
  console.log(
    `[MuseFeedback] Ready. Collection ${collectionReady() ? 'ON' : 'OFF'} `
    + `(${config.channelIds.length} allowlisted channel(s), notice acknowledged: ${config.noticeAcknowledged}).`,
  );
}

async function handleCommands(message) {
  const raw = String(message.content || '').trim();
  const lower = raw.toLowerCase();

  if (lower === '!muse-feedback-optout') {
    const deleted = await store().optOut(message.author.id);
    await message.reply({
      content: `✅ You are opted out of Muse feedback collection. ${deleted} stored message(s) from you were deleted. Use \`!muse-feedback-optin\` to undo.`,
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }
  if (lower === '!muse-feedback-optin') {
    await store().optIn(message.author.id);
    await message.reply({
      content: '✅ You are opted back in to Muse feedback collection in the allowlisted feedback channels.',
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }

  const backfillMatch = lower.match(/^!muse-feedback-backfill(?:\s+(\d{1,3}))?$/);
  if (lower === '!muse-feedback-status' || backfillMatch) {
    if (!isManager(message)) {
      await message.reply('❌ You need Manage Server permission for that.').catch(() => {});
      return true;
    }
    if (lower === '!muse-feedback-status') {
      const stats = await store().stats();
      await message.reply({
        content: [
          '**Muse feedback status**',
          `Module enabled: ${config.enabled} · Collection ready: ${collectionReady()}`,
          `Allowlisted channels: ${config.channelIds.length} · Notice acknowledged: ${config.noticeAcknowledged}`,
          `Stored messages: ${stats.messages} from ${stats.authors} author(s) in ${stats.channels} channel(s)`,
          `Opt-outs: ${stats.optouts} · Pending proposals: ${stats.pending_proposals} · Pending chat prompts: ${stats.pending_chat_prompts ?? 0}`,
          `Retention: ${config.retentionDays} days · Bridge: ${bridgeServer ? 'listening' : 'off'}`,
        ].join('\n'),
        allowedMentions: { parse: [] },
      }).catch(() => {});
      return true;
    }
    const days = backfillMatch[1] ? Number.parseInt(backfillMatch[1], 10) : 7;
    await message.reply(`⏳ Backfilling up to ${Math.min(days, config.backfillMaxDays)} day(s) from allowlisted channels…`).catch(() => {});
    const result = await collector.backfill(message.guild, { days });
    await message.channel.send({
      content: result.reason
        ? `⚠️ Backfill skipped: ${result.reason}. Check the module/collection switches, notice acknowledgement, and channel allowlist.`
        : `✅ Backfill done: stored ${result.stored} message(s), scanned ${result.scanned}, over ${result.days} day(s).`,
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }
  return false;
}

async function handleMessage(message) {
  if (!config.enabled || !message?.guildId || message.author?.bot || message.webhookId) return;
  if (config.guildId && message.guildId !== config.guildId) return;
  if (await handleChatPrompt(message)) return;
  if (await handleCommands(message)) return;
  await collector.collectMessage(message);
}

async function handleMessageUpdate(oldMessage, newMessage) {
  if (!config.enabled) return;
  await collector.handleMessageUpdate(oldMessage, newMessage);
}

async function handleMessageDelete(message) {
  if (!config.enabled) return;
  await collector.handleMessageDelete(message);
}

async function handleInteraction(interaction) {
  // Channel picker slash command + its Components V2 menu.
  const isPickerCommand = interaction.isChatInputCommand?.()
    && interaction.commandName === channelPickerCommand.name;
  const isPickerComponent = String(interaction.customId || '').startsWith('muse_feedback:picker:');
  if (isPickerCommand || isPickerComponent) {
    if (!config.enabled) {
      await interaction.reply({
        content: 'ℹ️ Muse feedback is disabled (MUSE_FEEDBACK_ENABLED is not true).',
        ephemeral: true,
      }).catch(() => {});
      return true;
    }
    return channelPicker.handleInteraction(interaction);
  }

  if (!config.enabled || !interaction.isButton?.()) return false;
  const match = String(interaction.customId || '').match(/^muse_feedback:(approve|reject):(\d+)$/);
  if (!match) return false;

  const { PermissionFlagsBits } = require('discord.js');
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ content: '❌ You need Manage Server permission to decide proposals.', ephemeral: true }).catch(() => {});
    return true;
  }
  const status = match[1] === 'approve' ? 'approved' : 'rejected';
  const proposal = await store().decideProposal(match[2], status, interaction.user.id);
  if (!proposal) {
    await interaction.reply({ content: 'ℹ️ That proposal was already decided.', ephemeral: true }).catch(() => {});
    return true;
  }
  const label = status === 'approved' ? '✅ Approved' : '❌ Rejected';
  await interaction.update({
    content: `${label} by <@${interaction.user.id}> — proposal #${proposal.id}: **${truncate(proposal.title, 150)}**\nDecision recorded only; nothing runs automatically.`,
    embeds: [],
    components: [],
    allowedMentions: { parse: [] },
  }).catch(() => {});
  return true;
}

module.exports = {
  commands: [channelPickerCommand],
  initialize,
  handleMessage,
  handleMessageUpdate,
  handleMessageDelete,
  handleInteraction,
  postProposalForReview,
  postChatReply,
  postChatMessage,
  handleChatPrompt,
  buildProposalMessage,
};
