'use strict';

// Muse feedback module: independent feedback collector + private bridge API
// + human approve/reject flow for proposals. See README.md in this folder.
//
// Safety posture: everything is off by default (see config.js). Nothing in
// this module posts to Discord or takes action on a proposal without a
// human pressing Approve, and even then it only records the decision —
// acting on approved proposals is deliberately out of scope for PR 1.

const { config, collectionReady } = require('./config');
const collector = require('./collector');
const { startBridge } = require('./bridge');
const channelSelection = require('./channel-selection');
const { createChannelPicker, command: channelPickerCommand } = require('./channel-picker');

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

async function postProposalForReview(proposal) {
  if (!client || !config.reviewChannelId) return false;
  const channel = client.channels.cache.get(config.reviewChannelId)
    || await client.channels.fetch(config.reviewChannelId).catch(() => null);
  if (!channel?.send) return false;

  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
  const embed = new EmbedBuilder()
    .setTitle(truncate(`Muse proposal: ${proposal.title}`, 256))
    .setDescription(truncate(proposal.body, 3500))
    .addFields(
      { name: 'Kind', value: truncate(proposal.kind || 'idea', 100), inline: true },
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
  const sent = await channel.send({
    embeds: [embed],
    components: [row],
    allowedMentions: { parse: [] },
  });
  await store().setProposalReviewMessage(proposal.id, channel.id, sent.id);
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
  bridgeServer = startBridge({ onProposal: postProposalForReview });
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
          `Opt-outs: ${stats.optouts} · Pending proposals: ${stats.pending_proposals}`,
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
};
