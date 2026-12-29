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
  StringSelectMenuBuilder,
  ChannelSelectMenuBuilder,
  RoleSelectMenuBuilder,
  SectionBuilder,
  FileUploadBuilder,
  LabelBuilder,
  AttachmentBuilder,
  ChannelType,
  ModalBuilder,
  MediaGalleryBuilder,
  MediaGalleryItemBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const db = require('./database');
const sql = require('../db');
const engine = require('./engine');
const eligibility = require('./eligibility');
const { config } = require('../config');
const emojis = require('./emojis');
const creation = require('./creation');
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
      new ButtonBuilder().setCustomId(PREFIX + 'create:start').setLabel('Create Giveaway').setEmoji(emoji('gift')).setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(PREFIX + 'active').setLabel('Active Giveaways').setEmoji(emoji('ticket')).setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(PREFIX + 'history').setLabel('History').setEmoji(emoji('people')).setStyle(ButtonStyle.Secondary),
    ));
  } else if (page === 'create') {
    panel.addTextDisplayComponents(new TextDisplayBuilder().setContent(
      '**Configure the giveaway**\nSet the prize, duration, winner count, and entry mode here. After publishing, every additional setting has its own editor in the management panel.\n\n**Entry modes:** Weighted gives eligible members their configured number of entries; Unique gives each eligible member one chance.'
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
      panel.addTextDisplayComponents(new TextDisplayBuilder().setContent(body.slice(0, 3000)));
      for (const row of rows.slice(0, 4)) {
        panel.addActionRowComponents(new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(PREFIX + 'detail:' + row.id).setLabel('Manage #' + row.id).setEmoji(emoji('edit')).setStyle(ButtonStyle.Primary)
        ));
      }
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
  );
  return interaction.showModal(modal);
}

function publicGiveawayPayload(giveaway) {
  const end = Math.floor(new Date(giveaway.ends_at).getTime() / 1000);
  const settings = giveaway.settings || {};
  const color = /^#[0-9a-fA-F]{6}$/.test(settings.color || '')
    ? parseInt(settings.color.slice(1), 16)
    : 0xf28c28;
  const template = settings.announcementTemplate ||
    '**Prize**\n# {prize}\n\n**Host:** {host}\n**Winners:** {winners}\n**Ends:** {ends}\n\nClick below to enter!';
  const description = String(template)
    .replaceAll('{prize}', giveaway.prize)
    .replaceAll('{host}', '<@' + giveaway.host_id + '>')
    .replaceAll('{winners}', String(giveaway.winner_count))
    .replaceAll('{ends}', '<t:' + end + ':R>');
  const panel = new ContainerBuilder().setAccentColor(color)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## 🎉 GIVEAWAY'))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(description))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(PREFIX + 'enter:' + giveaway.id).setLabel('Enter Giveaway').setEmoji(emoji('ticket')).setStyle(ButtonStyle.Success)
    ))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('-# NR:R Giveaways'));
  const components = [panel];
  if (typeof settings.imageUrl === 'string' && /^https:\/\//i.test(settings.imageUrl)) {
    const gallery = new MediaGalleryBuilder().addItems(
      new MediaGalleryItemBuilder().setURL(settings.imageUrl).setDescription('Giveaway prize image')
    );
    components.splice(1, 0, gallery);
  }
  return { components, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } };
}

async function createFromModal(interaction) {
  if (!interaction.inGuild() || !(await requireAdmin(interaction))) return;
  const prize = interaction.fields.getTextInputValue('prize').trim();
  const durationText = interaction.fields.getTextInputValue('duration').trim();
  const winnersText = interaction.fields.getTextInputValue('winners').trim();
  const entryMode = interaction.fields.getTextInputValue('entry_mode').trim().toLowerCase();
  const eligibility = { requiredRoles: [], requiredBoosts: 0, dailyMessages: 0, extraEntries: 1, winnerRoleIds: [] };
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
    const participants = await db.listEntries(giveaway.id, 100);
    await interaction.editReply({
      content: '✅ Giveaway **#' + giveaway.id + '** has been published in <#' + channel.id + '>. You can configure the remaining settings below.',
      components: [detailContainer(giveaway, participants)],
      flags: MessageFlags.IsComponentsV2,
    });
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
  const needsActivityCheck = dailyMessages > 0;
  if (needsActivityCheck) await interaction.deferReply({ ephemeral: true });
  if (dailyMessages > 0) {
    let eligible = false;
    try {
      eligible = await eligibility.meetsDailyMessageRequirement(
        sql.query.bind(sql), config.guildId, interaction.user.id, dailyMessages
      );
    } catch (error) {
      console.error('[Giveaways] Daily-message eligibility query failed:', {
        guildId: config.guildId, userId: interaction.user.id,
        code: error?.code, message: error?.message,
      });
      return interaction.editReply({ content: '❌ Daily-message eligibility is temporarily unavailable. Please contact staff and try again later.' });
    }
    if (!eligible) {
      return interaction.editReply({ content: '❌ You have not reached the required daily message activity in the NRR Main Server.' });
    }
  }
  const extraEntries = Math.max(1, Math.min(10000, Number(settings.extraEntries) || 1));
  const saved = await db.addEntry(giveawayId, interaction.guildId, interaction.user.id, extraEntries);
  if (!saved) return interaction.reply({ content: '❌ This giveaway has just closed. Please try again if you believe this is an error.', ephemeral: true });
  const success = { content: '🎉 Your entry has been recorded for **' + giveaway.prize + '**!' };
  return needsActivityCheck ? interaction.editReply(success) : interaction.reply({ ...success, ephemeral: true });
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
        '**Prize**\n# ' + giveaway.prize +
        '\n\n**Winner(s):** ' + winnerText +
        '\n**Participants:** ' + entries.length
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

    await applyWinnerRewards(client, giveaway, winnerIds);
    await db.recordAudit(id, giveaway.guild_id, null, 'ended', { winnerIds, participantCount: entries.length });
    return true;
  } catch (error) {
    console.error('[Giveaways] Ending failed for #' + id + ':', error);
    throw error;
  }
}

async function applyWinnerRewards(client, giveaway, winnerIds, previousWinnerIds = []) {
  const guild = await client.guilds.fetch(giveaway.guild_id).catch(() => null);
  const roleIds = Array.isArray(giveaway.settings?.winnerRoleIds) ? giveaway.settings.winnerRoleIds : [];
  const currentWinners = new Set(winnerIds.map(String));
  if (guild && roleIds.length) {
    for (const userId of [...new Set(previousWinnerIds.map(String))]) {
      if (currentWinners.has(userId)) continue;
      const member = await guild.members.fetch(userId).catch(() => null);
      if (!member) continue;
      for (const roleId of roleIds) {
        await member.roles.remove(roleId, 'NR:R giveaway winner rerolled').catch(error => {
          console.error('[Giveaways] Could not remove previous winner role ' + roleId + ' from ' + userId + ':', error);
        });
      }
    }
  }
  for (const userId of winnerIds) {
    if (guild && roleIds.length) {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (member) {
        for (const roleId of roleIds) {
          await member.roles.add(roleId, 'NR:R giveaway winner reward').catch(error => {
            console.error('[Giveaways] Could not assign winner role ' + roleId + ' to ' + userId + ':', error);
          });
        }
      }
    }
    const user = await client.users.fetch(userId).catch(() => null);
    if (user) {
      const template = giveaway.settings?.winnerDmTemplate || '🎉 Congratulations! You won **{prize}** in an NRR giveaway!';
      const message = String(template).replaceAll('{prize}', giveaway.prize).replaceAll('{winner}', '<@' + userId + '>');
      await user.send({ content: message, allowedMentions: { parse: [] } }).catch(() => {});
    }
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


function detailContainer(giveaway, entries = []) {
  const panel = new ContainerBuilder().setAccentColor(0x3c3c3d)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## 🎁 Giveaway #' + giveaway.id))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      '**Prize:** ' + giveaway.prize +
      '\n**Status:** ' + giveaway.status +
      '\n**Host:** <@' + giveaway.host_id + '>' +
      '\n**Channel:** <#' + giveaway.channel_id + '>' +
      '\n**Winners:** ' + giveaway.winner_count +
      '\n**Entry mode:** ' + giveaway.entry_mode +
      '\n**Ends:** <t:' + Math.floor(new Date(giveaway.ends_at).getTime() / 1000) + ':F>' +
      '\n**Participants:** ' + entries.length +
      '\n**Selected winners:** ' + ((giveaway.winners || []).length ? giveaway.winners.map(id => '<@' + id + '>').join(', ') : 'Not selected')
    ))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));
  panel.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'edit:' + giveaway.id).setLabel('Edit Settings').setEmoji(emoji('edit')).setStyle(ButtonStyle.Primary).setDisabled(giveaway.status !== 'active'),
    new ButtonBuilder().setCustomId(PREFIX + 'participants:' + giveaway.id).setLabel('Participants').setEmoji(emoji('people')).setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(PREFIX + 'end:' + giveaway.id).setLabel('End Now').setEmoji(emoji('stop')).setStyle(ButtonStyle.Danger).setDisabled(giveaway.status !== 'active'),
    new ButtonBuilder().setCustomId(PREFIX + 'reroll:' + giveaway.id).setLabel('Reroll').setEmoji(emoji('refresh')).setStyle(ButtonStyle.Success).setDisabled(giveaway.status !== 'ended')
  ));
  panel.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'reroll_include_previous:' + giveaway.id).setLabel('Reroll incl. previous').setStyle(ButtonStyle.Secondary).setDisabled(giveaway.status !== 'ended'),
    new ButtonBuilder().setCustomId(PREFIX + 'active').setLabel('Back to Active').setEmoji(emoji('back')).setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(PREFIX + 'home').setLabel('Home').setEmoji(emoji('home')).setStyle(ButtonStyle.Secondary)
  ));
  panel.addTextDisplayComponents(new TextDisplayBuilder().setContent('-# NR:R Community · Giveaway Management'));
  return panel;
}

async function renderDetail(interaction, id, update = true) {
  const giveaway = await db.getGiveaway(id, interaction.guildId);
  if (!giveaway) {
    const payload = { content: '❌ Giveaway not found in this server.', ephemeral: true };
    return update ? interaction.update(payload) : interaction.reply(payload);
  }
  const entries = await db.listEntries(id, 100);
  const payload = { components: [detailContainer(giveaway, entries)], flags: MessageFlags.IsComponentsV2 };
  return update ? interaction.update(payload) : interaction.reply({ ...payload, flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2 });
}

const SETTING_DEFINITIONS = {
  prize: { label: 'Prize', type: 'text', max: 100 },
  winner_count: { label: 'Winner count', type: 'number', min: 1, max: 100 },
  duration: { label: 'Duration from now', type: 'duration', max: 20 },
  entry_mode: { label: 'Entry mode (weighted or unique)', type: 'mode', max: 10 },
  channel_id: { label: 'Announcement channel ID', type: 'snowflake', max: 22 },
  host_id: { label: 'Host user ID', type: 'snowflake', max: 22 },
  requiredRoles: { label: 'Required role IDs (comma-separated)', type: 'roles', max: 1000 },
  requiredBoosts: { label: 'Minimum server boost count', type: 'number', min: 0, max: 100 },
  dailyMessages: { label: 'Required NRR Main Server messages / 24h', type: 'number', min: 0, max: 100000 },
  extraEntries: { label: 'Weighted entry count', type: 'number', min: 1, max: 10000 },
  winnerRoleIds: { label: 'Winner role IDs (comma-separated)', type: 'roles', max: 1000 },
  announcementTemplate: { label: 'Giveaway announcement text', type: 'text', max: 1000 },
  winnerDmTemplate: { label: 'Winner DM text', type: 'text', max: 1000 },
  imageUrl: { label: 'Prize image upload', type: 'url', max: 500 },
  color: { label: 'Accent color (hex, e.g. #5865F2)', type: 'color', max: 7 },
};

function settingValue(giveaway, key) {
  if (key === 'duration') return '';
  if (Object.prototype.hasOwnProperty.call(giveaway, key)) return String(giveaway[key] ?? '');
  const value = giveaway.settings?.[key];
  if (key === 'requiredRoles' || key === 'winnerRoleIds') return Array.isArray(value) ? value.join(',') : '';
  return value === undefined || value === null ? '' : String(value);
}

async function openSettingModal(interaction, id, key) {
  const giveaway = await db.getGiveaway(id, interaction.guildId);
  const definition = SETTING_DEFINITIONS[key];
  if (!giveaway || giveaway.status !== 'active' || !definition) {
    return interaction.reply({ content: '❌ This setting cannot be edited now.', ephemeral: true });
  }
  if (key === 'channel_id' || key === 'requiredRoles' || key === 'winnerRoleIds') {
    const panel = new ContainerBuilder().setAccentColor(0x3c3c3d)
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Select ' + definition.label))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('Use the Discord selector below, then return to the settings page.'));
    if (key === 'channel_id') panel.addActionRowComponents(new ActionRowBuilder().addComponents(
      new ChannelSelectMenuBuilder().setCustomId(PREFIX + 'native_setting:' + id + ':' + key)
        .setPlaceholder('Select announcement channel').setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setMinValues(1).setMaxValues(1)
    ));
    else panel.addActionRowComponents(new ActionRowBuilder().addComponents(
      new RoleSelectMenuBuilder().setCustomId(PREFIX + 'native_setting:' + id + ':' + key)
        .setPlaceholder('Select roles').setMinValues(0).setMaxValues(10)
    ));
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(PREFIX + 'edit:' + id).setLabel('Back').setEmoji(emoji('back')).setStyle(ButtonStyle.Secondary)
    ));
    return interaction.update({ components: [panel], flags: MessageFlags.IsComponentsV2 });
  }
  if (key === 'imageUrl') return openImageSettingModal(interaction, id);
  const modal = new ModalBuilder().setCustomId(PREFIX + 'setting_submit:' + id + ':' + key)
    .setTitle(('Edit ' + definition.label).slice(0, 45));
  const placeholders = key === 'announcementTemplate' ? 'Placeholders: {prize}, {host}, {winners}, {ends}'
    : key === 'winnerDmTemplate' ? 'Placeholders: {prize}, {winner}' : '';
  const input = new TextInputBuilder().setCustomId('value').setLabel(definition.label.slice(0, 45))
    .setStyle(definition.max > 100 ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setMaxLength(definition.max).setRequired(!['announcementTemplate','winnerDmTemplate','requiredRoles','winnerRoleIds','imageUrl'].includes(key));
  if (placeholders) input.setPlaceholder(placeholders);
  const currentValue = settingValue(giveaway, key).slice(0, definition.max);
  if (currentValue) input.setValue(currentValue);
  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return interaction.showModal(modal);
}


async function openImageSettingModal(interaction, id) {
  const modal = new ModalBuilder().setCustomId(PREFIX + 'setting_image_submit:' + id).setTitle('Upload giveaway image');
  modal.addLabelComponents(new LabelBuilder()
    .setLabel('Prize image')
    .setDescription('Upload an image. If the upload fails, the backup URL below will be used.')
    .setFileUploadComponent(new FileUploadBuilder().setCustomId('image').setMinValues(0).setMaxValues(1).setRequired(false))
  );
  modal.addComponents(new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId('backup_url').setLabel('Backup image URL (optional)')
      .setStyle(TextInputStyle.Short).setPlaceholder('https://example.com/image.png')
      .setMaxLength(1000).setRequired(false)
  ));
  return interaction.showModal(modal);
}
async function saveNativeSetting(interaction, id, key, values) {
  const giveaway = await db.getGiveaway(id, interaction.guildId);
  if (!giveaway || giveaway.status !== 'active') return interaction.reply({ content: '❌ This giveaway is no longer editable.', ephemeral: true });
  if (key === 'channel_id') {
    const channelId = values[0];
    const next = await interaction.guild.channels.fetch(channelId).catch(() => null);
    if (!next?.isTextBased() || !next.permissionsFor(interaction.guild.members.me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
      return interaction.reply({ content: '❌ I cannot publish in that channel.', ephemeral: true });
    }
    const oldChannel = await interaction.client.channels.fetch(giveaway.channel_id).catch(() => null);
    const oldMessage = await oldChannel?.messages.fetch(giveaway.message_id).catch(() => null);
    const updated = await db.updateGiveaway(id, interaction.guildId, { channel_id: channelId });
    if (!updated) return interaction.reply({ content: '❌ The channel could not be updated.', ephemeral: true });
    try {
      const message = await next.send(publicGiveawayPayload(updated));
      await db.setGiveawayMessage(id, message.id);
      if (oldMessage) await oldMessage.delete().catch(() => {});
    } catch (error) {
      await db.updateGiveaway(id, interaction.guildId, { channel_id: giveaway.channel_id });
      console.error('[Giveaways] Channel selector publish failed:', error);
      return interaction.reply({ content: '❌ I could not move the giveaway post. The original channel was restored.', ephemeral: true });
    }
  } else {
    const value = values;
    const updated = await db.updateGiveaway(id, interaction.guildId, { settings: { ...(giveaway.settings || {}), [key]: value } });
    if (!updated) return interaction.reply({ content: '❌ The roles could not be saved.', ephemeral: true });
  }
  await db.recordAudit(id, interaction.guildId, interaction.user.id, 'setting_updated', { key, value: values });
  return showSettingMenu(interaction, id);
}
async function saveUploadedImage(interaction, id) {
  const giveaway = await db.getGiveaway(id, interaction.guildId);
  if (!giveaway || giveaway.status !== 'active') return interaction.reply({ content: '❌ This giveaway is no longer editable.', ephemeral: true });
  const attachment = interaction.fields.getUploadedFiles('image')?.first();
  const backupUrl = interaction.fields.getTextInputValue('backup_url').trim();
  const validBackupUrl = (() => {
    if (!backupUrl) return null;
    try { const url = new URL(backupUrl); return url.protocol === 'https:' ? url.toString() : null; }
    catch { return null; }
  })();
  if (backupUrl && !validBackupUrl) return interaction.reply({ content: '❌ The backup image URL must be a valid HTTPS URL.', ephemeral: true });
  if (!attachment?.url && !validBackupUrl) return interaction.reply({ content: '❌ Upload an image or provide a backup image URL.', ephemeral: true });
  await interaction.deferReply({ ephemeral: true });
  try {
    let imageUrl = validBackupUrl;
    let uploaded = false;
    if (attachment?.url) {
      try {
        const response = await fetch(attachment.url);
        if (!response.ok) throw new Error('Discord upload could not be downloaded (' + response.status + ').');
        const contentType = response.headers.get('content-type') || attachment.contentType || '';
        if (!contentType.startsWith('image/')) throw new Error('The uploaded file is not an image.');
        const buffer = Buffer.from(await response.arrayBuffer());
        if (!buffer.length || buffer.length > 20 * 1024 * 1024) throw new Error('The image must be smaller than 20 MB.');
        const filename = String(attachment.name || 'giveaway-image.png').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 90);
        const channel = await interaction.client.channels.fetch(giveaway.channel_id).catch(() => null);
        const message = await channel?.messages.fetch(giveaway.message_id).catch(() => null);
        if (!message) throw new Error('The public giveaway post could not be found.');
        const temporary = { ...giveaway, settings: { ...(giveaway.settings || {}), imageUrl: 'attachment://' + filename } };
        await message.edit({ ...publicGiveawayPayload(temporary), files: [new AttachmentBuilder(buffer, { name: filename })] });
        const refreshed = await message.fetch();
        const hosted = refreshed.attachments.find(file => file.name === filename);
        if (!hosted?.url) throw new Error('Discord did not return the uploaded image attachment.');
        imageUrl = hosted.url;
        uploaded = true;
      } catch (uploadError) {
        if (!validBackupUrl) throw uploadError;
        console.warn('[Giveaways] Discord image upload failed; using optional backup URL for #' + id + ':', uploadError.message);
      }
    }
    const channel = await interaction.client.channels.fetch(giveaway.channel_id).catch(() => null);
    const message = await channel?.messages.fetch(giveaway.message_id).catch(() => null);
    if (!message) throw new Error('The public giveaway post could not be found.');
    if (!uploaded) await message.edit(publicGiveawayPayload({ ...giveaway, settings: { ...(giveaway.settings || {}), imageUrl } }));
    const updated = await db.updateGiveaway(id, interaction.guildId, { settings: { ...(giveaway.settings || {}), imageUrl } });
    if (!updated) throw new Error('The image was posted, but its URL could not be saved to the giveaway.');
    await db.recordAudit(id, interaction.guildId, interaction.user.id, 'setting_updated', { key: 'imageUrl', uploaded, backupUrlUsed: !uploaded });
    return interaction.editReply({ content: uploaded ? '✅ Giveaway image uploaded and saved.' : '✅ Backup image URL saved and displayed.' });
  } catch (error) {
    console.error('[Giveaways] Image upload failed for #' + id + ':', error);
    return interaction.editReply({ content: '❌ Image upload failed: ' + (error.message || 'Unknown error') });
  }
}

async function saveSetting(interaction, id, key) {
  const giveaway = await db.getGiveaway(id, interaction.guildId);
  const definition = SETTING_DEFINITIONS[key];
  if (!giveaway || giveaway.status !== 'active' || !definition) {
    return interaction.reply({ content: '❌ This giveaway is no longer editable.', ephemeral: true });
  }
  const raw = interaction.fields.getTextInputValue('value').trim();
  let value = raw;
  try {
    if (definition.type === 'number') {
      value = Number(raw);
      if (!Number.isInteger(value) || value < definition.min || value > definition.max) throw new Error();
    } else if (definition.type === 'duration') {
      value = engine.parseDuration(raw);
    } else if (definition.type === 'mode') {
      value = raw.toLowerCase();
      if (!['weighted', 'unique'].includes(value)) throw new Error();
    } else if (definition.type === 'snowflake') {
      if (!/^\d{17,22}$/.test(raw)) throw new Error();
    } else if (definition.type === 'roles') {
      value = raw ? [...new Set(raw.split(/[\s,]+/).filter(Boolean))] : [];
      if (value.some(id => !/^\d{17,22}$/.test(id))) throw new Error();
    } else if (definition.type === 'url') {
      if (raw) { const url = new URL(raw); if (url.protocol !== 'https:') throw new Error(); }
    } else if (definition.type === 'color') {
      if (!/^#[0-9a-fA-F]{6}$/.test(raw)) throw new Error();
    } else if (!raw && key === 'prize') throw new Error();
  } catch {
    return interaction.reply({ content: '❌ That value is invalid. Please check the format and allowed range, then try again.', ephemeral: true });
  }

  const patch = {};
  if (['prize','winner_count','entry_mode','channel_id','host_id'].includes(key)) patch[key] = value;
  else if (key === 'duration') patch.ends_at = value;
  else patch.settings = { ...(giveaway.settings || {}), [key]: value };
  const updated = await db.updateGiveaway(id, interaction.guildId, patch);
  if (!updated) return interaction.reply({ content: '❌ The giveaway could not be updated.', ephemeral: true });

  if (['prize','winner_count','channel_id','host_id','duration','announcementTemplate','imageUrl','color'].includes(key)) {
    const oldChannel = await interaction.client.channels.fetch(giveaway.channel_id).catch(() => null);
    const oldMessage = await oldChannel?.messages.fetch(giveaway.message_id).catch(() => null);
    if (key === 'channel_id' && updated.channel_id !== giveaway.channel_id) {
      const newChannel = await interaction.client.channels.fetch(updated.channel_id).catch(() => null);
      if (!newChannel?.isTextBased() || newChannel.guildId !== interaction.guildId ||
          !newChannel.permissionsFor(interaction.guild.members.me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
        await db.updateGiveaway(id, interaction.guildId, { channel_id: giveaway.channel_id });
        return interaction.reply({ content: '❌ I cannot publish in that channel. The original channel was restored.', ephemeral: true });
      }
      let newMessage;
      try {
        newMessage = await newChannel.send(publicGiveawayPayload(updated));
        await db.setGiveawayMessage(id, newMessage.id);
      } catch (moveError) {
        if (newMessage) await newMessage.delete().catch(() => {});
        await db.updateGiveaway(id, interaction.guildId, { channel_id: giveaway.channel_id });
        console.error('[Giveaways] Channel move failed for #' + id + ':', moveError);
        return interaction.reply({ content: '❌ The giveaway could not be moved. Its original channel was restored.', ephemeral: true });
      }
      if (oldMessage) await oldMessage.delete().catch(() => {});
    } else if (oldMessage) {
      await oldMessage.edit(publicGiveawayPayload(updated));
    }
  }
  await db.recordAudit(id, interaction.guildId, interaction.user.id, 'setting_updated', { key, value: key === 'duration' ? value.toISOString() : value });
  return interaction.reply({ content: '✅ Updated **' + definition.label + '** for giveaway #' + id + '.', ephemeral: true });
}

async function showSettingMenu(interaction, id, selectedGroup = 'basics') {
  const giveaway = await db.getGiveaway(id, interaction.guildId);
  if (!giveaway || giveaway.status !== 'active') return interaction.reply({ content: '❌ This giveaway is no longer editable.', ephemeral: true });
  const panel = new ContainerBuilder().setAccentColor(0x3c3c3d)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## ⚙️ Edit Giveaway #' + id))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('Choose a setting to edit. Channels and roles use Discord selectors; message templates support the placeholders shown in their editor.'));

  const groups = [
    {
      key: 'basics', title: 'BASICS',
      keys: ['prize','winner_count','duration','entry_mode','channel_id','host_id'],
      labels: ['Prize','Winners','Duration','Entry mode','Channel','Host'],
      icons: ['gift','trophy','clock','ticket','channel','user'],
    },
    {
      key: 'eligibility', title: 'ELIGIBILITY',
      keys: ['requiredRoles','requiredBoosts','dailyMessages','extraEntries'],
      labels: ['Required roles','Server boosts','Daily messages','Extra entries'],
      icons: ['eligibility','eligibility','message','sliders'],
    },
    {
      key: 'rewards', title: 'REWARDS & MESSAGES',
      keys: ['winnerRoleIds','announcementTemplate','winnerDmTemplate'],
      labels: ['Winner roles','Create message','Winner DM'],
      icons: ['trophy','message','message'],
    },
    {
      key: 'appearance', title: 'APPEARANCE',
      keys: ['imageUrl','color'],
      labels: ['Prize image upload','Color'],
      icons: ['palette','palette'],
    },
  ];

  const selected = groups.find(group => group.key === selectedGroup) || groups[0];
  panel.addActionRowComponents(new ActionRowBuilder().addComponents(
    ...groups.map(group => new ButtonBuilder()
      .setCustomId(PREFIX + 'editgroup:' + id + ':' + group.key)
      .setLabel(group.title).setStyle(group.key === selected.key ? ButtonStyle.Primary : ButtonStyle.Secondary))
  ));
  panel.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
  for (let j = 0; j < selected.keys.length; j++) {
    const key = selected.keys[j];
    panel.addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('**' + selected.labels[j] + '**'))
      .setButtonAccessory(new ButtonBuilder()
        .setCustomId(PREFIX + 'setting:' + id + ':' + key)
        .setEmoji(emoji(selected.icons[j]))
        .setStyle(ButtonStyle.Secondary)));
  }
  panel.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'detail:' + id).setLabel('Back').setEmoji(emoji('back')).setStyle(ButtonStyle.Secondary)
  ));
  return interaction.update({ components: [panel], flags: MessageFlags.IsComponentsV2 });
}

async function rerollGiveaway(interaction, id, includePrevious = false) {
  const giveaway = await db.getGiveaway(id, interaction.guildId);
  if (!giveaway || giveaway.status !== 'ended') return interaction.reply({ content: '❌ Only completed giveaways can be rerolled.', ephemeral: true });
  const entries = await db.getEntries(id);
  let winners = !includePrevious && Array.isArray(giveaway.settings?.pendingRerollIds)
    ? giveaway.settings.pendingRerollIds
    : null;
  if (!winners) {
    const excluded = includePrevious ? [] : [...new Set([
      ...(giveaway.winners || []),
      ...(Array.isArray(giveaway.settings?.rerollHistory) ? giveaway.settings.rerollHistory : []),
    ].map(String))];
    winners = engine.chooseWinners(entries, giveaway.winner_count, giveaway.entry_mode, excluded);
    if (!winners.length) return interaction.reply({ content: '❌ No eligible participants remain after applying the selected reroll rule.', ephemeral: true });
    const staged = await db.stageReroll(id, interaction.guildId, winners, excluded);
    if (!staged) return interaction.reply({ content: '❌ The reroll could not be prepared.', ephemeral: true });
  }
  const channel = await interaction.client.channels.fetch(giveaway.channel_id).catch(() => null);
  const message = await channel?.messages.fetch(giveaway.message_id).catch(() => null);
  if (!message) return interaction.reply({ content: '❌ The public giveaway post is unavailable. The selected reroll is saved and can be retried after the post is restored.', ephemeral: true });
  const panel = new ContainerBuilder().setAccentColor(0x3c3c3d)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## 🏁 GIVEAWAY ENDED'))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(
      '**Prize:** ' + giveaway.prize + '\n**Winner(s):** ' + winners.map(userId => '<@' + userId + '>').join(', ')
    ));
  try {
    await message.edit({ components: [panel], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
  } catch (error) {
    console.error('[Giveaways] Reroll public update failed for #' + id + ':', error);
    return interaction.reply({ content: '❌ Discord could not update the giveaway post. The selected reroll is saved for a safe retry.', ephemeral: true });
  }
  const updated = await db.setWinners(id, interaction.guildId, winners);
  if (!updated) return interaction.reply({ content: '❌ The public post was updated, but the database commit failed. Retry the reroll to finish syncing the saved selection.', ephemeral: true });
  await applyWinnerRewards(interaction.client, giveaway, winners, [
    ...(giveaway.winners || []),
    ...(Array.isArray(giveaway.settings?.rerollHistory) ? giveaway.settings.rerollHistory : []),
  ]);
  await db.recordAudit(id, interaction.guildId, interaction.user.id, 'rerolled', { previousWinners: giveaway.winners || [], winnerIds: winners });
  return interaction.reply({ content: '✅ New winner(s): ' + winners.map(userId => '<@' + userId + '>').join(', '), ephemeral: true, allowedMentions: { parse: [] } });
}

async function showParticipants(interaction, id) {
  const giveaway = await db.getGiveaway(id, interaction.guildId);
  if (!giveaway) return interaction.reply({ content: '❌ Giveaway not found.', ephemeral: true });
  const entries = await db.listEntries(id, 25);
  const panel = new ContainerBuilder().setAccentColor(0x3c3c3d)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## 👥 Participants · Giveaway #' + id))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(entries.length
      ? entries.map((entry,index) => (index+1)+'. <@'+entry.user_id+'> · '+entry.entry_count+' entr'+(entry.entry_count===1?'y':'ies')).join('\n')
      : 'No participants yet.'));
  if (entries.length && giveaway.status === 'active') {
    const picker = new StringSelectMenuBuilder()
      .setCustomId(PREFIX + 'participant_select:' + id)
      .setPlaceholder('Select a participant to remove')
      .setMinValues(1).setMaxValues(1)
      .addOptions(entries.map(entry => ({
        label: entry.user_id,
        value: entry.user_id,
        description: entry.entry_count + ' weighted entr' + (entry.entry_count === 1 ? 'y' : 'ies'),
      })));
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(picker));
  }
  panel.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'detail:' + id).setLabel('Back').setEmoji(emoji('back')).setStyle(ButtonStyle.Secondary)
  ));
  return interaction.update({ components: [panel], flags: MessageFlags.IsComponentsV2 });
}

async function openRemoveParticipantModal(interaction, id) {
  const modal = new ModalBuilder().setCustomId(PREFIX + 'remove_submit:' + id).setTitle('Remove Giveaway Participant');
  modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
    .setCustomId('user_id').setLabel('Participant user ID').setStyle(TextInputStyle.Short)
    .setPlaceholder('Discord user ID').setMaxLength(22).setRequired(true)));
  return interaction.showModal(modal);
}

async function confirmParticipantRemoval(interaction, id, userId) {
  const giveaway = await db.getGiveaway(id, interaction.guildId);
  if (!giveaway || giveaway.status !== 'active') {
    return interaction.update({ content: '❌ This giveaway is no longer active.', components: [], flags: MessageFlags.Ephemeral });
  }
  const panel = new ContainerBuilder().setAccentColor(0x3c3c3d)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('## Remove Participant?'))
    .addTextDisplayComponents(new TextDisplayBuilder().setContent('Remove <@' + userId + '> from giveaway #' + id + '? This cannot be undone.'))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(PREFIX + 'remove_confirm:' + id + ':' + userId).setLabel('Confirm Removal').setEmoji(emoji('trash')).setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(PREFIX + 'participants:' + id).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
    ));
  return interaction.update({ components: [panel], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
}

async function handleInteraction(interaction) {
  if (await creation.handleInteraction(interaction)) return true;
  if (interaction.isChannelSelectMenu() && interaction.customId.startsWith(PREFIX + 'native_setting:')) {
    if (!(await requireAdmin(interaction))) return;
    const [, id, key] = interaction.customId.slice((PREFIX + 'native_setting:').length).split(':');
    if (key !== 'channel_id') return interaction.reply({ content: '❌ Invalid selector.', ephemeral: true });
    return saveNativeSetting(interaction, id, key, interaction.values);
  }
  if (interaction.isRoleSelectMenu() && interaction.customId.startsWith(PREFIX + 'native_setting:')) {
    if (!(await requireAdmin(interaction))) return;
    const [, id, key] = interaction.customId.slice((PREFIX + 'native_setting:').length).split(':');
    if (!['requiredRoles','winnerRoleIds'].includes(key)) return interaction.reply({ content: '❌ Invalid selector.', ephemeral: true });
    return saveNativeSetting(interaction, id, key, interaction.values);
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith(PREFIX + 'setting_image_submit:')) {
    if (!(await requireAdmin(interaction))) return;
    const id = interaction.customId.slice((PREFIX + 'setting_image_submit:').length);
    return saveUploadedImage(interaction, id);
  }
  if (interaction.isChatInputCommand() && interaction.commandName === 'giveaway') {
    if (!interaction.inGuild() || !(await requireAdmin(interaction))) return;
    return render(interaction, 'home');
  }
  if (interaction.isModalSubmit() && interaction.customId === PREFIX + 'create_submit') return createFromModal(interaction);
  if (interaction.isModalSubmit() && interaction.customId.startsWith(PREFIX + 'setting_submit:')) {
    const [, id, key] = interaction.customId.slice((PREFIX + 'setting_submit:').length).match(/^(\d+):([A-Za-z]+)$/) || [];
    if (!id || !key) return interaction.reply({ content: '❌ Invalid setting request.', ephemeral: true });
    if (!(await requireAdmin(interaction))) return;
    return saveSetting(interaction, id, key);
  }
  if (interaction.isStringSelectMenu() && interaction.customId.startsWith(PREFIX + 'participant_select:')) {
    if (!(await requireAdmin(interaction))) return;
    const id = interaction.customId.slice((PREFIX + 'participant_select:').length);
    const userId = interaction.values[0];
    if (!/^\\d{1,20}$/.test(id) || !/^\\d{17,22}$/.test(userId)) return interaction.reply({ content: '❌ Invalid participant selection.', ephemeral: true });
    return confirmParticipantRemoval(interaction, id, userId);
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith(PREFIX + 'remove_submit:')) {
    if (!(await requireAdmin(interaction))) return;
    const id = interaction.customId.slice((PREFIX + 'remove_submit:').length);
    const userId = interaction.fields.getTextInputValue('user_id').trim();
    if (!/^\d{1,20}$/.test(id) || !/^\d{17,22}$/.test(userId)) return interaction.reply({ content: '❌ Invalid giveaway or user ID.', ephemeral: true });
    const giveaway = await db.getGiveaway(id, interaction.guildId);
    if (!giveaway) return interaction.reply({ content: '❌ Giveaway not found.', ephemeral: true });
    if (giveaway.status !== 'active') return interaction.reply({ content: '❌ Participants can only be removed while a giveaway is active.', ephemeral: true });
    const removed = await db.removeEntry(id, userId);
    if (!removed) return interaction.reply({ content: '❌ That user is not an entrant in this giveaway.', ephemeral: true });
    await db.recordAudit(id, interaction.guildId, interaction.user.id, 'participant_removed', { userId });
    return interaction.reply({ content: '✅ Removed <@' + userId + '> from giveaway #' + id + '.', ephemeral: true, allowedMentions: { parse: [] } });
  }
  if (interaction.isButton() && interaction.customId.startsWith(PREFIX)) {
    if (interaction.customId.startsWith(PREFIX + 'enter:')) {
      return handleEntry(interaction, interaction.customId.slice((PREFIX + 'enter:').length));
    }
    if (!(await requireAdmin(interaction))) return;
    const action = interaction.customId.slice(PREFIX.length);
    if (action === 'create_modal') return openCreateModal(interaction);
    const detailMatch = action.match(/^detail:(\d+)$/);
    if (detailMatch) return renderDetail(interaction, detailMatch[1], true);
    const editMatch = action.match(/^edit:(\d+)$/);
    if (editMatch) return showSettingMenu(interaction, editMatch[1]);
    const editGroupMatch = action.match(/^editgroup:(\d+):(basics|eligibility|rewards|appearance)$/);
    if (editGroupMatch) return showSettingMenu(interaction, editGroupMatch[1], editGroupMatch[2]);
    const settingMatch = action.match(/^setting:(\d+):([A-Za-z]+)$/);
    if (settingMatch) return openSettingModal(interaction, settingMatch[1], settingMatch[2]);
    const participantsMatch = action.match(/^participants:(\d+)$/);
    if (participantsMatch) return showParticipants(interaction, participantsMatch[1]);
    const removeMatch = action.match(/^remove_entry:(\d+)$/);
    if (removeMatch) return openRemoveParticipantModal(interaction, removeMatch[1]);
    const removeConfirmMatch = action.match(/^remove_confirm:(\d+):(\d{17,22})$/);
    if (removeConfirmMatch) {
      const giveaway = await db.getGiveaway(removeConfirmMatch[1], interaction.guildId);
      if (!giveaway || giveaway.status !== 'active') return interaction.reply({ content: '❌ This giveaway is no longer active.', ephemeral: true });
      const removed = await db.removeEntry(removeConfirmMatch[1], removeConfirmMatch[2]);
      if (!removed) return interaction.reply({ content: '❌ That participant was not found.', ephemeral: true });
      await db.recordAudit(removeConfirmMatch[1], interaction.guildId, interaction.user.id, 'participant_removed', { userId: removeConfirmMatch[2] });
      return showParticipants(interaction, removeConfirmMatch[1]);
    }
    const endMatch = action.match(/^end:(\d+)$/);
    if (endMatch) {
      await interaction.deferUpdate();
      const ended = await endGiveaway(interaction.client, endMatch[1], true);
      if (!ended) return interaction.followUp({ content: '❌ Giveaway could not be ended.', ephemeral: true });
      const completed = await db.getGiveaway(endMatch[1], interaction.guildId);
      const participants = await db.listEntries(endMatch[1], 100);
      return interaction.editReply({ components: [detailContainer(completed, participants)], flags: MessageFlags.IsComponentsV2 });
    }
    const rerollMatch = action.match(/^reroll:(\d+)$/);
    if (rerollMatch) return rerollGiveaway(interaction, rerollMatch[1]);
    const rerollAllMatch = action.match(/^reroll_include_previous:(\d+)$/);
    if (rerollAllMatch) return rerollGiveaway(interaction, rerollAllMatch[1], true);
    const rowDetailMatch = action.match(/^open:(\d+)$/);
    if (rowDetailMatch) return renderDetail(interaction, rowDetailMatch[1], true);
    if (['home', 'active', 'history', 'create'].includes(action)) return render(interaction, action, true);
  }
  return false;
}

module.exports = { command, handleInteraction, startScheduler };
