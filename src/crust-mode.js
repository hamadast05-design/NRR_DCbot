const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  AuditLogEvent,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');
const { SUPERUSER_ID } = require('./access');

const TARGET_USER_ID = '1566387600548298772';
const enabledGuilds = new Set();
const verifiedTargetWebhooks = new Set();
const announcedBlockedWebhooks = new Set();
const BUTTON_PREFIX = 'crustmode:toggle:';

const command = new SlashCommandBuilder()
  .setName('crust-mode')
  .setDescription('Toggle the playful Crust mode for the designated test account.');

function canControl(interaction) {
  return Boolean(interaction.guildId && interaction.user.id === SUPERUSER_ID);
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
    return interaction.reply({ content: 'This control is only available inside a Discord server.', ephemeral: true });
  }
  if (!canControl(interaction)) {
    return interaction.reply({ content: '❌ Only the NRR Bot SuperUser can control Crust Mode.', ephemeral: true });
  }

  const enabled = enabledGuilds.has(interaction.guildId);
  return interaction.reply({
    content: [
      '## 🥊 Crust Mode',
      `Status: **${enabled ? 'ACTIVE' : 'OFF'}**`,
      `Target: <@${TARGET_USER_ID}>`,
      '',
      enabled
        ? 'Messages from the target account are deleted and replaced with **cope**. Webhooks created by that account are blocked too.'
        : 'Enable this in each server where you want the playful test and webhook protection.',
      '',
      'Direct-message protection needs Manage Messages + Send Messages. Webhook protection additionally needs View Audit Log + Manage Webhooks.',
      'This setting resets to OFF whenever the bot restarts.',
    ].join('\\n'),
    components: [buttonRow(interaction.user.id, enabled)],
    ephemeral: true,
    allowedMentions: { parse: [] },
  });
}

async function handleInteraction(interaction) {
  if (!interaction.isButton() || !interaction.customId.startsWith(BUTTON_PREFIX)) return false;

  const ownerId = interaction.customId.slice(BUTTON_PREFIX.length);
  if (interaction.user.id !== ownerId) {
    await interaction.reply({ content: '❌ Only the SuperUser who opened this control can use it.', ephemeral: true });
    return true;
  }
  if (!canControl(interaction)) {
    await interaction.reply({ content: '❌ Only the NRR Bot SuperUser can control Crust Mode.', ephemeral: true });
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
        ? 'Messages from the target account are deleted and replaced with **cope**. Webhooks created by that account are blocked too.'
        : 'Crust Mode is off. Messages and webhooks pass through normally.',
      '',
      'This setting resets to OFF whenever the bot restarts.',
    ].join('\\n'),
    components: [buttonRow(interaction.user.id, enabled)],
    allowedMentions: { parse: [] },
  });
  return true;
}

function hasPermission(permissions, permission) {
  return Boolean(permissions?.has(permission));
}

async function isTargetCreatedWebhook(message) {
  if (verifiedTargetWebhooks.has(message.webhookId)) return true;

  const logs = await message.guild.fetchAuditLogs({
    type: AuditLogEvent.WebhookCreate,
    limit: 25,
  });
  const now = Date.now();
  const matchingEntry = logs.entries.find(entry =>
    (entry.targetId === message.webhookId || entry.target?.id === message.webhookId) &&
    (entry.executorId === TARGET_USER_ID || entry.executor?.id === TARGET_USER_ID) &&
    now - entry.createdTimestamp < 10 * 60 * 1000
  );

  if (!matchingEntry) return false;
  verifiedTargetWebhooks.add(message.webhookId);
  return true;
}

async function blockTargetWebhook(message) {
  const botMember = message.guild.members.me;
  const guildPermissions = botMember?.permissions;

  if (!hasPermission(guildPermissions, PermissionFlagsBits.ViewAuditLog)) {
    console.warn('[CrustMode] Cannot verify webhook creator: missing View Audit Log permission.');
    return false;
  }

  let isTargetWebhook = false;
  try {
    isTargetWebhook = await isTargetCreatedWebhook(message);
  } catch (error) {
    console.error('[CrustMode] Failed to verify webhook creator:', error);
    return false;
  }
  if (!isTargetWebhook) return false;

  const channelPermissions = botMember && message.channel.permissionsFor(botMember);
  if (!hasPermission(channelPermissions, PermissionFlagsBits.ManageMessages)) {
    console.warn('[CrustMode] Cannot remove target webhook message: missing Manage Messages in channel:', message.channelId);
    return true;
  }

  try {
    await message.delete();
  } catch (error) {
    console.error('[CrustMode] Could not delete message from target-owned webhook:', error);
  }

  if (hasPermission(guildPermissions, PermissionFlagsBits.ManageWebhooks)) {
    try {
      const webhooks = await message.guild.fetchWebhooks();
      const webhook = webhooks.get(message.webhookId);
      if (webhook) {
        await webhook.delete('Crust Mode: block webhook created by designated test account');
      }
    } catch (error) {
      console.error('[CrustMode] Could not delete target-created webhook:', error);
    }
  } else {
    console.warn('[CrustMode] Target webhook message removed, but Manage Webhooks is missing; webhook remains active.');
  }

  if (
    !announcedBlockedWebhooks.has(message.webhookId) &&
    hasPermission(channelPermissions, PermissionFlagsBits.SendMessages)
  ) {
    try {
      await message.channel.send({ content: 'cope', allowedMentions: { parse: [] } });
      announcedBlockedWebhooks.add(message.webhookId);
    } catch (error) {
      console.error('[CrustMode] Could not send webhook-block response:', error);
    }
  }
  return true;
}

async function onMessage(message) {
  if (!message.guild || !enabledGuilds.has(message.guild.id)) return false;

  // Webhook messages are checked before author.bot because webhook authors are not ordinary members.
  if (message.webhookId) return blockTargetWebhook(message);

  if (message.author?.bot || message.author?.id !== TARGET_USER_ID) return false;

  const botMember = message.guild.members.me;
  const permissions = botMember && message.channel.permissionsFor(botMember);
  if (
    !hasPermission(permissions, PermissionFlagsBits.ManageMessages) ||
    !hasPermission(permissions, PermissionFlagsBits.SendMessages)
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
