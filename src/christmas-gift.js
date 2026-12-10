const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { config } = require('./config');

const GIFT_COLOR = 0xD42426;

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

async function handleCommand(interaction) {
  if (
    !interaction.inGuild() ||
    !interaction.guildId ||
    (config.guildId && interaction.guildId !== config.guildId)
  ) {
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

  // Mentions inside embeds do not trigger notifications on Discord, so the
  // message content contains both explicit mentions while the embed carries
  // the full announcement. Only these two users are allowed to be pinged.
  return interaction.reply({
    content: `<@${interaction.user.id}> <@${recipient.id}>`,
    embeds: [embed],
    allowedMentions: {
      parse: [],
      users: [interaction.user.id, recipient.id],
      repliedUser: false,
    },
  });
}

module.exports = { command, handleCommand };
