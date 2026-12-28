const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  MessageFlags,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const db = require('./database');
const sql = require('../db');
const engine = require('./engine');
const { config } = require('../config');
const emojis = require('./emojis');
const emoji = key => ({ id: emojis[key].id, name: emojis[key].name });

const PREFIX = 'nrr_giveaway:';
const command = new SlashCommandBuilder()
  .setName('giveaway')
  .setDescription('Open the NRR giveaway management dashboard.')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator);

function isAdmin(interaction) {
  return Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator));
}

async function requireAdmin(interaction) {
  if (isAdmin(interaction)) return true;
  const payload = { content: '❌ Only server administrators can manage giveaways.', ephemeral: true };
  if (interaction.deferred || interaction.replied) await interaction.followUp(payload).catch(() => {});
  else await interaction.reply(payload).catch(() => {});
  return false;
}

function dashboardContainer(page, data = {}) {
  const panel = new ContainerBuilder().setAccentColor(0x3c3c3d);
  const heading = page === 'active' ? '🎁 Active Giveaways'
    : page === 'history' ? '🗂️ Giveaway History'
    : page === 'create' ? '✨ Create Giveaway'
    : '🎁 NRR Giveaways';

  panel.addTextDisplayComponents(new TextDisplayBuilder().setContent('## ' + heading));
  panel.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));

  if (page === 'home') {
    panel.addTextDisplayComponents(new TextDisplayBuilder().setContent(
      '**Giveaway Management**\nManage NRR giveaways from one private control panel. Create, inspect, edit, end, and review giveaways without filling public channels with commands.'
    ));
    panel.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));
    panel.addTextDisplayComponents(new TextDisplayBuilder().setContent(
      '**Total giveaways:** ' + (data.total ?? 0) +
      '\n**Currently active:** ' + (data.active ?? 0) +
      '\n**Completed:** ' + (data.ended ?? 0)
    ));
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(PREFIX + 'create').setLabel('Create Giveaway').setEmoji(emoji('gift')).setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(PREFIX + 'active').setLabel('Active Giveaways').setEmoji(emoji('ticket')).setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(PREFIX + 'history').setLabel('History').setEmoji(emoji('people')).setStyle(ButtonStyle.Secondary),
    ));
  } else if (page === 'create') {
    panel.addTextDisplayComponents(new TextDisplayBuilder().setContent(
      '**Configure the giveaway**\nSet the prize, duration, winner count, entry mode, and eligibility rules. Use the JSON field for required roles, server boost threshold, daily NRR Main Server messages, and extra weighted entries.\n\n**Entry modes:** Weighted gives eligible members their configured number of entries; Unique gives each eligible member one chance.'
    ));
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(PREFIX + 'create_modal').setLabel('Configure Giveaway').setEmoji(emoji('settings')).setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(PREFIX + 'home').setLabel('Back').setEmoji(emoji('back')).setStyle(ButtonStyle.Secondary),
    ));
  } else {
    const rows = data.rows || [];
    if (!rows.length) {
      panel.addTextDisplayComponents(new TextDisplayBuilder().setContent(
        page === 'active' ? 'There are no active giveaways right now.' : 'No giveaway history is available yet.'
      ));
    } else {
      const body = rows.map(row => {
        const end = Math.floor(new Date(row.ends_at).getTime() / 1000);
        const state = row.status === 'active' ? '<t:' + end + ':R>' : row.status;
        return '**#' + row.id + ' · ' + String(row.prize).slice(0, 90) + '**\n' +
          'Host: <@' + row.host_id + '> · Participants: ' + row.participant_count +
          ' · Entries: ' + row.total_entries + '\nStatus: ' + state;
      }).join('\n\n');
      panel.addTextDisplayComponents(new TextDisplayBuilder().setContent(body.slice(0, 3800)));
    }
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(PREFIX + 'home').setLabel('Home').setEmoji(emoji('home')).setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(PREFIX + 'active').setLabel('Active').setStyle(page === 'active' ? ButtonStyle.Primary : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(PREFIX + 'history').setLabel('History').setStyle(page === 'history' ? ButtonStyle.Primary : ButtonStyle.Secondary),
    ));
  }

  panel.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));
  panel.addTextDisplayComponents(new TextDisplayBuilder().setContent('-# NR:R Community · Giveaway Management'));
  return panel;
}

async function getDashboardData(guildId) {
  const [total, active, ended] = await Promise.all([
    sql.query('SELECT COUNT(*)::int AS count FROM nrr_giveaways WHERE guild_id = $1', [guildId]),
    sql.query("SELECT COUNT(*)::int AS count FROM nrr_giveaways WHERE guild_id = $1 AND status IN ('active','ending')", [guildId]),
    sql.query("SELECT COUNT(*)::int AS count FROM nrr_giveaways WHERE guild_id = $1 AND status = 'ended'", [guildId]),
  ]);
  return { total: total.rows[0].count, active: active.rows[0].count, ended: ended.rows[0].count };
}

async function render(interaction, page = 'home', update = false) {
  let data = {};
  if (page === 'home') data = await getDashboardData(interaction.guildId);
  if (page === 'active') data.rows = await db.listGiveaways(interaction.guildId, 'active', 10);
  if (page === 'history') data.rows = await db.listGiveaways(interaction.guildId, 'ended', 10);
  const payload = { components: [dashboardContainer(page, data)], flags: MessageFlags.IsComponentsV2 };
  if (update) return interaction.update(payload);
  return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
}

async function openCreateModal(interaction) {
  const modal = new ModalBuilder().setCustomId(PREFIX + 'create_submit').setTitle('Create Giveaway');
  modal.addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('prize').setLabel('Giveaway prize').setStyle(TextInputStyle.Short)
      .setPlaceholder('e.g. Discord Nitro').setMaxLength(100).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('duration').setLabel('Duration').setStyle(TextInputStyle.Short)
      .setPlaceholder('e.g. 30m, 6h, 2d').setMaxLength(20).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder()
       .setCustomId('winners').setLabel('Number of winners').setStyle(TextInputStyle.Short)
      .setPlaceholder('1').setMaxLength(3).setValue('1').setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('entry_mode').setLabel('Entry mode: weighted or unique').setStyle(TextInputStyle.Short)
      .setPlaceholder('weighted or unique').setMaxLength(10).setValue('weighted').setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('eligibility').setLabel('Eligibility settings (JSON)').setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('{"requiredRoles":[],"requiredBoosts":0,"dailyMessages":0,"extraEntries":1}')
      .setMaxLength(1000).setRequired(false)),
  );
  return interaction.showModal(modal);
}

function publicGiveawayPayload(giveaway) {
  const end = Math.floor(new Date(giveaway.ends_at).getTime() / 1000);
  const panel = new ContainerBuilder().setAccentColor(0xf28c28)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## 🎉 GIVEAWAY'))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      '**Prize**\n# ' + giveaway.prize +
      '\n\n**Host:** <@' + giveaway.host_id + '>' +
      '\n**Winners:** ' + giveaway.winner_count +
      '\n**Ends:** <t:' + end + ':R> (<t:' + end + ':f>)' +
      '\n\nClick below to enter!'
    ))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(PREFIX + 'enter:' + giveaway.id).setLabel('Enter Giveaway').setEmoji('🎉').setStyle(ButtonStyle.Success)
    ))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('-# NR:R Giveaways'));
  return { components: [panel], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

async function createFromModal(interaction) {
  if (!interaction.inGuild() || !(await requireAdmin(interaction))) return;
  const prize = interaction.fields.getTextInputValue('prize').trim();
  const durationText = interaction.fields.getTextInputValue('duration').trim();
  const winnersText = interaction.fields.getTextInputValue('winners').trim();
  const entryMode = interaction.fields.getTextInputValue('entry_mode').trim().toLowerCase();
  const eligibilityText = interaction.fields.getTextInputValue('eligibility').trim();
  let eligibility = { requiredRoles: [], requiredBoosts: 0, dailyMessages: 0, extraEntries: 1 };
  if (eligibilityText) {
    try {
      const parsed = JSON.parse(eligibilityText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      eligibility = { ...eligibility, ...parsed };
      if (!Array.isArray(eligibility.requiredRoles) ||
          eligibility.requiredRoles.some(id => typeof id !== 'string' || !/^\d{17,22}$/.test(id)) ||
          !Number.isInteger(eligibility.requiredBoosts) || eligibility.requiredBoosts < 0 || eligibility.requiredBoosts > 100 ||
          !Number.isInteger(eligibility.dailyMessages) || eligibility.dailyMessages < 0 || eligibility.dailyMessages > 100000 ||
          !Number.isInteger(eligibility.extraEntries) || eligibility.extraEntries < 1 || eligibility.extraEntries > 10000) {
        throw new Error();
      }
    } catch {
      return interaction.reply({ content: '❌ Eligibility JSON is invalid. Use requiredRoles (array of role IDs), requiredBoosts, dailyMessages, and extraEntries as whole numbers.', ephemeral: true });
    }
  }
  const winnerCount = Number(winnersText);
  if (!prize || !Number.isInteger(winnerCount) || winnerCount < 1 || winnerCount > 100 || !['weighted', 'unique'].includes(entryMode)) {
    return interaction.reply({ content: '❌ Enter a prize, a whole-number winner count between 1 and 100, and an entry mode of weighted or unique.', ephemeral: true });
  }
  let endsAt;
  try { endsAt = engine.parseDuration(durationText); }
  catch (error) { return interaction.reply({ content: '❌ ' + error.message, ephemeral: true }); }

  const channel = interaction.channel;
  if (!channel?.isTextBased() || !channel.permissionsFor(interaction.guild.members.me)?.has([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages,
  ])) {
    return interaction.reply({ content: '❌ I cannot publish a giveaway in this channel. Check my View Channel and Send Messages permissions.', ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });
  let giveaway = null;
  let publicMessage = null;
  try {
    giveaway = await db.createGiveaway({
      guildId: interaction.guildId,
      channelId: channel.id,
      hostId: interaction.user.id,
      prize,
      winnerCount,
      endsAt,
      entryMode,
      createdBy: interaction.user.id,
      settings: { announcementTemplate: null, winnerDmTemplate: null, endingTemplate: null, ...eligibility },
    });
    try {
      publicMessage = await channel.send(publicGiveawayPayload(giveaway));
      await db.setGiveawayMessage(giveaway.id, publicMessage.id);
    } catch (publishError) {
      if (publicMessage) await publicMessage.delete().catch(() => {});
      await db.cancelGiveaway(giveaway.id, interaction.guildId, interaction.user.id).catch(cancelError => {
        console.error('[Giveaways] Failed to cancel unpublished giveaway #' + giveaway.id + ':', cancelError);
      });
      throw publishError;
    }

    await db.recordAudit(giveaway.id, interaction.guildId, interaction.user.id, 'created', {
      prize, winnerCount, endsAt: endsAt.toISOString(), channelId: channel.id,
    }).catch(error => console.error('[Giveaways] Creation audit failed for #' + giveaway.id + ':', error));
    await interaction.editReply('✅ Giveaway **#' + giveaway.id + '** has been published in <#' + channel.id + '>.');
  } catch (error) {
    console.error('[Giveaways] Creation failed:', error);
    await interaction.editReply(giveaway && publicMessage
      ? '⚠️ Giveaway **#' + giveaway.id + '** was published, but a follow-up database operation failed. Staff should inspect it before relying on its controls.'
      : '❌ I could not publish the giveaway. The unpublished database record was cancelled where possible.');
  }
}

async function handleEntry(interaction, giveawayId) {
  if (!interaction.inGuild()) return interaction.reply({ content: '❌ Giveaways can only be entered inside the server.', ephemeral: true });
  const giveaway = await db.getGiveaway(giveawayId, interaction.guildId);
  if (!giveaway || giveaway.status !== 'active' || new Date(giveaway.ends_at).getTime() <= Date.now()) {
    return interaction.reply({ content: '❌ This giveaway is no longer accepting entries.', ephemeral: true });
  }
  if (interaction.user.bot) return interaction.reply({ content: 'Bots cannot enter giveaways.', ephemeral: true });
  const settings = giveaway.settings || {};
  const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  if (!member) return interaction.reply({ content: '❌ I could not verify your membership.', ephemeral: true });
  const requiredRoles = Array.isArray(settings.requiredRoles) ? settings.requiredRoles : [];
  const missingRoles = requiredRoles.filter(roleId => !member.roles.cache.has(roleId));
  if (missingRoles.length) return interaction.reply({ content: '❌ You do not meet this giveaway’s required-role eligibility.', ephemeral: true });
  const requiredBoosts = Number(settings.requiredBoosts) || 0;
  const serverBoostCount = Number(interaction.guild.premiumSubscriptionCount) || 0;
  if (serverBoostCount < requiredBoosts) {
    return interaction.reply({ content: '❌ This giveaway requires the server to have at least ' + requiredBoosts + ' boosts.', ephemeral: true });
  }
  const dailyMessages = Number(settings.dailyMessages) || 0;
  if (dailyMessages > 0) {
    const activity = await sql.query(`
      SELECT COUNT(*)::int AS count FROM nrr_message_activity
      WHERE guild_id = $1 AND user_id = $2 AND created_at >= NOW() - INTERVAL '24 hours'
    `, [config.guildId, interaction.user.id]);
    if (Number(activity.rows[0]?.count || 0) < dailyMessages) {
      return interaction.reply({ content: '❌ You have not reached the required daily message activity in the NRR Main Server.', ephemeral: true });
    }
  }
  const extraEntries = Math.max(1, Math.min(10000, Number(settings.extraEntries) || 1));
  const saved = await db.addEntry(giveawayId, interaction.guildId, interaction.user.id, extraEntries);
  if (!saved) return interaction.reply({ content: '❌ This giveaway has just closed. Please try again if you believe this is an error.', ephemeral: true });
  return interaction.reply({ content: '🎉 Your entry has been recorded for **' + giveaway.prize + '**!', ephemeral: true });
}

async function endGiveaway(client, id, force = false) {
  const claimed = await db.claimEnding(id, force);
  const giveaway = claimed || await db.claimStaleEnding(id);
  if (!giveaway) return false;
  try {
    const entries = await db.getEntries(id);
    let winnerIds = Array.isArray(giveaway.settings?.pendingWinnerIds)
      ? giveaway.settings.pendingWinnerIds
      : null;

    if (!winnerIds) {
      winnerIds = engine.chooseWinners(entries, giveaway.winner_count, giveaway.entry_mode);
      const saved = await db.setPendingWinners(id, winnerIds);
      if (!saved) throw new Error('Could not persist the selected winners before publishing the result.');
    }

    const channel = await client.channels.fetch(giveaway.channel_id).catch(() => null);
    const message = await channel?.messages.fetch(giveaway.message_id).catch(() => null);
    const winnerText = winnerIds.length ? winnerIds.map(userId => '<@' + userId + '>').join(', ') : 'No eligible entries';
    const endedPanel = new ContainerBuilder().setAccentColor(0x3c3c3d)
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('## 🏁 GIVEAWAY ENDED'))
      .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(
        '**Prize**\\n# ' + giveaway.prize +
        '\\n\\n**Winner(s):** ' + winnerText +
        '\\n**Participants:** ' + entries.length
      ))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('-# NR:R Giveaways'));

    // Keep the database in "ending" until the public result is successfully
    // updated. A failed Discord edit can then retry with the same persisted winners.
    if (message) {
      await message.edit({
        components: [endedPanel],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
      });
    } else {
      console.warn('[Giveaways] Public message unavailable for #' + id + '; completing the stored result anyway.');
    }

    const completed = await db.completeGiveaway(id, winnerIds);
    if (!completed) throw new Error('Giveaway result could not be committed after publication.');

    for (const userId of winnerIds) {
      const user = await client.users.fetch(userId).catch(() => null);
      if (user) await user.send('🎉 Congratulations! You won **' + giveaway.prize + '** in an NRR giveaway.').catch(() => {});
    }
    await db.recordAudit(id, giveaway.guild_id, null, 'ended', { winnerIds, participantCount: entries.length });
    return true;
  } catch (error) {
    console.error('[Giveaways] Ending failed for #' + id + ':', error);
    throw error;
  }
}

async function finishDueGiveaways(client) {
  const due = await sql.query(
    "SELECT id FROM nrr_giveaways WHERE (status = 'active' AND ends_at <= NOW()) OR status = 'ending' ORDER BY ends_at ASC LIMIT 25"
  );
  for (const row of due.rows) await endGiveaway(client, row.id, false).catch(error => console.error('[Giveaways] Scheduled ending failed:', error));
}

function startScheduler(client) {
  finishDueGiveaways(client).catch(error => console.error('[Giveaways] Startup recovery failed:', error));
  return setInterval(() => finishDueGiveaways(client).catch(error => console.error('[Giveaways] Scheduler tick failed:', error)), 15000);
}

async function handleInteraction(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'giveaway') {
    if (!interaction.inGuild() || !(await requireAdmin(interaction))) return;
    return render(interaction, 'home');
  }
  if (interaction.isModalSubmit() && interaction.customId === PREFIX + 'create_submit') return createFromModal(interaction);
  if (interaction.isButton() && interaction.customId.startsWith(PREFIX)) {
    if (interaction.customId.startsWith(PREFIX + 'enter:')) {
      return handleEntry(interaction, interaction.customId.slice((PREFIX + 'enter:').length));
    }
    if (!(await requireAdmin(interaction))) return;
    const action = interaction.customId.slice(PREFIX.length);
    if (action === 'create_modal') return openCreateModal(interaction);
    if (['home', 'active', 'history', 'create'].includes(action)) return render(interaction, action, true);
  }
  return false;
}

module.exports = { command, handleInteraction, startScheduler };
