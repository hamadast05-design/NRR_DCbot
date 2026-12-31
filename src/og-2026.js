'use strict';

const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
} = require('discord.js');
const { config } = require('./config');
const db = require('./db');
const archive = require('./nrr-2026-recap/archive');
const { SUPERUSER_ID } = require('./access');

const ROLE_ID = '1588235704700248137';
const YEAR_START = Date.UTC(2026, 0, 1);
const YEAR_END = Date.UTC(2027, 0, 1);
const PREFIX = 'og2026';
const PAGE_SIZE = 100;

const command = new SlashCommandBuilder()
  .setName('og-2026')
  .setDescription('Preview and award the 2026 OG role to NRR’s 50 most active members.')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator);

function isYearClosed(now = Date.now()) {
  return Number(now) >= YEAR_END;
}

function isSuperuser(interaction) {
  return interaction.guildId === config.guildId && interaction.user?.id === SUPERUSER_ID;
}

async function getCollectionState(guildId) {
  const result = await db.query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE p.status = 'completed')::int AS completed,
      COUNT(*) FILTER (WHERE p.status = 'error')::int AS failed,
      COUNT(*) FILTER (WHERE p.status = 'skipped')::int AS skipped
    FROM nrr_recap_2026_selected_channels s
    LEFT JOIN nrr_recap_2026_progress p
      ON p.guild_id = s.guild_id AND p.channel_id = s.channel_id
    WHERE s.guild_id = $1
  `, [guildId]);
  return result.rows[0] || { total: 0, completed: 0, failed: 0, skipped: 0 };
}

async function insertCatchupRows(rows) {
  if (!rows.length) return 0;
  const result = await db.query(`
    WITH incoming AS (
      SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(
        message_id TEXT, guild_id TEXT, channel_id TEXT, channel_name TEXT,
        author_id TEXT, author_name TEXT, content TEXT, reply_to_message_id TEXT,
        attachment_count INTEGER, message_url TEXT, created_at TIMESTAMPTZ, edited_at TIMESTAMPTZ
      )
    )
    INSERT INTO nrr_recap_2026_messages(
      message_id, guild_id, channel_id, channel_name, author_id, author_name,
      content, reply_to_message_id, attachment_count, message_url, created_at, edited_at
    )
    SELECT message_id, guild_id, channel_id, channel_name, author_id, author_name,
      content, reply_to_message_id, attachment_count, message_url, created_at, edited_at
    FROM incoming
    ON CONFLICT (message_id) DO NOTHING
  `, [JSON.stringify(rows)]);
  return result.rowCount || 0;
}

// The regular archive scan walks backwards from the channel's newest message.
// If it finished before midnight, this short final pass catches messages posted
// since that scan reached the channel's then-current newest message.
async function catchUpChannel(guild, channelId) {
  const channel = await guild.channels.fetch(channelId);
  if (!archive.isPublicTextChannel(channel, guild)) {
    throw new Error('A selected channel is no longer eligible for the archive.');
  }
  const botMember = guild.members.me || await guild.members.fetchMe();
  const permissions = channel.permissionsFor(botMember);
  if (!permissions?.has(PermissionFlagsBits.ViewChannel) ||
      !permissions?.has(PermissionFlagsBits.ReadMessageHistory)) {
    throw new Error('The bot is missing View Channel or Read Message History in #' + channel.name + '.');
  }

  const latestResult = await db.query(
    'SELECT message_id, created_at FROM nrr_recap_2026_messages WHERE guild_id = $1 AND channel_id = $2 ORDER BY created_at DESC, message_id DESC LIMIT 1',
    [guild.id, channel.id]
  );
  const latest = latestResult.rows[0] || null;
  const knownLatestId = latest?.message_id || null;
  const knownLatestTime = latest?.created_at ? new Date(latest.created_at).getTime() : null;
  let before;
  const seen = new Set();

  while (true) {
    const page = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (!page.size) break;

    const messages = [...page.values()];
    const oldest = messages[messages.length - 1];
    if (!oldest?.id || (before && oldest.id === before) || seen.has(oldest.id)) {
      throw new Error('Discord message pagination did not advance in #' + channel.name + '.');
    }

    const rows = [];
    let reachedKnownHistory = false;
    let reachedYearStart = false;
    for (const message of messages) {
      if (knownLatestId && message.id === knownLatestId) reachedKnownHistory = true;
      if (knownLatestTime !== null && message.createdTimestamp <= knownLatestTime) reachedKnownHistory = true;
      if (message.createdTimestamp < YEAR_START) reachedYearStart = true;
      const record = archive.serializeMessage(message);
      if (record) rows.push(record);
    }
    await insertCatchupRows(rows);

    if (reachedKnownHistory || reachedYearStart || page.size < 100) break;
    seen.add(oldest.id);
    before = oldest.id;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

async function catchUpSelectedChannels(guild) {
  const selected = await db.query(
    'SELECT channel_id, channel_name FROM nrr_recap_2026_selected_channels WHERE guild_id = $1 ORDER BY channel_name',
    [guild.id]
  );
  for (const channel of selected.rows) {
    await catchUpChannel(guild, channel.channel_id);
  }
  return selected.rowCount || selected.rows.length;
}

async function getTopCurrentMembers(guild) {
  const winners = [];
  let offset = 0;
  while (winners.length < 50) {
    const result = await db.query(`
      SELECT author_id, MAX(author_name) AS author_name, COUNT(*)::bigint AS message_count
      FROM nrr_recap_2026_messages
      WHERE guild_id = $1 AND created_at >= $2 AND created_at < $3
      GROUP BY author_id
      ORDER BY COUNT(*) DESC, author_id ASC
      LIMIT $4 OFFSET $5
    `, [guild.id, new Date(YEAR_START).toISOString(), new Date(YEAR_END).toISOString(), PAGE_SIZE, offset]);

    if (!result.rows.length) break;
    const rows = result.rows;
    const ids = rows.map(row => String(row.author_id));
    const members = await guild.members.fetch({ user: ids }).catch(() => null);
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const member = members?.get?.(String(row.author_id)) || guild.members.cache.get(String(row.author_id));
      if (!member) continue;
      winners.push({
        rank: offset + index + 1,
        userId: String(row.author_id),
        username: member.displayName || row.author_name || member.user.username,
        messageCount: Number(row.message_count),
        member,
      });
      if (winners.length === 50) break;
    }
    offset += rows.length;
    if (rows.length < PAGE_SIZE) break;
  }
  return winners;
}

function previewEmbed(winners) {
  const lines = winners.map((winner, index) =>
    `${index + 1}. <@${winner.userId}> — **${winner.messageCount.toLocaleString('en-US')}** messages`
  );
  return new EmbedBuilder()
    .setColor(0xd4af37)
    .setTitle('🏆 2026 OG — Final Top 50')
    .setDescription(lines.join('\n'))
    .addFields(
      { name: 'Recognition period', value: 'January 1 – December 31, 2026 (UTC)', inline: true },
      { name: 'Recipients', value: '50 current server members', inline: true },
      { name: 'Role', value: '<@&' + ROLE_ID + '>', inline: true },
    )
    .setFooter({ text: 'Staff are included. The ranking counts messages across the selected archive channels.' });
}

async function preparePreview(interaction) {
  if (!isYearClosed()) {
    return interaction.reply({
      content: '⏳ The 2026 window is still open. The final ranking becomes available after December 31 ends in UTC (03:00 Saudi time on January 1).',
      ephemeral: true,
    });
  }

  const state = await getCollectionState(interaction.guildId);
  if (!state.total) {
    return interaction.reply({ content: '❌ No channels have been selected in the 2026 archive. Open /recap-2026 and select the channels first.', ephemeral: true });
  }
  if (Number(state.completed) !== Number(state.total)) {
    return interaction.reply({
      content: `⏳ The archive is not complete yet: **${state.completed}/${state.total}** selected channels completed, **${state.failed}** failed, **${state.skipped}** skipped. Finish or resolve the archive scan before ranking.`,
      ephemeral: true,
    });
  }

  await interaction.deferReply({ ephemeral: true });
  try {
    const caughtUpChannels = await catchUpSelectedChannels(interaction.guild);
    const winners = await getTopCurrentMembers(interaction.guild);
    if (winners.length !== 50) {
      return interaction.editReply({
        content: `❌ I found only **${winners.length}** current server members in the archived ranking. No roles have been awarded; the system requires exactly 50 eligible members.`,
        embeds: [],
        components: [],
      });
    }
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(PREFIX + ':award')
        .setLabel('Award the 2026 OG role to these 50')
        .setStyle(ButtonStyle.Success)
    );
    return interaction.editReply({
      content: `Final archive catch-up completed across **${caughtUpChannels}** selected channels. Review the private ranking before awarding the role.`,
      embeds: [previewEmbed(winners)],
      components: [row],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('[2026 OG] Preview failed:', error);
    return interaction.editReply({
      content: '❌ The final archive catch-up or ranking failed: ' + String(error?.message || error).slice(0, 700) + '. No roles have been awarded.',
      embeds: [],
      components: [],
    });
  }
}

async function awardRole(interaction) {
  if (!isYearClosed()) {
    return interaction.reply({ content: '⏳ The 2026 window is still open. No roles have been awarded.', ephemeral: true });
  }
  await interaction.deferUpdate();
  try {
    const state = await getCollectionState(interaction.guildId);
    if (!state.total || Number(state.completed) !== Number(state.total)) {
      return interaction.editReply({ content: '❌ The archive is no longer marked complete. Recheck /recap-2026 before awarding.', embeds: [], components: [] });
    }

    // Re-run the catch-up and ranking at award time so the button cannot apply
    // a stale preview if the archive changed after it was displayed.
    await catchUpSelectedChannels(interaction.guild);
    const winners = await getTopCurrentMembers(interaction.guild);
    if (winners.length !== 50) {
      return interaction.editReply({ content: `❌ Only ${winners.length} eligible current members remain in the ranking. No roles were awarded.`, embeds: [], components: [] });
    }

    const role = await interaction.guild.roles.fetch(ROLE_ID).catch(() => null);
    if (!role || role.managed) {
      return interaction.editReply({ content: '❌ I could not find the 2026 OG role, or Discord marks it as managed. No roles were awarded.', embeds: [], components: [] });
    }
    const botMember = interaction.guild.members.me || await interaction.guild.members.fetchMe();
    if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles) ||
        !botMember.roles.highest || botMember.roles.highest.position <= role.position) {
      return interaction.editReply({ content: '❌ I need Manage Roles, and my highest role must be above the 2026 OG role. No roles were awarded.', embeds: [], components: [] });
    }

    let added = 0;
    let alreadyHad = 0;
    const failed = [];
    for (const winner of winners) {
      if (winner.member.roles.cache.has(role.id)) {
        alreadyHad += 1;
        continue;
      }
      try {
        await winner.member.roles.add(role, '2026 OG recognition: Top 50 message activity from 2026');
        added += 1;
      } catch (error) {
        failed.push(winner.userId);
        console.error('[2026 OG] Role assignment failed for ' + winner.userId + ':', error);
      }
    }

    const embed = new EmbedBuilder()
      .setColor(failed.length ? 0xe67e22 : 0x2ecc71)
      .setTitle('🏆 2026 OG role distribution')
      .setDescription(
        `**Newly awarded:** ${added}\n**Already had the role:** ${alreadyHad}\n**Failed:** ${failed.length}` +
        (failed.length ? '\n\nFailed member IDs: ' + failed.join(', ') : '')
      )
      .setFooter({ text: 'Top 50 ranked current members · staff included · 2026 calendar year' });
    return interaction.editReply({ content: 'The 2026 OG role distribution has finished.', embeds: [embed], components: [], allowedMentions: { parse: [] } });
  } catch (error) {
    console.error('[2026 OG] Award process failed:', error);
    return interaction.editReply({
      content: '❌ The award process stopped: ' + String(error?.message || error).slice(0, 700) + '. You can run /og-2026 again; members who already received the role will be skipped.',
      embeds: [],
      components: [],
    });
  }
}

async function handleInteraction(interaction) {
  if (interaction.isChatInputCommand?.() && interaction.commandName === 'og-2026') {
    if (!isSuperuser(interaction)) return interaction.reply({ content: 'This command is unavailable.', ephemeral: true });
    return preparePreview(interaction);
  }
  if (interaction.isButton?.() && interaction.customId === PREFIX + ':award') {
    if (!isSuperuser(interaction)) return interaction.reply({ content: 'This control is unavailable.', ephemeral: true });
    return awardRole(interaction);
  }
  return false;
}

module.exports = {
  commands: [command],
  handleInteraction,
  isYearClosed,
  getTopCurrentMembers,
  catchUpChannel,
  ROLE_ID,
  YEAR_START,
  YEAR_END,
};
