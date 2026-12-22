const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const { hasPermission } = require('./access');

const TARGET_USER_ID = '1566387600548298772';
const enabledGuilds = new Set();
const BUTTON_PREFIX = 'crustmode:toggle:';

const command = new SlashCommandBuilder()
  .setName('crust-mode')
  .setDescription('Toggle the playful Crust mode for the designated test account.')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

function canControl(interaction) {
  return Boolean(
    interaction.guildId &&
    hasPermission(
      interaction.user.id,
      interaction.memberPermissions,
      PermissionFlagsBits.ManageGuild,
      interaction.member
    )
  );
}

function buttonRow(userId, enabled) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(BUTTON_PREFIX + userId)
      .setLabel(enabled ? 'Disable Crust Mode' : 'Enable Crust Mode')
      .setEmoji(enabled ? '🛑' : '🔥')
      .setStyle(enabled ? ButtonStyle.Danger : ButtonStyle.Success)
  );
}

async function handleCommand(interaction) {
  if (!interaction.guildId) {
    return interaction.reply({ content: 'This control is only available inside the NRR server.', ephemeral: true });
  }
  if (!canControl(interaction)) {
    return interaction.reply({ content: '❌ You need Manage Server permission to control Crust Mode.', ephemeral: true });
  }

  const enabled = enabledGuilds.has(interaction.guildId);
  return interaction.reply({
    content: [
      '## 🥊 Crust Mode',
      `Status: **${enabled ? 'ACTIVE' : 'OFF'}**`,
      `Target: <@${TARGET_USER_ID}>`,
      '',
      enabled
        ? 'Messages from the test account are deleted and replaced with **cope**.'
        : 'Turn it on for the playful test. You can switch it off here at any time.',
      '',
      'This setting resets to OFF whenever the bot restarts.',
    ].join('\n'),
    components: [buttonRow(interaction.user.id, enabled)],
    ephemeral: true,
    allowedMentions: { parse: [] },
  });
}

async function handleInteraction(interaction) {
  if (!interaction.isButton() || !interaction.customId.startsWith(BUTTON_PREFIX)) return false;

  const ownerId = interaction.customId.slice(BUTTON_PREFIX.length);
  if (interaction.user.id !== ownerId) {
    await interaction.reply({ content: '❌ Only the staff member who opened this control can use it.', ephemeral: true });
    return true;
  }
  if (!canControl(interaction)) {
    await interaction.reply({ content: '❌ You need Manage Server permission to control Crust Mode.', ephemeral: true });
    return true;
  }

  const enabled = !enabledGuilds.has(interaction.guildId);
  if (enabled) enabledGuilds.add(interaction.guildId);
  else enabledGuilds.delete(interaction.guildId);

  await interaction.update({
    content: [
      '## 🥊 Crust Mode',
      `Status: **${enabled ? 'ACTIVE' : 'OFF'}**`,
      `Target: <@${TARGET_USER_ID}>`,
      '',
      enabled
        ? 'Messages from the test account will be deleted and replaced with **cope**.'
        : 'Crust Mode is off. Messages will pass through normally.',
      '',
      'This setting resets to OFF whenever the bot restarts.',
    ].join('\n'),
    components: [buttonRow(interaction.user.id, enabled)],
    allowedMentions: { parse: [] },
  });
  return true;
}

async function onMessage(message) {
  if (
    !message.guild ||
    message.author?.bot ||
    message.webhookId ||
    message.author?.id !== TARGET_USER_ID ||
    !enabledGuilds.has(message.guild.id)
  ) return false;

  const botMember = message.guild.members.me;
  const permissions = botMember && message.channel.permissionsFor(botMember);
  if (
    !permissions?.has(PermissionFlagsBits.ManageMessages) ||
    !permissions?.has(PermissionFlagsBits.SendMessages)
  ) {
    console.warn('[CrustMode] Missing Manage Messages or Send Messages permission in channel:', message.channelId);
    return true;
  }

  try {
    await message.delete();
    await message.channel.send({
      content: 'cope',
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('[CrustMode] Could not delete the target message or send the response:', error);
  }
  return true;
}

module.exports = { command, handleCommand, handleInteraction, onMessage };
