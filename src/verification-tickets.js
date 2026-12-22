'use strict';

// Verification-help tickets: members stuck on verification open a private
// ticket; staff assist, resolve normally, or manually verify after
// investigation. Clone-and-adapt of src/creator-applications.js — same
// panel/modal/private-channel/controls pattern, different audience:
// ticket users are NOT verified yet, so the panel must live in a channel
// unverified members can see, and the ticket channel explicitly allows the
// applicant per-user (works without the Verified role).
//
// The "Verified manually" verdict grants the Verified role on the staff
// member's decision and records the attestation (who/when/reason). The bot
// is Administrator at the top of the hierarchy in production; the grant is
// still pre-checked (Manage Roles + hierarchy) so a future role reshuffle
// fails loudly instead of silently.
//
// Never collect passwords, login codes, or ID documents here.

const {
  SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits,
  ChannelType, ContainerBuilder, TextDisplayBuilder, SectionBuilder, ThumbnailBuilder,
  SeparatorBuilder, SeparatorSpacingSize, MessageFlags, ModalBuilder,
  TextInputBuilder, TextInputStyle, AttachmentBuilder,
} = require('discord.js');
const db = require('./db');

const PREFIX = 'verifyticket:';
const VERIFIED_ROLE_ID = '1422995711359848602';
const UNVERIFIED_ROLE_ID = '1584827835539787867';
const DENIED_COOLDOWN_DAYS = 7;
const PENDING_ACCENT = 0x5865f2;
const PANEL_ACCENT = 0xea281b; // matches the original verification embed
const ADMINISTRATOR = PermissionFlagsBits.Administrator;
const SAFETY_LINE = 'Staff will never ask for your password or a login code. Never share them with anyone.';
const DEFAULT_TICKET_CATEGORY_ID = '1574459491330695351';
const DEFAULT_STAFF_ROLE_ID = '1180415723164668044';
const PANEL_CHANNEL_ID = '1422996048397336616'; // verification channel (panel home)
const DECIDED_STATUSES = ['verified_manually', 'resolved', 'denied'];

const commands = [
  new SlashCommandBuilder()
    .setName('verification_tickets')
    .setDescription('Post the verification-help ticket panel.')
    .addSubcommand(sub => sub
      .setName('post-panel')
      .setDescription('Post the verification-help panel in this channel (must be visible to unverified members).')
      .addChannelOption(option => option
        .setName('ticket_category')
        .setDescription('Category where verification tickets should be created.')
        .addChannelTypes(ChannelType.GuildCategory)
        .setRequired(false))
      .addRoleOption(option => option
        .setName('staff_role')
        .setDescription('Role that can see tickets and claim/verdict them (default: Staff Team; administrators always can).')
        .setRequired(false))),
];

function separator() {
  return new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small);
}
function isVerifiedMember(interaction) {
  return Boolean(interaction.member?.roles?.cache?.has?.(VERIFIED_ROLE_ID));
}
async function hasVerifiedRole(interaction) {
  if (isVerifiedMember(interaction)) return true;
  // Member/roles may not be cached on the interaction; fetch before deciding.
  if (interaction.member?.roles?.cache) return false;
  const member = await interaction.guild?.members?.fetch?.(interaction.user.id).catch(() => null);
  return Boolean(member?.roles?.cache?.has?.(VERIFIED_ROLE_ID));
}
function isStaff(interaction, settings) {
  if (interaction.memberPermissions?.has?.(ADMINISTRATOR)) return true;
  return Boolean(settings?.staff_role_id
    && interaction.member?.roles?.cache?.has?.(settings.staff_role_id));
}
function sanitizeText(value) {
  return String(value ?? '').replace(/@(everyone|here)/gi, '@\u200b$1');
}
function channelNameFor(robloxUsername, fallbackUsername) {
  const clean = value => String(value || '')
    .toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  const base = clean(robloxUsername) || clean(fallbackUsername);
  return ('verify-' + (base || 'member')).slice(0, 80);
}
function validateSubmission({ robloxUsername, issue, tried }) {
  if (!robloxUsername || robloxUsername.length > 30) return 'Please enter your Roblox username (30 characters or fewer).';
  if (!issue || issue.length > 500) return 'Please describe what happens when you try to verify (500 characters or fewer).';
  if (tried && tried.length > 300) return 'Please shorten what you have already tried (300 characters or fewer).';
  return null;
}
// Milliseconds of denied-cooldown remaining, or 0 if the member may open a
// new ticket. Staff override: reopening the denied ticket (status leaves
// 'denied', so it no longer counts here).
function cooldownRemainingMs(latestDeniedAt, now = Date.now()) {
  if (!latestDeniedAt) return 0;
  const decided = new Date(latestDeniedAt).getTime();
  if (!Number.isFinite(decided)) return 0;
  return Math.max(0, decided + DENIED_COOLDOWN_DAYS * 24 * 60 * 60 * 1000 - now);
}

function panel() {
  const container = new ContainerBuilder().setAccentColor(PANEL_ACCENT);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent('## 🔐 Stuck verifying?'));
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent([
    "If verification isn't working for you, code never arrives, account already linked, error messages, anything, open a ticket and our Staff Team will help you get sorted.",
    '',
    '-# *⚠ ' + SAFETY_LINE + '*',
  ].join('\n')));
  container.addSeparatorComponents(separator());
  container.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'open').setLabel('🎫 Open a verification ticket').setStyle(ButtonStyle.Secondary),
  ));
  return container;
}

async function migrate() {
  await db.query(
    'CREATE TABLE IF NOT EXISTS verification_ticket_settings (guild_id TEXT PRIMARY KEY, ticket_category_id TEXT NOT NULL, staff_role_id TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()); ' +
    "CREATE TABLE IF NOT EXISTS verification_tickets (id BIGSERIAL PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL, roblox_username TEXT NOT NULL, issue TEXT NOT NULL, tried TEXT, ticket_channel_id TEXT, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('creating','pending','closed','verified_manually','resolved','denied')), claimed_by TEXT, decided_by TEXT, decision_reason TEXT, submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), decided_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()); " +
    "CREATE UNIQUE INDEX IF NOT EXISTS verification_tickets_one_open_per_user ON verification_tickets(guild_id, user_id) WHERE status IN ('creating','pending'); " +
    'CREATE INDEX IF NOT EXISTS verification_tickets_ticket_lookup ON verification_tickets(guild_id, ticket_channel_id); ' +
    'CREATE INDEX IF NOT EXISTS verification_tickets_cooldown_lookup ON verification_tickets(guild_id, user_id, status, decided_at);',
  );
}

function ticketModal() {
  const modal = new ModalBuilder().setCustomId(PREFIX + 'submit').setTitle('Verification Help Ticket');
  modal.addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('roblox_username').setLabel('Your Roblox username')
      .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(30)),
    new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('issue').setLabel('What happens when you try to verify?')
      .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(500)
      .setPlaceholder('e.g. code never arrives / says already linked / error message…')),
    new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId('tried').setLabel('What have you already tried? (optional)')
      .setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(300)),
  );
  return modal;
}
function verdictModal(action, ticketId) {
  const verify = action === 'verify';
  const modal = new ModalBuilder()
    .setCustomId(PREFIX + action + '-submit:' + ticketId)
    .setTitle(verify ? 'Verified Manually' : 'Cannot Verify Member');
  modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder()
    .setCustomId('reason')
    .setLabel(verify ? 'Investigation note (required, audit-logged)' : 'Reason (required, shown to member)')
    .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(500)));
  return modal;
}

function ticketControls(ticket) {
  const decided = DECIDED_STATUSES.includes(ticket.status);
  const closed = ticket.status === 'closed';
  const management = new ActionRowBuilder();
  if (!decided && !closed) {
    management.addComponents(new ButtonBuilder()
      .setCustomId(PREFIX + 'claim:' + ticket.id)
      .setLabel(ticket.claimed_by ? 'Claimed' : 'Claim Ticket')
      .setStyle(ButtonStyle.Primary).setDisabled(Boolean(ticket.claimed_by)));
  }
  management.addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'transcript:' + ticket.id)
      .setLabel('Transcript').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(PREFIX + (closed || decided ? 'reopen:' : 'close:') + ticket.id)
      .setLabel(closed || decided ? 'Reopen' : 'Close Ticket')
      .setStyle(ButtonStyle.Secondary),
  );
  if (decided || closed) return [management];
  const verdict = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'verify:' + ticket.id)
      .setLabel('✅ Verified Manually').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(PREFIX + 'resolved:' + ticket.id)
      .setLabel('Resolved Normally').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(PREFIX + 'deny:' + ticket.id)
      .setLabel('❌ Cannot Verify').setStyle(ButtonStyle.Danger),
  );
  return [management, verdict];
}

function ticketCard(ticket, member, settings) {
  const container = new ContainerBuilder().setAccentColor(PENDING_ACCENT);
  container.addSectionComponents(
    new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('## ◈ Verification Help Ticket'))
      .setThumbnailAccessory(new ThumbnailBuilder()
        .setURL(member.user.displayAvatarURL({ size: 128 })).setDescription('Member avatar')),
  );
  const staffPing = settings?.staff_role_id ? '<@&' + settings.staff_role_id + '> ' : '';
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    staffPing + '<@' + ticket.user_id + '>\n' +
    'Thanks for opening a ticket — staff will help you get verified here. ' +
    'A screenshot of the error you see is welcome.\n\n**' + SAFETY_LINE + '**',
  ));
  container.addSeparatorComponents(separator());
  const accountCreated = Math.floor(member.user.createdTimestamp / 1000);
  const joined = member.joinedTimestamp ? Math.floor(member.joinedTimestamp / 1000) : null;
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent([
    '**Roblox username**',
    sanitizeText(ticket.roblox_username),
    '',
    '**What happens when they try to verify**',
    sanitizeText(ticket.issue),
    '',
    '**Already tried**',
    sanitizeText(ticket.tried || '—'),
    '',
    '**Discord account created** <t:' + accountCreated + ':F> (<t:' + accountCreated + ':R>)',
    '**Joined this server** ' + (joined ? '<t:' + joined + ':F> (<t:' + joined + ':R>)' : 'unknown'),
  ].join('\n')));
  container.addSeparatorComponents(separator());
  const submitted = ticket.submitted_at
    ? Math.floor(new Date(ticket.submitted_at).getTime() / 1000)
    : Math.floor(Date.now() / 1000);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    '-# Ticket #' + ticket.id + ' • Opened <t:' + submitted + ':F>',
  ));
  for (const row of ticketControls(ticket)) container.addActionRowComponents(row);
  return container;
}

function verdictCard(ticket, heading, accent, lines) {
  const container = new ContainerBuilder().setAccentColor(accent);
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    '## ◈ ' + heading + '\n' + lines.join('\n'),
  ));
  for (const row of ticketControls(ticket)) container.addActionRowComponents(row);
  return container;
}

async function getSettings(guildId) {
  const result = await db.query(
    'SELECT * FROM verification_ticket_settings WHERE guild_id=$1', [guildId],
  );
  const row = result.rows[0];
  return {
    guild_id: guildId,
    ticket_category_id: row?.ticket_category_id || DEFAULT_TICKET_CATEGORY_ID,
    staff_role_id: row?.staff_role_id || DEFAULT_STAFF_ROLE_ID,
  };
}
async function findTicket(guildId, id) {
  const result = await db.query(
    'SELECT * FROM verification_tickets WHERE guild_id=$1 AND id=$2', [guildId, id],
  );
  return result.rows[0] || null;
}
async function latestDeniedAt(guildId, userId) {
  const result = await db.query(
    "SELECT decided_at FROM verification_tickets WHERE guild_id=$1 AND user_id=$2 AND status='denied' ORDER BY decided_at DESC LIMIT 1",
    [guildId, userId],
  );
  return result.rows[0]?.decided_at || null;
}
async function setMemberAccess(channel, userId, canSend) {
  await channel.permissionOverwrites.edit(userId, {
    ViewChannel: true, ReadMessageHistory: true, SendMessages: canSend,
    AttachFiles: canSend, EmbedLinks: canSend,
  });
}

async function postPanel(interaction) {
  if (!interaction.memberPermissions?.has?.(ADMINISTRATOR)) {
    return interaction.reply({ content: 'Administrator permission is required to post the verification-help panel.', ephemeral: true });
  }
  const existing = await getSettings(interaction.guildId);
  const category = interaction.options.getChannel('ticket_category', false);
  const staffRole = interaction.options.getRole('staff_role', false);
  const categoryId = category?.id || existing.ticket_category_id;
  const staffRoleId = staffRole?.id || existing.staff_role_id;
  await db.query(
    'INSERT INTO verification_ticket_settings(guild_id,ticket_category_id,staff_role_id) VALUES($1,$2,$3) ' +
    'ON CONFLICT(guild_id) DO UPDATE SET ticket_category_id=EXCLUDED.ticket_category_id,staff_role_id=EXCLUDED.staff_role_id,updated_at=NOW()',
    [interaction.guildId, categoryId, staffRoleId],
  );
  // No ping on the panel post — Alfadil makes his own announcement + ping.
  await interaction.channel.send({
    components: [panel()], flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] },
  });
  return interaction.reply({
    content: 'The verification-help panel has been posted (no ping sent). Tickets will be created under category ' +
      categoryId + ' and handled by <@&' + staffRoleId + '>. Intended panel home: <#' + PANEL_CHANNEL_ID + '> (verification channel).',
    ephemeral: true, allowedMentions: { parse: [] },
  });
}

// Pre-modal guards shared by the panel button and (re-checked) modal submit.
async function openBlocker(interaction) {
  if (await hasVerifiedRole(interaction)) {
    return "You're already verified.";
  }
  const settings = await getSettings(interaction.guildId);
  if (!settings) return 'Verification tickets are not set up yet. Please contact staff.';
  const open = await db.query(
    "SELECT id, ticket_channel_id FROM verification_tickets WHERE guild_id=$1 AND user_id=$2 AND status IN ('creating','pending') LIMIT 1",
    [interaction.guildId, interaction.user.id],
  );
  if (open.rows[0]) {
    const where = open.rows[0].ticket_channel_id ? ' <#' + open.rows[0].ticket_channel_id + '>' : '';
    return 'You already have an open verification ticket.' + where + ' Please continue there.';
  }
  const remaining = cooldownRemainingMs(await latestDeniedAt(interaction.guildId, interaction.user.id));
  if (remaining > 0) {
    const until = Math.floor((Date.now() + remaining) / 1000);
    return 'Your last verification ticket was closed as "cannot verify". You can open a new one <t:' + until + ':R>. If you believe this was a mistake, staff can reopen your previous ticket.';
  }
  return null;
}

async function createTicketChannel(interaction, ticket, settings) {
  const category = await interaction.guild.channels.fetch(settings.ticket_category_id).catch(() => null);
  if (!category || category.type !== ChannelType.GuildCategory) {
    throw new Error('Configured verification ticket category is unavailable.');
  }
  const staffRole = await interaction.guild.roles.fetch(settings.staff_role_id).catch(() => null);
  if (!staffRole) throw new Error('Configured verification staff role is unavailable.');
  const botMember = interaction.guild.members.me;
  if (!botMember?.permissions.has(PermissionFlagsBits.ManageChannels)) {
    throw new Error('Bot needs Manage Channels permission.');
  }
  const channel = await interaction.guild.channels.create({
    name: channelNameFor(ticket.roblox_username, interaction.user.username),
    type: ChannelType.GuildText, parent: category.id,
    topic: 'Private verification help ticket #' + ticket.id,
    permissionOverwrites: [
      { id: interaction.guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
      { id: interaction.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages, PermissionFlagsBits.AttachFiles, PermissionFlagsBits.EmbedLinks] },
      { id: staffRole.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageMessages] },
      { id: botMember.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.ManageMessages, PermissionFlagsBits.AttachFiles] },
    ],
  });
  await db.query(
    "UPDATE verification_tickets SET ticket_channel_id=$1,status='pending',updated_at=NOW() WHERE id=$2 AND guild_id=$3",
    [channel.id, ticket.id, interaction.guildId],
  );
  const refreshed = await findTicket(interaction.guildId, ticket.id);
  const member = interaction.member;
  await channel.send({
    components: [ticketCard(refreshed, member, settings)],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [], roles: [staffRole.id], users: [interaction.user.id] },
  });
  return channel;
}

async function submitTicket(interaction) {
  const robloxUsername = interaction.fields.getTextInputValue('roblox_username').trim();
  const issue = interaction.fields.getTextInputValue('issue').trim();
  const tried = interaction.fields.getTextInputValue('tried').trim() || null;
  const invalid = validateSubmission({ robloxUsername, issue, tried });
  if (invalid) return interaction.reply({ content: invalid, ephemeral: true, allowedMentions: { parse: [] } });
  await interaction.deferReply({ ephemeral: true });
  const blocker = await openBlocker(interaction);
  if (blocker) return interaction.editReply(blocker);
  const settings = await getSettings(interaction.guildId);
  const inserted = await db.query(
    "INSERT INTO verification_tickets(guild_id,user_id,roblox_username,issue,tried,status) VALUES($1,$2,$3,$4,$5,'creating') ON CONFLICT DO NOTHING RETURNING *",
    [interaction.guildId, interaction.user.id, robloxUsername, issue, tried],
  );
  if (!inserted.rows[0]) {
    return interaction.editReply('You already have an open verification ticket. Please continue in your existing ticket.');
  }
  try {
    const channel = await createTicketChannel(interaction, inserted.rows[0], settings);
    return interaction.editReply('Your verification ticket is ready: <#' + channel.id + '>. Staff will help you there.');
  } catch (error) {
    await db.query('DELETE FROM verification_tickets WHERE id=$1 AND guild_id=$2',
      [inserted.rows[0].id, interaction.guildId]).catch(() => {});
    console.error('[VerificationTickets] Ticket creation failed:', error);
    return interaction.editReply('I could not create your verification ticket. Please contact staff.');
  }
}

async function transcript(interaction, ticket) {
  const channel = await interaction.guild.channels.fetch(ticket.ticket_channel_id).catch(() => null);
  if (!channel?.isTextBased()) {
    return interaction.reply({ content: 'The verification ticket channel could not be found.', ephemeral: true });
  }
  const messages = [];
  let before;
  for (let page = 0; page < 20; page++) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
    if (!batch?.size) break;
    messages.push(...batch.values());
    before = batch.last()?.id;
    if (batch.size < 100) break;
  }
  messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const lines = messages.map(message => {
    const text = message.content
      || message.embeds.map(embed => embed.description || embed.title || '').join(' ');
    return '[' + new Date(message.createdTimestamp).toISOString() + '] '
      + message.author.tag + ': ' + text.replace(/\s+/g, ' ');
  });
  const file = new AttachmentBuilder(Buffer.from(lines.join('\n'), 'utf8'), {
    name: 'verification-ticket-' + ticket.id + '-transcript.txt',
  });
  return interaction.reply({
    content: 'Transcript for verification ticket #' + ticket.id + '.',
    files: [file], ephemeral: true, allowedMentions: { parse: [] },
  });
}

async function recordVerdict(interaction, ticket, status, reason) {
  await db.query(
    'UPDATE verification_tickets SET status=$1,decided_by=$2,decision_reason=$3,decided_at=NOW(),updated_at=NOW() WHERE id=$4 AND guild_id=$5',
    [status, interaction.user.id, reason, ticket.id, interaction.guildId],
  );
  return findTicket(interaction.guildId, ticket.id);
}
async function finishVerdict(interaction, ticket, card, dmText) {
  await setMemberAccess(interaction.channel, ticket.user_id, false).catch(() => {});
  await interaction.channel.send({
    components: [card], flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [], users: [ticket.user_id] },
  });
  if (dmText) {
    const user = await interaction.client.users.fetch(ticket.user_id).catch(() => null);
    if (user) await user.send(dmText).catch(() => {});
  }
}

// Returns null if the bot can grant `role`, else a staff-facing error.
// Safety net only: in production the bot is Administrator at the top of
// the hierarchy, so this passes; it exists so a future role reshuffle
// fails loudly here instead of silently at the Discord API.
function grantBlocker(guild, role) {
  if (!role) return 'the Verified role could not be found in this server';
  if (role.managed) return 'the Verified role is managed by an integration and cannot be granted by the bot';
  const me = guild?.members?.me;
  if (!me) return 'the bot member could not be resolved in this server';
  if (!me.permissions?.has?.(PermissionFlagsBits.ManageRoles)) {
    return 'the bot needs the Manage Roles permission to grant the Verified role';
  }
  const highest = me.roles?.highest;
  if (!highest || role.position >= highest.position) {
    return 'the Verified role sits at or above the bot\'s highest role (move the bot\'s role above it in Server Settings > Roles)';
  }
  return null;
}

async function manualVerify(interaction, ticket, reason) {
  // Grant first, record second: if the grant cannot happen, the ticket
  // stays pending and staff can fix the cause and click again.
  await interaction.deferReply({ ephemeral: true });
  const member = await interaction.guild.members.fetch(ticket.user_id).catch(() => null);
  if (!member) {
    return interaction.editReply('❌ Could not grant the Verified role: the member could not be found (they may have left the server). The ticket is unchanged.');
  }
  const alreadyVerified = Boolean(member.roles?.cache?.has?.(VERIFIED_ROLE_ID));
  if (!alreadyVerified) {
    const role = interaction.guild.roles.cache?.get?.(VERIFIED_ROLE_ID)
      || await interaction.guild.roles.fetch(VERIFIED_ROLE_ID).catch(() => null);
    const blocker = grantBlocker(interaction.guild, role);
    if (blocker) {
      return interaction.editReply('❌ Could not grant the Verified role: ' + blocker + '. The ticket is unchanged, fix this and try again.');
    }
    try {
      await member.roles.add(role, ('Manually verified via ticket #' + ticket.id
        + ' by staff ' + interaction.user.id + ': ' + reason).slice(0, 512));
    } catch (error) {
      console.error('[VerificationTickets] Verified role grant failed:', error);
      return interaction.editReply('❌ Discord rejected the Verified role grant (' + (error.message || 'unknown error') + '). The ticket is unchanged, fix this and try again.');
    }
  }
  // Explicit Unverified cleanup (idempotent); the guildMemberUpdate
  // handler in unverified-role.js would also catch the Verified gain,
  // but the verdict should not depend on that event alone. A failure
  // here does not undo the grant: log it and let the handler/backfill
  // reconcile.
  if (member.roles?.cache?.has?.(UNVERIFIED_ROLE_ID)) {
    await member.roles.remove(UNVERIFIED_ROLE_ID, 'Manually verified via ticket #' + ticket.id)
      .catch(error => console.error('[VerificationTickets] Unverified role removal failed:', error));
  }
  const updated = await recordVerdict(interaction, ticket, 'verified_manually', reason);
  await finishVerdict(interaction, updated, verdictCard(updated, 'Verified Manually ✅', 0x57f287, [
    '<@' + ticket.user_id + '>, a staff member has verified you and the Verified role has been granted. Welcome in!',
    '-# Decided by <@' + interaction.user.id + '>. Note: ' + sanitizeText(reason),
  ]), 'A staff member has verified you in Nations Roleplay: Remastered and the Verified role has been granted. Welcome in!');
  return interaction.editReply(alreadyVerified
    ? 'Member already had the Verified role; ticket recorded as verified manually (audit-logged).'
    : 'Verified role granted and ticket recorded as verified manually (audit-logged).');
}

async function handle(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'verification_tickets') {
    if (!interaction.inGuild()) return interaction.reply({ content: 'Use this command in the NRR server.', ephemeral: true });
    return postPanel(interaction);
  }
  if (!(interaction.isButton() || interaction.isModalSubmit()) || !interaction.customId?.startsWith(PREFIX)) return false;
  if (!interaction.inGuild()) return interaction.reply({ content: 'This ticket action only works in NRR.', ephemeral: true });

  if (interaction.isButton() && interaction.customId === PREFIX + 'open') {
    const blocker = await openBlocker(interaction);
    if (blocker) return interaction.reply({ content: blocker, ephemeral: true, allowedMentions: { parse: [] } });
    return interaction.showModal(ticketModal());
  }
  if (interaction.isModalSubmit() && interaction.customId === PREFIX + 'submit') {
    return submitTicket(interaction);
  }

  const [action, idText] = interaction.customId.slice(PREFIX.length).split(':');
  const id = Number(idText);
  if (!Number.isSafeInteger(id) || id < 1) {
    return interaction.reply({ content: 'Invalid ticket reference.', ephemeral: true });
  }
  const ticket = await findTicket(interaction.guildId, id);
  if (!ticket) return interaction.reply({ content: 'This ticket could not be found.', ephemeral: true });
  if (ticket.ticket_channel_id && interaction.channelId !== ticket.ticket_channel_id) {
    return interaction.reply({ content: 'This control can only be used in its ticket channel.', ephemeral: true });
  }
  const settings = await getSettings(interaction.guildId);
  const staff = isStaff(interaction, settings);
  if (!staff && interaction.user.id !== ticket.user_id) {
    return interaction.reply({ content: 'You do not have access to this ticket.', ephemeral: true });
  }
  const staffOnly = () => interaction.reply({
    content: 'Only the configured staff role or administrators can do that.', ephemeral: true,
  });

  if (action === 'claim') {
    if (!staff) return staffOnly();
    if (ticket.claimed_by) return interaction.reply({ content: 'This ticket has already been claimed.', ephemeral: true });
    await db.query(
      'UPDATE verification_tickets SET claimed_by=$1,updated_at=NOW() WHERE id=$2 AND guild_id=$3 AND claimed_by IS NULL',
      [interaction.user.id, id, interaction.guildId],
    );
    const updated = await findTicket(interaction.guildId, id);
    const member = await interaction.guild.members.fetch(updated.user_id).catch(() => null);
    if (!member) return interaction.reply({ content: 'Claimed. (Member has left the server.)', ephemeral: true });
    return interaction.update({
      components: [ticketCard(updated, member, settings)],
      flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] },
    });
  }
  if (action === 'close' || action === 'reopen') {
    if (!staff && action !== 'close') return staffOnly();
    const closing = action === 'close';
    if (closing && ticket.status !== 'pending') {
      return interaction.reply({ content: 'This ticket is no longer open.', ephemeral: true });
    }
    if (!closing && ticket.status === 'pending') {
      return interaction.reply({ content: 'This ticket is already open.', ephemeral: true });
    }
    // Reopening a denied ticket is the staff override for the cooldown:
    // status leaves 'denied', so it no longer blocks a future ticket.
    await db.query('UPDATE verification_tickets SET status=$1,updated_at=NOW() WHERE id=$2 AND guild_id=$3',
      [closing ? 'closed' : 'pending', id, interaction.guildId]);
    await setMemberAccess(interaction.channel, ticket.user_id, !closing).catch(() => {});
    const updated = await findTicket(interaction.guildId, id);
    const member = await interaction.guild.members.fetch(updated.user_id).catch(() => null);
    if (!member) {
      return interaction.reply({ content: closing ? 'Ticket closed.' : 'Ticket reopened.', ephemeral: true });
    }
    return interaction.update({
      components: [ticketCard(updated, member, settings)],
      flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] },
    });
  }
  if (action === 'transcript') {
    if (!staff) return staffOnly();
    return transcript(interaction, ticket);
  }
  if (action === 'verify' || action === 'deny') {
    if (!staff) return staffOnly();
    if (ticket.status !== 'pending') {
      return interaction.reply({ content: 'This ticket has already been closed or decided.', ephemeral: true });
    }
    return interaction.showModal(verdictModal(action, id));
  }
  if (action === 'verify-submit' || action === 'deny-submit') {
    if (!staff) return staffOnly();
    if (ticket.status !== 'pending') {
      return interaction.reply({ content: 'This ticket has already been closed or decided.', ephemeral: true });
    }
    const reason = interaction.fields.getTextInputValue('reason').trim();
    if (!reason || reason.length > 500) {
      return interaction.reply({ content: 'A reason is required (500 characters or fewer).', ephemeral: true });
    }
    if (action === 'verify-submit') return manualVerify(interaction, ticket, reason);
    await interaction.deferReply({ ephemeral: true });
    const updated = await recordVerdict(interaction, ticket, 'denied', reason);
    await finishVerdict(interaction, updated, verdictCard(updated, 'Cannot Verify ❌', 0xed4245, [
      '<@' + ticket.user_id + '>, staff could not verify you at this time.',
      '**Reason:** ' + sanitizeText(reason),
      '-# Decided by <@' + interaction.user.id + '>. You can open a new ticket in ' + DENIED_COOLDOWN_DAYS + ' days, or staff can reopen this one.',
    ]), 'Staff could not verify you in Nations Roleplay: Remastered at this time. Reason: ' + reason);
    return interaction.editReply('Ticket marked as cannot verify; the reason was shown to the member and stored.');
  }
  if (action === 'resolved') {
    if (!staff) return staffOnly();
    if (ticket.status !== 'pending') {
      return interaction.reply({ content: 'This ticket has already been closed or decided.', ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });
    const updated = await recordVerdict(interaction, ticket, 'resolved', null);
    await finishVerdict(interaction, updated, verdictCard(updated, 'Resolved ✅', 0x57f287, [
      '<@' + ticket.user_id + '> got verified with staff guidance. Marked resolved by <@' + interaction.user.id + '>.',
    ]), null);
    return interaction.editReply('Ticket marked as resolved normally.');
  }
  return interaction.reply({ content: 'Unknown ticket action.', ephemeral: true });
}

function handles(interaction) {
  return (interaction.isChatInputCommand() && interaction.commandName === 'verification_tickets')
    || ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId?.startsWith(PREFIX));
}

module.exports = {
  commands, migrate, handle, handles,
  // Exported for smoke tests.
  PREFIX, VERIFIED_ROLE_ID, UNVERIFIED_ROLE_ID, PANEL_ACCENT, DENIED_COOLDOWN_DAYS, SAFETY_LINE,
  DEFAULT_TICKET_CATEGORY_ID, DEFAULT_STAFF_ROLE_ID, PANEL_CHANNEL_ID,
  panel, ticketModal, verdictModal, ticketControls,
  isVerifiedMember, hasVerifiedRole, isStaff, validateSubmission, cooldownRemainingMs, channelNameFor,
};
