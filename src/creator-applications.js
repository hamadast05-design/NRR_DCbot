const {
  SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits,
  ChannelType, ContainerBuilder, TextDisplayBuilder, SectionBuilder, ThumbnailBuilder,
  SeparatorBuilder, SeparatorSpacingSize, MessageFlags, ModalBuilder,
  TextInputBuilder, TextInputStyle, AttachmentBuilder,
} = require('discord.js');
const db = require('./db');

const PREFIX = 'creatorapp:';
const SOCIAL_MEDIA_MANAGER_ROLE_ID = '1577171317390704750';
const MEMBER_ROLE_ID = '1109554052892721173';
const PANEL_THUMBNAIL_URL = 'https://cdn.imageurlgenerator.com/uploads/cf782f60-0431-47c0-bb6b-dc39fb58e294.png';
const PENDING_ACCENT = 0xd4af37;
const ADMINISTRATOR = PermissionFlagsBits.Administrator;
const commands = [
  new SlashCommandBuilder()
    .setName('creator_applications')
    .setDescription('Post the NRR Content Creator application panel.')
    .addSubcommand(sub => sub
      .setName('post-panel')
      .setDescription('Post the application panel in this channel.')
      .addChannelOption(option => option
        .setName('ticket_category')
        .setDescription('Category where application tickets should be created.')
        .addChannelTypes(ChannelType.GuildCategory)
        .setRequired(true))
      .addBooleanOption(option => option
        .setName('ping_members')
        .setDescription('Also ping the Member role in the announcement (default: off).')
        .setRequired(false))),
];

function isStaff(interaction) {
  return Boolean(interaction.memberPermissions?.has?.(ADMINISTRATOR)
    || interaction.member?.roles?.cache?.has?.(SOCIAL_MEDIA_MANAGER_ROLE_ID));
}
function separator() {
  return new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
}
function panel(pingMembers = false) {
  const container = new ContainerBuilder().setAccentColor(0x2b2d31);
  if (pingMembers) {
    container.addTextDisplayComponents(new TextDisplayBuilder().setContent('<@&' + MEMBER_ROLE_ID + '>'));
  }
  container.addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('## ◈ NRR Content Creator Program')),
  );
  container.addMediaGalleryComponents(gallery => gallery.addItems(item => item
    .setURL(PANEL_THUMBNAIL_URL)
    .setDescription('NRR Content Creator Program')));
  container.addSeparatorComponents(separator());
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    '**We are happy to announce that applications for the NRR Content Creator Program are officially OPEN!**\n\n' +
    '-# To be considered as a potential candidate, you should meet the following requirements:',
  ));
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent([
    '› Minimum of 500 subscribers on **YouTube**, or 1,000 followers on **TikTok**.',
    '› Regularly upload or post content related to **Nations Roleplay: Remastered**.',
    '› Produce high-quality, well-edited videos.',
    '› Achieve a consistent and reasonable amount of views on your content.',
    '› Maintain **good standing** both in-game and in our Discord server.',
  ].join('\n')));
  container.addSeparatorComponents(separator());
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent('## Perks'));
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent([
    '• **Automatic Content Promotion in the Social Media Posts channel.**',
    '• **An exclusive Discord role and in-game rank recognizing your official Content Creator status.**',
    '• **Access to a private Creator Lounge to meet and collaborate with other creators.**',
    '• **Opportunities to be featured and recognized by the Community.**',
    '• **Early access to game Updates, Features and Sneak Peeks.**',
    '• **Access to special exclusive events for the community.**',
    '• **Access to host Community Events on the NRR Discord server..**',
    '• **Access to host official Giveaways on the NRR Discord server.**',
  ].join('\n')));
  container.addSeparatorComponents(separator());
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    '**Click the button below to submit your application, our team will review your submission and get back to you.**\n' +
    '**If you have any inquiries or issues, then please privately contact the <@&' + SOCIAL_MEDIA_MANAGER_ROLE_ID + '>.**\n\n' +
    '-# We look forward to seeing what you create!',
  ));
  container.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'apply').setLabel('✦ Apply Now').setStyle(ButtonStyle.Secondary),
  ));
  return container;
}
async function migrate() {
  await db.query(
    'CREATE TABLE IF NOT EXISTS creator_application_settings (guild_id TEXT PRIMARY KEY, ticket_category_id TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()); ' +
    "CREATE TABLE IF NOT EXISTS creator_applications (id BIGSERIAL PRIMARY KEY, guild_id TEXT NOT NULL, applicant_id TEXT NOT NULL, applicant_name TEXT NOT NULL, follower_count TEXT NOT NULL, channel_url TEXT NOT NULL, ticket_channel_id TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('creating','pending','closed','accepted','declined')), claimed_by TEXT, submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()); " +
    "CREATE UNIQUE INDEX IF NOT EXISTS creator_applications_one_pending_per_user ON creator_applications(guild_id, applicant_id) WHERE status IN ('creating','pending'); " +
    'CREATE INDEX IF NOT EXISTS creator_applications_ticket_lookup ON creator_applications(guild_id, ticket_channel_id);',
  );
}
function applicationModal() {
  const modal = new ModalBuilder().setCustomId(PREFIX + 'submit').setTitle('NRR Creator Application');
  modal.addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('name').setLabel('What is your name?').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(80)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('followers').setLabel('How many subscribers/followers do you have?').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(30)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('channel').setLabel('Your channel link').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(200)),
  );
  return modal;
}
function ticketControls(application, closed = false, decided = false) {
  const management = new ActionRowBuilder();
  if (decided) {
    management.addComponents(new ButtonBuilder()
      .setCustomId(PREFIX + 'transcript:' + application.id)
      .setLabel('Transcript')
      .setStyle(ButtonStyle.Secondary));
    return [management];
  }
  management.addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'claim:' + application.id)
      .setLabel(application.claimed_by ? 'Claimed' : 'Claim Ticket')
      .setStyle(ButtonStyle.Primary).setDisabled(Boolean(application.claimed_by)),
    new ButtonBuilder().setCustomId(PREFIX + 'transcript:' + application.id)
      .setLabel('Transcript').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(PREFIX + (closed ? 'reopen:' : 'close:') + application.id)
      .setLabel(closed ? 'Reopen' : 'Close Ticket')
      .setStyle(ButtonStyle.Secondary),
  );
  if (closed) return [management];
  const verdict = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'accept:' + application.id)
      .setLabel('Accept Application').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(PREFIX + 'decline:' + application.id)
      .setLabel('Decline Application').setStyle(ButtonStyle.Danger),
  );
  return [management, verdict];
}
function cleanChannelUrl(value) {
  try {
    const url = new URL(value);
    url.search = '';
    url.hash = '';
    url.pathname = url.pathname.replace(/\/$/, '') || '/';
    return url.toString();
  } catch {
    return value;
  }
}
function ticketCard(application, applicantMention, avatarUrl) {
  const container = new ContainerBuilder().setAccentColor(PENDING_ACCENT);
  container.addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('## ◈ Creator Application Ticket'))
      .setThumbnailAccessory(new ThumbnailBuilder().setURL(avatarUrl).setDescription('Applicant avatar')),
  );
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    '<@&' + SOCIAL_MEDIA_MANAGER_ROLE_ID + '> ' + applicantMention + '\n' +
    'Thank you for applying to the NRR Content Creator Program. The Social Media Manager has been notified and will review your application.',
  ));
  container.addSeparatorComponents(separator());
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent([
    '**Applicant name**',
    application.applicant_name,
    '',
    '**Subscribers / followers**',
    application.follower_count,
    '',
    '**Channel**',
    '[View Channel](' + cleanChannelUrl(application.channel_url) + ')',
  ].join('\n')));
  container.addSeparatorComponents(separator());
  const submitted = application.submitted_at ? Math.floor(new Date(application.submitted_at).getTime() / 1000) : Math.floor(Date.now() / 1000);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    '-# Application #' + application.id + ' • Submitted <t:' + submitted + ':F>\n' +
    '-# Please use this ticket if you need to provide any additional information.',
  ));
  for (const row of ticketControls(application, application.status === 'closed', ['accepted', 'declined'].includes(application.status))) {
    container.addActionRowComponents(row);
  }
  return container;
}
async function findApplication(guildId, id) {
  const result = await db.query('SELECT * FROM creator_applications WHERE guild_id=$1 AND id=$2', [guildId, id]);
  return result.rows[0] || null;
}
async function setApplicantAccess(channel, applicantId, canSend) {
  await channel.permissionOverwrites.edit(applicantId, {
    ViewChannel: true, ReadMessageHistory: true, SendMessages: canSend,
    AttachFiles: canSend, EmbedLinks: canSend,
  });
}
async function createTicket(interaction, application) {
  const settings = (await db.query('SELECT ticket_category_id FROM creator_application_settings WHERE guild_id=$1', [interaction.guildId])).rows[0];
  if (!settings) throw new Error('Application ticket category is not configured.');
  const category = await interaction.guild.channels.fetch(settings.ticket_category_id).catch(() => null);
  if (!category || category.type !== ChannelType.GuildCategory) throw new Error('Configured application ticket category is unavailable.');
  const botMember = interaction.guild.members.me;
  if (!botMember?.permissions.has(PermissionFlagsBits.ManageChannels)) throw new Error('Bot needs Manage Channels permission.');
  const channelName = ('creator-' + interaction.user.username).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 80);
  const channel = await interaction.guild.channels.create({
    name: channelName || 'creator-application', type: ChannelType.GuildText, parent: category.id,
    topic: 'Private NRR Content Creator application #' + application.id,
    permissionOverwrites: [
      { id: interaction.guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
      { id: interaction.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks] },
      { id: SOCIAL_MEDIA_MANAGER_ROLE_ID, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageMessages] },
      { id: botMember.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.AttachFiles] },
    ],
  });
  await db.query("UPDATE creator_applications SET ticket_channel_id=$1,status='pending',updated_at=NOW() WHERE id=$2 AND guild_id=$3", [channel.id, application.id, interaction.guildId]);
  const refreshed = await findApplication(interaction.guildId, application.id);
  const intro = ticketCard(refreshed, '<@' + interaction.user.id + '>', interaction.user.displayAvatarURL({ size: 128 }));
  await channel.send({
    components: [intro], flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [], roles: [SOCIAL_MEDIA_MANAGER_ROLE_ID], users: [interaction.user.id] },
  });
  return channel;
}
async function postPanel(interaction) {
  if (!interaction.memberPermissions?.has?.(ADMINISTRATOR)) return interaction.reply({ content: 'Administrator permission is required to post the application panel.', ephemeral: true });
  const category = interaction.options.getChannel('ticket_category', true);
  const pingMembers = interaction.options.getBoolean('ping_members') ?? false;
  await db.query('INSERT INTO creator_application_settings(guild_id,ticket_category_id) VALUES($1,$2) ON CONFLICT(guild_id) DO UPDATE SET ticket_category_id=EXCLUDED.ticket_category_id,updated_at=NOW()', [interaction.guildId, category.id]);
  await interaction.channel.send({ components: [panel(pingMembers)], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [], roles: pingMembers ? [MEMBER_ROLE_ID] : [] } });
  return interaction.reply({ content: 'The NRR Content Creator application panel has been posted. New applications will create tickets under ' + category.name + '.', ephemeral: true, allowedMentions: { parse: [] } });
}
async function submitApplication(interaction) {
  const name = interaction.fields.getTextInputValue('name').trim();
  const followers = interaction.fields.getTextInputValue('followers').trim().replace(/,/g, '');
  const channelUrl = interaction.fields.getTextInputValue('channel').trim();
  const count = Number(followers);
  let parsed;
  try { parsed = new URL(channelUrl); } catch { parsed = null; }
  const validHost = parsed && /(?:^|\.)(?:youtube\.com|youtu\.be|tiktok\.com)$/i.test(parsed.hostname);
  if (!name || name.length > 80 || !Number.isSafeInteger(count) || count < 0 || !parsed || !['http:', 'https:'].includes(parsed.protocol) || !validHost) {
    return interaction.reply({ content: 'Please enter your name, a valid follower count, and a valid YouTube or TikTok channel link.', ephemeral: true, allowedMentions: { parse: [] } });
  }
  await interaction.deferReply({ ephemeral: true });
  const pending = await db.query(
    "INSERT INTO creator_applications(guild_id,applicant_id,applicant_name,follower_count,channel_url,status) VALUES($1,$2,$3,$4,$5,'creating') ON CONFLICT DO NOTHING RETURNING *",
    [interaction.guildId, interaction.user.id, name, String(count), channelUrl],
  );
  if (!pending.rows[0]) return interaction.editReply('You already have an open creator application. Please continue in your existing ticket.');
  try {
    const channel = await createTicket(interaction, pending.rows[0]);
    return interaction.editReply('Your application has been submitted! Your private ticket is ready: <#' + channel.id + '>.');
  } catch (error) {
    await db.query('DELETE FROM creator_applications WHERE id=$1 AND guild_id=$2', [pending.rows[0].id, interaction.guildId]).catch(() => {});
    console.error('[CreatorApplications] Ticket creation failed:', error);
    return interaction.editReply('I could not create your application ticket. Please contact the Social Media Manager.');
  }
}
async function transcript(interaction, application) {
  const channel = await interaction.guild.channels.fetch(application.ticket_channel_id).catch(() => null);
  if (!channel?.isTextBased()) return interaction.reply({ content: 'The application ticket channel could not be found.', ephemeral: true });
  const lines = [];
  let before;
  for (let page = 0; page < 20; page++) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
    if (!batch?.size) break;
    const messages = [...batch.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    for (const message of messages) {
      const text = message.content || message.embeds.map(embed => embed.description || embed.title || '').join(' ');
      lines.push('[' + new Date(message.createdTimestamp).toISOString() + '] ' + message.author.tag + ': ' + text.replace(/\s+/g, ' '));
    }
    before = batch.last()?.id;
    if (batch.size < 100) break;
  }
  const file = new AttachmentBuilder(Buffer.from(lines.join('\n'), 'utf8'), { name: 'creator-application-' + application.id + '-transcript.txt' });
  return interaction.reply({ content: 'Transcript for application #' + application.id + '.', files: [file], ephemeral: true, allowedMentions: { parse: [] } });
}
async function handle(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'creator_applications') {
    if (!interaction.inGuild()) return interaction.reply({ content: 'Use this command in the NRR server.', ephemeral: true });
    return postPanel(interaction);
  }
  if (!(interaction.isButton() || interaction.isModalSubmit()) || !interaction.customId?.startsWith(PREFIX)) return false;
  if (!interaction.inGuild()) return interaction.reply({ content: 'This application action only works in NRR.', ephemeral: true });
  if (interaction.isButton() && interaction.customId === PREFIX + 'apply') return interaction.showModal(applicationModal());
  if (interaction.isModalSubmit() && interaction.customId === PREFIX + 'submit') return submitApplication(interaction);

  const [action, idText] = interaction.customId.slice(PREFIX.length).split(':');
  const id = Number(idText);
  if (!Number.isSafeInteger(id) || id < 1) return interaction.reply({ content: 'Invalid application reference.', ephemeral: true });
  const application = await findApplication(interaction.guildId, id);
  if (!application) return interaction.reply({ content: 'This application could not be found.', ephemeral: true });
  if (application.ticket_channel_id && interaction.channelId !== application.ticket_channel_id) return interaction.reply({ content: 'This control can only be used in its application ticket.', ephemeral: true });
  const staff = isStaff(interaction);
  if (!staff && interaction.user.id !== application.applicant_id) return interaction.reply({ content: 'You do not have access to this application.', ephemeral: true });

  if (action === 'claim') {
    if (!staff) return interaction.reply({ content: 'Only the Social Media Manager or administrators can claim applications.', ephemeral: true });
    if (application.claimed_by) return interaction.reply({ content: 'This application has already been claimed.', ephemeral: true });
    await db.query('UPDATE creator_applications SET claimed_by=$1,updated_at=NOW() WHERE id=$2 AND guild_id=$3 AND claimed_by IS NULL', [interaction.user.id, id, interaction.guildId]);
    const updated = await findApplication(interaction.guildId, id);
    const applicant = await interaction.client.users.fetch(updated.applicant_id);
    return interaction.update({ components: [ticketCard(updated, '<@' + updated.applicant_id + '>', applicant.displayAvatarURL({ size: 128 }))], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
  }
  if (action === 'close' || action === 'reopen') {
    if (!staff && action !== 'close') return interaction.reply({ content: 'Only staff can reopen an application.', ephemeral: true });
    const closed = action === 'close';
    if (closed && application.status !== 'pending') return interaction.reply({ content: 'This application is no longer open.', ephemeral: true });
    if (!closed && application.status !== 'closed') return interaction.reply({ content: 'This application is not closed.', ephemeral: true });
    await db.query('UPDATE creator_applications SET status=$1,updated_at=NOW() WHERE id=$2 AND guild_id=$3', [closed ? 'closed' : 'pending', id, interaction.guildId]);
    await setApplicantAccess(interaction.channel, application.applicant_id, !closed);
    const updated = await findApplication(interaction.guildId, id);
    const applicant = await interaction.client.users.fetch(updated.applicant_id);
    return interaction.update({ components: [ticketCard(updated, '<@' + updated.applicant_id + '>', applicant.displayAvatarURL({ size: 128 }))], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
  }
  if (action === 'accept' || action === 'decline') {
    if (!staff) return interaction.reply({ content: 'Only the Social Media Manager or administrators can review applications.', ephemeral: true });
    if (application.status !== 'pending') return interaction.reply({ content: 'This application has already been closed or reviewed.', ephemeral: true });
    const status = action === 'accept' ? 'accepted' : 'declined';
    await db.query('UPDATE creator_applications SET status=$1,updated_at=NOW() WHERE id=$2 AND guild_id=$3', [status, id, interaction.guildId]);
    await setApplicantAccess(interaction.channel, application.applicant_id, false);
    const updated = await findApplication(interaction.guildId, id);
    const result = new ContainerBuilder().setAccentColor(status === 'accepted' ? 0x57f287 : 0xed4245);
    result.addTextDisplayComponents(new TextDisplayBuilder().setContent(
      '## ◈ Application ' + (status === 'accepted' ? 'Accepted' : 'Declined') + '\n' +
      'This application has been marked as **' + status + '** by <@' + interaction.user.id + '>.',
    ));
    for (const row of ticketControls(updated, true, true)) result.addActionRowComponents(row);
    return interaction.update({ components: [result], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
  }
  if (action === 'transcript') {
    if (!staff) return interaction.reply({ content: 'Only staff can export application transcripts.', ephemeral: true });
    return transcript(interaction, application);
  }
  return interaction.reply({ content: 'Unknown application action.', ephemeral: true });
}
function handles(interaction) {
  return (interaction.isChatInputCommand() && interaction.commandName === 'creator_applications')
    || ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId?.startsWith(PREFIX));
}
module.exports = { commands, migrate, handle, handles };
