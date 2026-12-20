'use strict';

// /muse-feedback-channels — Components V2 channel picker.
//
// A Manage Server admin runs the slash command and gets an ephemeral
// Components V2 container with string-select menus listing every
// community-readable text/announcement/forum channel — @everyone-readable
// ("public") or Verified-role-readable ("verified-only"), since most NR:R
// community channels grant View to Verified instead of @everyone
// (25 options per menu, 3 menus per page,
// Prev/Next to paginate). Current allowlist is pre-selected. Save persists
// the selection to Postgres (muse_feedback_config) and applies it to the
// live config immediately; Clear empties the pending selection (Save then
// stores the empty list, so collection collects nothing).
//
// Channels readable only by staff/other roles, logs-looking channels and
// the review channel are never offered, and the selection is re-validated
// server-side on Save against fresh guild channel data. If the Verified
// role cannot be resolved unambiguously the picker warns and falls back
// to @everyone-readable channels only. Sessions expire after 15 minutes and only the
// invoking admin can use a menu.

const crypto = require('crypto');
const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  InteractionContextType,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');
const selection = require('./channel-selection');

const SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_SESSIONS = 50;
const CUSTOM_ID_PREFIX = 'muse_feedback:picker:';

const command = new SlashCommandBuilder()
  .setName('muse-feedback-channels')
  .setDescription('Choose which community channels Muse feedback may analyse. Manage Server only.')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .setContexts(InteractionContextType.Guild);

function truncate(text, max) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

// Resolve community access for a guild: the Verified role (or a warning
// when it cannot be resolved unambiguously) plus plain channel
// descriptors (see channel-selection.js), sorted the way members see
// them (position, then name).
function describeGuildChannels(guild, cfg = {}) {
  const everyone = guild.roles.everyone;
  const roleDescriptors = [...(guild.roles.cache?.values() || [])]
    .map((role) => ({ id: role.id, name: role.name }));
  const { role: verifiedDescriptor, warning } = selection.resolveVerifiedRole(roleDescriptors, cfg);
  const verifiedRole = verifiedDescriptor
    ? guild.roles.cache.get(verifiedDescriptor.id) || null
    : null;
  const canView = (channel, role) => Boolean(
    role && channel.permissionsFor?.(role)?.has(PermissionFlagsBits.ViewChannel),
  );
  const channels = [...guild.channels.cache.values()]
    .map((channel) => {
      const publicReadable = canView(channel, everyone);
      const verifiedReadable = canView(channel, verifiedRole);
      return {
        id: channel.id,
        name: channel.name || '',
        type: channel.type,
        guildId: guild.id,
        parentName: channel.parent?.name || null,
        position: channel.rawPosition ?? channel.position ?? 0,
        publicReadable,
        verifiedReadable,
        communityReadable: publicReadable || verifiedReadable,
        visibility: publicReadable ? 'public' : (verifiedReadable ? 'verified' : null),
      };
    })
    .sort((a, b) => (a.position - b.position) || a.name.localeCompare(b.name));
  return { channels, verifiedRole, warning };
}

function eligibleChannels(guild, cfg) {
  const { channels, warning } = describeGuildChannels(guild, cfg);
  const eligible = channels.filter((channel) => selection.isSelectableChannel(channel, {
    reviewChannelId: cfg.reviewChannelId,
    guildId: guild.id,
  }));
  return { eligible, warning };
}

function buildPickerContainer(session, cfg, { notice = null } = {}) {
  const chunks = selection.chunkChannels(session.eligible);
  const pages = selection.pageCount(session.eligible.length);
  const page = Math.min(session.page, pages - 1);
  const pageChunks = chunks.slice(
    page * selection.MENUS_PER_PAGE,
    (page + 1) * selection.MENUS_PER_PAGE,
  );

  const container = new ContainerBuilder().setAccentColor(0x00eaff);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    '## 📋 Muse feedback channels\n'
    + 'Select the community channels Muse may analyse for community feedback. '
    + 'Public (@everyone) and Verified-only channels are offered; staff-only/private '
    + 'channels, logs channels and the review channel are never offered.',
  ));
  container.addSeparatorComponents(
    new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
  );
  const publicCount = session.eligible.filter((c) => c.visibility === 'public').length;
  const verifiedCount = session.eligible.length - publicCount;
  const lines = [
    `**Saved selection:** ${cfg.channelIds.length} channel(s) · **Pending:** ${session.pending.size} of ${session.eligible.length} eligible (${publicCount} public, ${verifiedCount} verified-only)`,
    `Page ${page + 1} of ${pages} · Collection is currently **${session.collectionOn ? 'ON' : 'OFF'}** (env gates still apply after saving).`,
    'Tick/untick channels, use **Select all community** or **Clear**, then press **Save**. '
    + 'Nothing changes until you save. This menu expires in 15 minutes.',
  ];
  if (session.warning) lines.push(`⚠️ ${session.warning}`);
  if (notice) lines.push(notice);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join('\n')));

  pageChunks.forEach((chunk, indexOnPage) => {
    const chunkIndex = page * selection.MENUS_PER_PAGE + indexOnPage;
    const first = chunkIndex * selection.SELECT_MENU_MAX_OPTIONS + 1;
    const menu = new StringSelectMenuBuilder()
      .setCustomId(`${CUSTOM_ID_PREFIX}${session.id}:select:${chunkIndex}`)
      .setPlaceholder(`Channels ${first}–${first + chunk.length - 1} of ${session.eligible.length}`)
      .setMinValues(0)
      .setMaxValues(chunk.length)
      .addOptions(chunk.map((channel) => ({
        label: truncate(`#${channel.name}`, 100),
        value: channel.id,
        description: truncate(
          `${channel.parentName || 'No category'} · ${channel.visibility === 'verified' ? 'Verified only' : 'Public'}`,
          100,
        ),
        default: session.pending.has(channel.id),
      })));
    container.addActionRowComponents(new ActionRowBuilder().addComponents(menu));
  });

  const buttons = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`${CUSTOM_ID_PREFIX}${session.id}:prev`)
      .setLabel('◀ Prev')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId(`${CUSTOM_ID_PREFIX}${session.id}:next`)
      .setLabel('Next ▶')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= pages - 1),
    new ButtonBuilder()
      .setCustomId(`${CUSTOM_ID_PREFIX}${session.id}:all`)
      .setLabel('Select all community')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(`${CUSTOM_ID_PREFIX}${session.id}:clear`)
      .setLabel('Clear')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`${CUSTOM_ID_PREFIX}${session.id}:save`)
      .setLabel('Save')
      .setStyle(ButtonStyle.Success),
  );
  container.addActionRowComponents(buttons);
  return container;
}

function buildSavedContainer(savedCount, collectionOn) {
  return new ContainerBuilder().setAccentColor(0x2ecc71)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      '## ✅ Muse feedback channels saved\n'
      + `**${savedCount} channel(s)** will be analysed. The selection is stored in the database `
      + 'and applies immediately — no redeploy or Railway variable needed.\n'
      + (collectionOn
        ? 'Collection is **ON**: new messages in these channels are now being collected.'
        : 'Collection is still **OFF** until `MUSE_FEEDBACK_NOTICE_ACKNOWLEDGED=true` and '
          + '`MUSE_FEEDBACK_COLLECTION_ENABLED=true` are set in Railway.'),
    ));
}

function createChannelPicker({ cfg, getStore, isCollectionOn }) {
  const sessions = new Map();

  function pruneSessions(now = Date.now()) {
    for (const [id, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(id);
    }
    while (sessions.size >= MAX_SESSIONS) {
      sessions.delete(sessions.keys().next().value);
    }
  }

  async function replyEphemeral(interaction, content) {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  }

  async function handleSlashCommand(interaction) {
    if (!interaction.inGuild?.() || !interaction.guild) {
      return replyEphemeral(interaction, '❌ Use this command inside the server.');
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return replyEphemeral(interaction, '❌ You need Manage Server permission to choose feedback channels.');
    }
    if (cfg.guildId && interaction.guildId !== cfg.guildId) {
      return replyEphemeral(interaction, '❌ Muse feedback is configured for a different server.');
    }
    await interaction.guild.channels.fetch().catch(() => null);
    await interaction.guild.roles.fetch().catch(() => null);
    const { eligible, warning } = eligibleChannels(interaction.guild, cfg);
    if (eligible.length === 0) {
      return replyEphemeral(interaction, 'ℹ️ No community-readable text/announcement/forum channels are eligible for feedback collection.'
        + (warning ? ` ⚠️ ${warning}` : ''));
    }
    pruneSessions();
    const eligibleIds = new Set(eligible.map((channel) => channel.id));
    const session = {
      id: crypto.randomBytes(8).toString('hex'),
      userId: interaction.user.id,
      guildId: interaction.guildId,
      eligible,
      warning,
      pending: new Set(cfg.channelIds.filter((id) => eligibleIds.has(id))),
      page: 0,
      collectionOn: Boolean(isCollectionOn()),
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    sessions.set(session.id, session);
    await interaction.reply({
      components: [buildPickerContainer(session, cfg)],
      flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return true;
  }

  async function handleComponent(interaction) {
    const match = String(interaction.customId || '')
      .match(/^muse_feedback:picker:([a-f0-9]+):(select:(\d+)|prev|next|all|clear|save)$/);
    if (!match) return false;

    const session = sessions.get(match[1]);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.delete(match[1]);
      return replyEphemeral(interaction, '⌛ This channel menu has expired. Run `/muse-feedback-channels` again.');
    }
    if (interaction.user.id !== session.userId) {
      return replyEphemeral(interaction, '❌ Only the admin who opened this menu can use it.');
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return replyEphemeral(interaction, '❌ You need Manage Server permission to choose feedback channels.');
    }
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    session.collectionOn = Boolean(isCollectionOn());

    const action = match[2];
    if (action.startsWith('select:')) {
      const chunk = selection.chunkChannels(session.eligible)[Number(match[3])] || [];
      const chunkIds = new Set(chunk.map((channel) => channel.id));
      const chosen = new Set(selection.sanitizeChannelIds(interaction.values || []));
      for (const id of chunkIds) session.pending.delete(id);
      for (const id of chosen) if (chunkIds.has(id)) session.pending.add(id);
    } else if (action === 'prev') {
      session.page = Math.max(0, session.page - 1);
    } else if (action === 'next') {
      session.page = Math.min(selection.pageCount(session.eligible.length) - 1, session.page + 1);
    } else if (action === 'all') {
      session.pending = new Set(session.eligible.map((channel) => channel.id));
    } else if (action === 'clear') {
      session.pending = new Set();
    } else if (action === 'save') {
      return saveSelection(interaction, session);
    }

    await interaction.update({
      components: [buildPickerContainer(session, cfg)],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }

  async function saveSelection(interaction, session) {
    // Re-validate against fresh guild data: a channel may have gone
    // private, been renamed to a logs channel, or been deleted since the
    // menu opened. Rejected channels are dropped, never stored.
    const guild = interaction.guild;
    await guild.channels.fetch().catch(() => null);
    await guild.roles.fetch().catch(() => null);
    const fresh = describeGuildChannels(guild, cfg);
    session.warning = fresh.warning;
    const { accepted, rejected } = selection.validateSelection(
      [...session.pending],
      fresh.channels,
      { reviewChannelId: cfg.reviewChannelId, guildId: guild.id },
    );
    try {
      await selection.saveChannelSelection({
        store: getStore(),
        cfg,
        ids: accepted,
        updatedBy: interaction.user.id,
      });
    } catch (error) {
      console.error('[MuseFeedback] Failed to save channel selection:', error);
      return replyEphemeral(interaction, '❌ Could not save the channel selection (database error). Nothing was changed.');
    }
    sessions.delete(session.id);
    const container = buildSavedContainer(accepted.length, Boolean(isCollectionOn()));
    if (session.warning) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
        `⚠️ ${session.warning}`,
      ));
    }
    if (rejected.length > 0) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
        '⚠️ Dropped as ineligible: '
        + rejected.map((r) => `${r.name ? `#${r.name}` : r.id} (${r.reason})`).join(', '),
      ));
    }
    await interaction.update({
      components: [container],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [] },
    }).catch(() => {});
    return true;
  }

  async function handleInteraction(interaction) {
    if (interaction.isChatInputCommand?.() && interaction.commandName === command.name) {
      return handleSlashCommand(interaction);
    }
    if (interaction.isStringSelectMenu?.() || interaction.isButton?.()) {
      return handleComponent(interaction);
    }
    return false;
  }

  return { command, handleInteraction, sessions };
}

module.exports = {
  command,
  createChannelPicker,
  describeGuildChannels,
  eligibleChannels,
  buildPickerContainer,
  buildSavedContainer,
  CUSTOM_ID_PREFIX,
  SESSION_TTL_MS,
};
