const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { config } = require('./config');
const db = require('./db');

const GIFT_COLOR = 0xD42426;
const LEADERBOARD_LIMIT = 10;

const command = new SlashCommandBuilder()
  .setName('gift')
  .setDescription('Gift someone a Christmas message.')
  .addUserOption(option =>
    option
      .setName('user')
      .setDescription('The member receiving your gift.')
      .setRequired(true)
  )
  .addStringOption(option =>
    option
      .setName('phrase')
      .setDescription('What you are gifting them for Christmas.')
      .setRequired(true)
      .setMaxLength(500)
  );

const leaderboardCommand = new SlashCommandBuilder()
  .setName('gift_leaderboard')
  .setDescription('See who has received the most Christmas gifts.');

function isAllowedGuild(interaction) {
  return interaction.inGuild() &&
    interaction.guildId &&
    (!config.guildId || interaction.guildId === config.guildId);
}

async function handleCommand(interaction) {
  if (!isAllowedGuild(interaction)) {
    return interaction.reply({
      content: '🎄 Christmas gifting is only available inside NRR.',
      ephemeral: true,
    });
  }

  const recipient = interaction.options.getUser('user', true);
  const phrase = interaction.options.getString('phrase', true).trim();

  if (!phrase) {
    return interaction.reply({
      content: 'Please enter a phrase for your Christmas gift.',
      ephemeral: true,
    });
  }

  const safePhrase = phrase
    .replace(/@everyone/gi, '@\u200beveryone')
    .replace(/@here/gi, '@\u200bhere');

  const embed = new EmbedBuilder()
    .setColor(GIFT_COLOR)
    .setTitle('🎁 Christmas Gift')
    .setDescription(
      `<@${interaction.user.id}> has gifted <@${recipient.id}> **${safePhrase}** for Christmas!`
    )
    .setThumbnail('https://cdn.jsdelivr.net/gh/twitter/twemoji@latest/assets/72x72/1f381.png')
    .setFooter({ text: 'NRR • Christmas Celebration' })
    .setTimestamp();

  let giftRecord;
  try {
    giftRecord = await db.recordChristmasGift({
      guildId: interaction.guildId,
      giverId: interaction.user.id,
      recipientId: recipient.id,
    });

    // Mentions in embeds do not notify users, so only the giver and recipient
    // are mentioned in message content and explicitly allowed to be pinged.
    return await interaction.reply({
      content: `<@${interaction.user.id}> <@${recipient.id}>`,
      embeds: [embed],
      allowedMentions: {
        parse: [],
        users: [interaction.user.id, recipient.id],
        repliedUser: false,
      },
    });
  } catch (error) {
    if (giftRecord?.id) {
      await db.deleteChristmasGift(giftRecord.id).catch(cleanupError => {
        console.error('[ChristmasGift] Failed to roll back gift record:', cleanupError);
      });
    }
    console.error('[ChristmasGift] Gift delivery failed:', error);
    if (!interaction.replied && !interaction.deferred) {
      return interaction.reply({
        content: '❌ I could not send or record that Christmas gift. Please try again.',
        ephemeral: true,
      }).catch(() => {});
    }
    throw error;
  }
}

async function handleLeaderboardCommand(interaction) {
  if (!isAllowedGuild(interaction)) {
    return interaction.reply({
      content: '🎄 The Christmas gifts leaderboard is only available inside NRR.',
      ephemeral: true,
    });
  }

  try {
    const rows = await db.getChristmasGiftsLeaderboard(interaction.guildId, LEADERBOARD_LIMIT);
    const ranking = rows.length
      ? rows.map((row, index) => {
          const place = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : `**#${index + 1}**`;
          return `${place} <@${row.recipient_id}> — **${Number(row.gift_count)} ${Number(row.gift_count) === 1 ? 'gift' : 'gifts'}**`;
        }).join('\n')
      : 'No Christmas gifts have been recorded yet. Be the first to spread some festive cheer! 🎄';

    const embed = new EmbedBuilder()
      .setColor(0xD4AF37)
      .setTitle('🎁 Christmas Gifts Leaderboard')
      .setDescription(ranking)
      .addFields(
        { name: '🏆 What this tracks', value: 'Members ranked by the total number of Christmas gifts they have received.', inline: false },
        { name: '📊 Ranking', value: rows.length ? `Top ${rows.length} recipients • All-time` : 'Waiting for the first gift', inline: true }
      )
      .setThumbnail('https://cdn.jsdelivr.net/gh/twitter/twemoji@latest/assets/72x72/1f3c6.png')
      .setFooter({ text: 'NRR • Christmas Celebration' })
      .setTimestamp();

    return interaction.reply({
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('[ChristmasGift] Leaderboard error:', error);
    return interaction.reply({
      content: '❌ I could not load the Christmas gifts leaderboard right now.',
      ephemeral: true,
    });
  }
}

module.exports = { command, leaderboardCommand, handleCommand, handleLeaderboardCommand };
