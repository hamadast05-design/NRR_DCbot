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
        ? 'Webhooks created by the target account are deleted. Direct replies from the target account to the SuperUser are also deleted.'
        : 'Enable this in each server where you want webhook protection and SuperUser reply protection.',
      '',
      'Requires View Audit Log + Manage Webhooks to remove target-created webhooks, and Manage Messages to remove replies.',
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
        ? 'Webhooks created by the target account are deleted. Direct replies from the target account to the SuperUser are also deleted.'
        : 'Crust Mode is off. Messages and webhooks pass through normally.',
      '',
      'This setting resets to OFF whenever the bot restarts.',
    ].join('\n'),
    components: [buttonRow(interaction.user.id, enabled)],
    allowedMentions: { parse: [] },
  });
  return true;
}

function hasPermission(permissions, permission) {
  return Boolean(permissions?.has(permission));
}

async function findTargetWebhook(guild, channelId) {
  const [logs, webhooks] = await Promise.all([
    guild.fetchAuditLogs({ type: AuditLogEvent.WebhookCreate, limit: 100 }),
    guild.fetchWebhooks(),
  ]);
  const cutoff = Date.now() - 60 * 1000;
  return logs.entries.find(entry => {
    if (
      (entry.executorId !== TARGET_USER_ID && entry.executor?.id !== TARGET_USER_ID) ||
      entry.createdTimestamp < cutoff ||
      !entry.targetId
    ) return false;
    const webhook = webhooks.get(entry.targetId);
    return webhook?.channelId === channelId;
  }) || null;
}

async function removeTargetWebhooks(channel) {
  if (!channel?.guild || !enabledGuilds.has(channel.guild.id)) return;
  const botMember = channel.guild.members.me;
  if (
    !hasPermission(botMember?.permissions, PermissionFlagsBits.ViewAuditLog) ||
    !hasPermission(botMember?.permissions, PermissionFlagsBits.ManageWebhooks)
  ) {
    console.warn('[CrustMode] Webhook cleanup needs View Audit Log and Manage Webhooks.');
    return;
  }

  // Audit log entries can appear just after Discord emits WebhooksUpdate; retry briefly.
  for (let attempt = 0; attempt < 3; attempt++) {
    let entry;
    try {
      entry = await findTargetWebhook(channel.guild, channel.id);
    } catch (error) {
      console.error('[CrustMode] Could not inspect webhook audit log:', error);
      return;
    }
    if (entry?.targetId) {
      try {
        const webhooks = await channel.guild.fetchWebhooks();
        const webhook = webhooks.get(entry.targetId);
        if (webhook && webhook.channelId === channel.id) {
          await webhook.delete('Crust Mode: remove webhook created by designated target account');
          console.log('[CrustMode] Removed target-created webhook:', entry.targetId);
        }
      } catch (error) {
        console.error('[CrustMode] Could not remove target-created webhook:', error);
      }
      return;
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

async function onWebhooksUpdate(channel) {
  await removeTargetWebhooks(channel);
}

async function onMessage(message) {
  if (!message.guild || !enabledGuilds.has(message.guild.id)) return false;

  // Fallback in case a webhook message arrives before the WebhooksUpdate cleanup finishes.
  if (message.webhookId) {
    const botMember = message.guild.members.me;
    if (
      !hasPermission(botMember?.permissions, PermissionFlagsBits.ViewAuditLog) ||
      !hasPermission(botMember?.permissions, PermissionFlagsBits.ManageWebhooks)
    ) return false;

    try {
      const logs = await message.guild.fetchAuditLogs({
        type: AuditLogEvent.WebhookCreate,
        limit: 100,
      });
      const cutoff = Date.now() - 60 * 1000;
      const entry = logs.entries.find(item =>
        item.targetId === message.webhookId &&
        (item.executorId === TARGET_USER_ID || item.executor?.id === TARGET_USER_ID) &&
        item.createdTimestamp >= cutoff
      );
      if (entry) {
        await message.delete().catch(() => {});
        const webhooks = await message.guild.fetchWebhooks();
        const webhook = webhooks.get(message.webhookId);
        if (webhook) await webhook.delete('Crust Mode: remove target-created webhook');
        return true;
      }
    } catch (error) {
      console.error('[CrustMode] Webhook message fallback failed:', error);
    }
    return false;
  }

  if (message.author?.id !== TARGET_USER_ID || !message.reference?.messageId) return false;

  // Only remove replies to the configured SuperUser; ordinary target messages remain untouched.
  try {
    const referencedMessage = await message.fetchReference();
    if (referencedMessage.author?.id !== SUPERUSER_ID) return false;
  } catch (error) {
    console.warn('[CrustMode] Could not verify reply target:', error);
    return false;
  }

  const botMember = message.guild.members.me;
  const permissions = botMember && message.channel.permissionsFor(botMember);
  if (!hasPermission(permissions, PermissionFlagsBits.ManageMessages)) {
    console.warn('[CrustMode] Missing Manage Messages to remove reply to SuperUser.');
    return true;
  }

  try {
    await message.delete();
  } catch (error) {
    console.error('[CrustMode] Could not delete reply to SuperUser:', error);
  }
  return true;
}

module.exports = { command, handleCommand, handleInteraction, onMessage, onWebhooksUpdate };
