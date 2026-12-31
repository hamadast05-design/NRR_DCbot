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
const collector = require('./og-2026-collector');
const { SUPERUSER_ID } = require('./access');
const { ROLE_ID, YEAR_START, YEAR_END, isYearClosed } = require('./og-2026-logic');

const PREFIX = 'og2026';

const command = new SlashCommandBuilder()
  .setName('og-2026')
  .setDescription('Preview and award the 2026 OG role to NRR’s 50 most active members.')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator);

function isSuperuser(interaction) {
  return interaction.guildId === config.guildId && interaction.user?.id === SUPERUSER_ID;
}

const getTopCurrentMembers = collector.getTopCurrentMembers;

function previewEmbed(winners, archiveStatus) {
  const lines = winners.map((winner, index) =>
    `${index + 1}. <@${winner.userId}> — **${winner.messageCount.toLocaleString('en-US')}** messages`
  );
  return new EmbedBuilder()
    .setColor(0xd4af37)
    .setTitle('🏆 2026 OG — Final Top 50')
    .setDescription(lines.join('\n'))
    .addFields(
      { name: 'Recognition period', value: 'January 1 – December 31, 2026 (UTC archive window)', inline: true },
      { name: 'Recipients', value: '50 current server members', inline: true },
      { name: 'Role', value: '<@&' + ROLE_ID + '>', inline: true },
      {
        name: 'Archive coverage',
        value: `${archiveStatus.completedChannels}/${archiveStatus.selectedChannels} selected channels completed · ${archiveStatus.savedMessages.toLocaleString('en-US')} messages saved`,
        inline: false,
      },
    )
    .setFooter({ text: 'Staff are included. Ranking uses saved recap messages only; unscanned channels are not represented.' });
}

async function preparePreview(interaction) {
  const yearClosed = isYearClosed();
  await interaction.deferReply();
  try {
    const archiveStatus = await collector.getArchiveStatus(interaction.guild.id);
    const winners = await getTopCurrentMembers(interaction.guild);
    if (winners.length !== 50) {
      return interaction.editReply({
        content:
          `❌ The saved recap archive contains enough activity for only **${winners.length}** current eligible members. No roles have been awarded; exactly 50 are required. ` +
          `Archive coverage: **${archiveStatus.completedChannels}/${archiveStatus.selectedChannels}** selected channels completed. No new scan was started.`,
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
    const coverage = archiveStatus.completedChannels < archiveStatus.selectedChannels
      ? `⚠️ **Partial archive:** using the ${archiveStatus.savedMessages.toLocaleString('en-US')} messages already saved from ${archiveStatus.completedChannels}/${archiveStatus.selectedChannels} selected channels. Activity in unfinished channels is not included. No additional scan was started.\n\n`
      : `✅ Using the saved recap archive (${archiveStatus.savedMessages.toLocaleString('en-US')} messages across ${archiveStatus.completedChannels} completed channels). No additional scan was started.\n\n`;
    return interaction.editReply({
      content: coverage + (yearClosed
        ? 'Review the ranking below. The award button will use the saved archive data.'
        : 'The 2026 recognition window is still open; no role can be awarded yet.'),
      embeds: [previewEmbed(winners, archiveStatus)],
      components: yearClosed ? [row] : [],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('[2026 OG] Preview failed:', error);
    return interaction.editReply({
      content: '❌ The saved recap archive ranking failed: ' + String(error?.message || error).slice(0, 700) + '. No roles have been awarded.',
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
    // Recalculate from the same persisted recap archive; never start a scan here.
    const winners = await getTopCurrentMembers(interaction.guild);
    if (winners.length !== 50) {
      return interaction.editReply({ content: `❌ Only ${winners.length} eligible current members remain in the saved archive ranking. No roles were awarded.`, embeds: [], components: [] });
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
        await winner.member.roles.add(role, '2026 OG recognition: Top 50 message activity from the saved 2026 recap archive');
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
      .setFooter({ text: 'Top 50 ranked current members · staff included · saved 2026 recap archive' });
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
  ROLE_ID,
  YEAR_START,
  YEAR_END,
};
