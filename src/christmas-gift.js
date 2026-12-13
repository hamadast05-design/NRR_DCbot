const {
  SlashCommandBuilder,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  MessageFlags,
} = require('discord.js');
const { config } = require('./config');
const db = require('./db');

const LEADERBOARD_LIMIT = 10;

const command = new SlashCommandBuilder()
  .setName('gift')
  .setDescription('Gift someone a Christmas message.')
  .addUserOption(option => option.setName('user').setDescription('The member receiving your gift.').setRequired(true))
  .addStringOption(option => option.setName('phrase').setDescription('What you are gifting them for Christmas.').setRequired(true).setMaxLength(500));

const leaderboardCommand = new SlashCommandBuilder()
  .setName('gift_leaderboard')
  .setDescription('See who has received the most Christmas gifts.');

function isAllowedGuild(interaction) {
  return interaction.inGuild() && interaction.guildId && (!config.guildId || interaction.guildId === config.guildId);
}

async function handleCommand(interaction) {
  if (!isAllowedGuild(interaction)) return interaction.reply({ content: '🎄 Christmas gifting is only available inside NRR.', ephemeral: true });
  const recipient = interaction.options.getUser('user', true);
  const phrase = interaction.options.getString('phrase', true).trim();
  if (!phrase) return interaction.reply({ content: 'Please enter a phrase for your Christmas gift.', ephemeral: true });
  if (recipient.id === interaction.user.id) return interaction.reply({ content: 'You cannot send a Christmas gift to yourself!', ephemeral: true });
  if (recipient.bot) return interaction.reply({ content: 'Christmas gifts are for server members, not bots. 🎄', ephemeral: true });

  const safePhrase = phrase
    .replace(/@everyone/gi, '@\\u200beveryone')
    .replace(/@here/gi, '@\\u200bhere');
  const message = [
    '🎁 **A Christmas Gift!**',
    '',
    `<@${interaction.user.id}> gifted <@${recipient.id}>:`,
    `> **${safePhrase}**`,
  ].join('\\n');

  let giftRecord;
  try {
    giftRecord = await db.recordChristmasGift({ guildId: interaction.guildId, giverId: interaction.user.id, recipientId: recipient.id });
    return await interaction.reply({
      components: [new TextDisplayBuilder().setContent(message)],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [], users: [interaction.user.id, recipient.id], repliedUser: false },
    });
  } catch (error) {
    if (giftRecord?.id) await db.deleteChristmasGift(giftRecord.id).catch(cleanupError => console.error('[ChristmasGift] Failed to roll back gift record:', cleanupError));
    console.error('[ChristmasGift] Gift delivery failed:', error);
    if (!interaction.replied && !interaction.deferred) return interaction.reply({ content: '❌ I could not send or record that Christmas gift. Please try again.', ephemeral: true }).catch(() => {});
    throw error;
  }
}

async function handleLeaderboardCommand(interaction) {
  if (!isAllowedGuild(interaction)) return interaction.reply({ content: '🎄 The Christmas gifts leaderboard is only available inside NRR.', ephemeral: true });
  try {
    const rows = await db.getChristmasGiftsLeaderboard(interaction.guildId, LEADERBOARD_LIMIT);
    const container = new ContainerBuilder().setAccentColor(0xF5C451);
    container.addTextDisplayComponents(
      new TextDisplayBuilder().setContent('# 🏆 Christmas Gift Hall of Fame'),
      new TextDisplayBuilder().setContent('The members spreading the most festive cheer.')
    );
    container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));

    if (!rows.length) {
      container.addTextDisplayComponents(new TextDisplayBuilder().setContent('🎅 **No gifts have been recorded yet.**\\nBe the first to spread some festive cheer!'));
    } else {
      const podium = [
        { medal: '🥇', label: 'FIRST PLACE', row: rows[0] },
        { medal: '🥈', label: 'SECOND PLACE', row: rows[1] },
        { medal: '🥉', label: 'THIRD PLACE', row: rows[2] },
      ].filter(entry => entry.row);

      for (const entry of podium) {
        const count = Number(entry.row.gift_count);
        container.addTextDisplayComponents(
          new TextDisplayBuilder().setContent(`## ${entry.medal} ${entry.label}\\n<@${entry.row.recipient_id}>\\n**${count}** ${count === 1 ? 'gift' : 'gifts'} received`)
        );
      }

      if (rows.length > 3) {
        container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
        const remaining = rows.slice(3).map((row, index) => {
          const rank = String(index + 4).padStart(2, '0');
          const count = Number(row.gift_count);
          return `**#${rank}**  <@${row.recipient_id}>  ·  **${count}**`;
        }).join('\\n');
        container.addTextDisplayComponents(
          new TextDisplayBuilder().setContent(`### ✦ THE TOP 10\\n${remaining}`)
        );
      }

      const total = rows.reduce((sum, row) => sum + Number(row.gift_count), 0);
      container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(`-# 📦 ${total} gifts across the displayed rankings • All-time`)
      );
    }

    return interaction.reply({
      components: [container],
      flags: MessageFlags.IsComponentsV2,
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('[ChristmasGift] Leaderboard error:', error);
    return interaction.reply({ content: '❌ I could not load the Christmas gifts leaderboard right now.', ephemeral: true });
  }
}

module.exports = { command, leaderboardCommand, handleCommand, handleLeaderboardCommand };
