'use strict';

// Game-advice module (PR #3 foundation): collects player gameplay messages
// from allowlisted channels, stores candidate tips derived from them, and
// serves only human-approved tips via !game-tip. See README.md.
//
// Safety posture: everything is off by default (see config.js). No tip is
// ever posted automatically; approval only makes a tip servable when a
// player explicitly asks with !game-tip. Auto-posting is out of scope.

const { config, collectionReady } = require('./config');
const collector = require('./collector');
const { startBridge } = require('./bridge');
const { validateTipCandidate, normalizeCategory } = require('./tips');

let client = null;
let bridgeServer = null;
let pruneTimer = null;
const serveCooldowns = new Map(); // `${channelId}:${userId}` -> last served ms

function store() {
  return require('./database');
}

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

async function postTipForReview(tip) {
  if (!client || !config.reviewChannelId) return false;
  const channel = client.channels.cache.get(config.reviewChannelId)
    || await client.channels.fetch(config.reviewChannelId).catch(() => null);
  if (!channel?.send) return false;

  const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
  const sourceCount = Array.isArray(tip.source_message_ids) ? tip.source_message_ids.length : 0;
  const embed = new EmbedBuilder()
    .setTitle(truncate(`Game tip candidate: ${tip.title}`, 256))
    .setDescription(truncate(tip.body, 3500))
    .addFields(
      { name: 'Category', value: truncate(tip.category || 'general', 100), inline: true },
      { name: 'Confidence', value: String(tip.confidence ?? 'n/a'), inline: true },
      { name: 'Sources', value: `${sourceCount} message(s)`, inline: true },
      { name: 'Created by', value: truncate(tip.created_by || 'muse', 100), inline: true },
      { name: 'Status', value: 'Pending review', inline: true },
    )
    .setFooter({ text: `Tip #${tip.id} — approving only makes it servable via !game-tip; nothing posts automatically.` });
  if (tip.rationale) {
    embed.addFields({ name: 'Why', value: truncate(tip.rationale, 1000) });
  }
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`game_advice:approve:${tip.id}`)
      .setLabel('Approve')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`game_advice:reject:${tip.id}`)
      .setLabel('Reject')
      .setStyle(ButtonStyle.Danger),
  );
  const sent = await channel.send({
    embeds: [embed],
    components: [row],
    allowedMentions: { parse: [] },
  });
  await store().setTipReviewMessage(tip.id, channel.id, sent.id);
  return true;
}

async function initialize(discordClient) {
  client = discordClient;
  if (!config.enabled) {
    console.log('[GameAdvice] Disabled (GAME_ADVICE_ENABLED is not true).');
    return;
  }
  try {
    await store().migrate();
    const pruned = await store().pruneExpired(config.retentionDays);
    if (pruned) console.log(`[GameAdvice] Pruned ${pruned} expired message(s).`);
    pruneTimer = setInterval(() => {
      store().pruneExpired(config.retentionDays).catch((error) => {
        console.error('[GameAdvice] Retention prune failed:', error);
      });
    }, 24 * 60 * 60 * 1000);
    pruneTimer.unref?.();
  } catch (error) {
    console.error('[GameAdvice] Database setup failed; module stays inactive:', error);
    return;
  }
  bridgeServer = startBridge({ onTip: postTipForReview });
  console.log(
    `[GameAdvice] Ready. Collection ${collectionReady() ? 'ON' : 'OFF'} `
    + `(${config.channelIds.length} allowlisted channel(s), notice acknowledged: ${config.noticeAcknowledged}, `
    + 'shared collector core: yes).',
  );
}

async function serveTip(message, rawCategory) {
  let category = null;
  if (rawCategory) {
    category = normalizeCategory(rawCategory);
    if (!category) {
      await message.reply({
        content: `Unknown category. Try one of: ${config.categories.join(', ')} — or just \`!game-tip\`.`,
        allowedMentions: { parse: [] },
      }).catch(() => {});
      return true;
    }
  }
  const cooldownKey = `${message.channelId}:${message.author.id}`;
  const now = Date.now();
  const last = serveCooldowns.get(cooldownKey) || 0;
  if (config.serveCooldownSeconds > 0 && now - last < config.serveCooldownSeconds * 1000) {
    await message.reply({
      content: '⏳ One tip at a time — try again in a few seconds.',
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }
  const tip = await store().randomServableTip({ category });
  if (!tip) {
    await message.reply({
      content: category
        ? `No approved ${category} tips yet. Staff review candidate tips before they can be served.`
        : 'No approved game tips yet. Staff review candidate tips before they can be served.',
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }
  serveCooldowns.set(cooldownKey, now);
  await message.reply({
    content: `💡 **${truncate(tip.title, 150)}** _(${tip.category})_\n${truncate(tip.body, 1500)}`,
    allowedMentions: { parse: [] },
  }).catch(() => {});
  return true;
}

async function handleCommands(message) {
  const raw = String(message.content || '').trim();
  const lower = raw.toLowerCase();

  if (lower === '!game-advice-optout') {
    const deleted = await store().optOut(message.author.id);
    await message.reply({
      content: `✅ You are opted out of game-advice message collection. ${deleted} stored message(s) from you were deleted. Use \`!game-advice-optin\` to undo.`,
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }
  if (lower === '!game-advice-optin') {
    await store().optIn(message.author.id);
    await message.reply({
      content: '✅ You are opted back in to game-advice collection in the allowlisted gameplay channels.',
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }

  const tipMatch = lower.match(/^!(?:game-tip|tip)(?:\s+([a-z0-9-]+))?$/);
  if (tipMatch) return serveTip(message, tipMatch[1] || null);

  // Staff manual candidate: !game-tip-add category | title | body
  // Still lands as pending for review (a second pair of eyes), unless the
  // same title already exists.
  const addMatch = raw.match(/^!game-tip-add\s+(.+)$/i);
  const backfillMatch = lower.match(/^!game-advice-backfill(?:\s+(\d{1,3}))?$/);
  if (lower === '!game-advice-status' || backfillMatch || addMatch) {
    if (!isManager(message)) {
      await message.reply('❌ You need Manage Server permission for that.').catch(() => {});
      return true;
    }
    if (addMatch) {
      const parts = addMatch[1].split('|').map((part) => part.trim());
      if (parts.length < 3) {
        await message.reply('Usage: `!game-tip-add category | title | body`').catch(() => {});
        return true;
      }
      const validation = validateTipCandidate({
        category: parts[0],
        title: parts[1],
        body: parts.slice(2).join(' | '),
        createdBy: `staff:${message.author.id}`,
      });
      if (!validation.ok) {
        await message.reply(`⚠️ ${validation.error}`).catch(() => {});
        return true;
      }
      const tip = await store().createTip(validation.tip);
      if (!tip.duplicate) await postTipForReview(tip).catch(() => false);
      await message.reply({
        content: tip.duplicate
          ? `ℹ️ A tip with that title already exists (#${tip.id}, ${tip.status}).`
          : `✅ Candidate tip #${tip.id} created as pending${config.reviewChannelId ? ' and posted for review' : ''}.`,
        allowedMentions: { parse: [] },
      }).catch(() => {});
      return true;
    }
    if (lower === '!game-advice-status') {
      const stats = await store().stats();
      await message.reply({
        content: [
          '**Game advice status**',
          `Module enabled: ${config.enabled} · Collection ready: ${collectionReady()}`,
          `Allowlisted channels: ${config.channelIds.length} · Notice acknowledged: ${config.noticeAcknowledged}`,
          `Stored messages: ${stats.messages} from ${stats.authors} author(s) in ${stats.channels} channel(s)`,
          `Opt-outs: ${stats.optouts} · Pending tips: ${stats.pending_tips} · Servable tips: ${stats.servable_tips}`,
          `Retention: ${config.retentionDays} days · Standalone bridge: ${bridgeServer ? 'listening' : 'off'}`,
        ].join('\n'),
        allowedMentions: { parse: [] },
      }).catch(() => {});
      return true;
    }
    const days = backfillMatch[1] ? Number.parseInt(backfillMatch[1], 10) : 7;
    await message.reply(`⏳ Backfilling up to ${Math.min(days, config.backfillMaxDays)} day(s) from allowlisted gameplay channels…`).catch(() => {});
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
  if (!config.enabled || !interaction.isButton?.()) return false;
  const match = String(interaction.customId || '').match(/^game_advice:(approve|reject):(\d+)$/);
  if (!match) return false;

  const { PermissionFlagsBits } = require('discord.js');
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.reply({ content: '❌ You need Manage Server permission to decide tips.', ephemeral: true }).catch(() => {});
    return true;
  }
  const status = match[1] === 'approve' ? 'approved' : 'rejected';
  const tip = await store().decideTip(match[2], status, interaction.user.id);
  if (!tip) {
    await interaction.reply({ content: 'ℹ️ That tip was already decided.', ephemeral: true }).catch(() => {});
    return true;
  }
  const label = status === 'approved' ? '✅ Approved' : '❌ Rejected';
  await interaction.update({
    content: `${label} by <@${interaction.user.id}> — tip #${tip.id}: **${truncate(tip.title, 150)}**\n`
      + (status === 'approved'
        ? 'It can now be served when a player asks with `!game-tip`. Nothing posts automatically.'
        : 'It will not be served.'),
    embeds: [],
    components: [],
    allowedMentions: { parse: [] },
  }).catch(() => {});
  return true;
}

module.exports = {
  initialize,
  handleMessage,
  handleMessageUpdate,
  handleMessageDelete,
  handleInteraction,
  postTipForReview,
};
