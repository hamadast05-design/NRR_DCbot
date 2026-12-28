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
        ? 'Target-created webhooks are deleted, replies to the SuperUser are removed, and timeouts Crust removes are restored to their original expiry.'
        : 'Enable this in each server where you want webhook, SuperUser reply, and timeout-restoration protection.',
      '',
      'Requires View Audit Log + Manage Webhooks, Manage Messages, and Moderate Members for timeout restoration.',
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

async function findTargetWebhooks(guild, channelId) {
  const [logs, webhooks] = await Promise.all([
    guild.fetchAuditLogs({ type: AuditLogEvent.WebhookCreate, limit: 100 }),
    guild.fetchWebhooks(),
  ]);
  const cutoff = Date.now() - 60 * 1000;
  return logs.entries
    .filter(entry =>
      (entry.executorId === TARGET_USER_ID || entry.executor?.id === TARGET_USER_ID) &&
      entry.createdTimestamp >= cutoff &&
      entry.targetId &&
      webhooks.get(entry.targetId)?.channelId === channelId
    )
    .map(entry => webhooks.get(entry.targetId));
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
    let webhooks;
    try {
      webhooks = await findTargetWebhooks(channel.guild, channel.id);
    } catch (error) {
      console.error('[CrustMode] Could not inspect webhook audit log:', error);
      return;
    }

    if (webhooks.length) {
      for (const webhook of webhooks) {
        try {
          await webhook.delete('Crust Mode: remove webhook created by designated target account');
          console.log('[CrustMode] Removed target-created webhook:', webhook.id);
        } catch (error) {
          console.error('[CrustMode] Could not remove target-created webhook:', error);
        }
      }
      return;
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 1500));
  }
}

const timeoutRestoreJobs = new Map();

async function restoreTimeoutIfCrustRemoved(member, originalExpiry) {
  if (originalExpiry <= Date.now()) return false;

  const botMember = member.guild.members.me;
  if (!hasPermission(botMember?.permissions, PermissionFlagsBits.ViewAuditLog)) {
    console.warn('[CrustMode] Cannot verify timeout removal: missing View Audit Log.');
    return false;
  }
  if (!hasPermission(botMember?.permissions, PermissionFlagsBits.ModerateMembers)) {
    console.warn('[CrustMode] Cannot restore timeout: missing Moderate Members.');
    return false;
  }

  let confirmedByCrust = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const logs = await member.guild.fetchAuditLogs({
        type: AuditLogEvent.MemberUpdate,
        limit: 10,
      });
      const entry = logs.entries.find(item =>
        item.targetId === member.id &&
        (item.executorId === TARGET_USER_ID || item.executor?.id === TARGET_USER_ID) &&
        item.changes?.some(change =>
          change.key === 'communication_disabled_until' &&
          (change.new === null || change.new === undefined)
        ) &&
        Date.now() - item.createdTimestamp < 20_000
      );
      if (entry) {
        confirmedByCrust = true;
        break;
      }
    } catch (error) {
      console.error('[CrustMode] Failed to inspect timeout-removal audit log:', error);
      return false;
    }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 900));
  }

  if (!confirmedByCrust) return false;

  try {
    // Never overwrite a newer timeout applied by a human moderator.
    const currentMember = await member.guild.members.fetch(member.id);
    if (currentMember.communicationDisabledUntilTimestamp) return false;

    const remainingMs = originalExpiry - Date.now();
    if (remainingMs <= 0) return false;

    await currentMember.timeout(
      remainingMs,
      'Crust Mode: restore the original timeout after the designated bot removed it.'
    );
    console.log('[CrustMode] Restored timeout removed by target bot:', {
      guildId: member.guild.id,
      userId: member.id,
      originalExpiry: new Date(originalExpiry).toISOString(),
    });
    return true;
  } catch (error) {
    console.error('[CrustMode] Could not restore timeout removed by target bot:', error);
    return false;
  }
}

async function onMemberUpdate(oldMember, newMember) {
  if (!newMember?.guild || !enabledGuilds.has(newMember.guild.id)) return false;

  const previousExpiry = oldMember.communicationDisabledUntilTimestamp;
  const currentExpiry = newMember.communicationDisabledUntilTimestamp;

  // Only react when an active timeout is cleared. Natural expiry and new timeouts are ignored.
  if (!previousExpiry || previousExpiry <= Date.now() || currentExpiry) return false;

  const jobKey = newMember.guild.id + ':' + newMember.id;
  const existingJob = timeoutRestoreJobs.get(jobKey);
  if (existingJob) {
    // Queue another pass if Crust clears the timeout while a restoration is in progress.
    existingJob.pendingExpiry = Math.max(existingJob.pendingExpiry || 0, previousExpiry);
    return true;
  }

  const job = { pendingExpiry: previousExpiry };
  timeoutRestoreJobs.set(jobKey, job);

  try {
    while (job.pendingExpiry && job.pendingExpiry > Date.now()) {
      const expiryToRestore = job.pendingExpiry;
      job.pendingExpiry = 0;
      await restoreTimeoutIfCrustRemoved(newMember, expiryToRestore);
    }
  } finally {
    timeoutRestoreJobs.delete(jobKey);
  }

  return true;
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
      const entry = logs.entries.find(item =>
        item.targetId === message.webhookId &&
        (item.executorId === TARGET_USER_ID || item.executor?.id === TARGET_USER_ID)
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

module.exports = { command, handleCommand, handleInteraction, onMessage, onWebhooksUpdate, onMemberUpdate };
