const { SlashCommandBuilder, PermissionFlagsBits, Routes } = require('discord.js');
const sharp = require('sharp');
const db = require('./db');
const { config } = require('./config');
const { isSuperuser } = require('./access');
const ACCESS_ROLES = new Set(['1566684707377119232', '1102294809147879465']);
const POSITION_ANCHOR_ID = '1553816571435163719';
const commands = [
  new SlashCommandBuilder().setName('booster-role-create').setDescription('Create your personal NRR booster role.')
    .addStringOption(o => o.setName('name').setDescription('Your role name.').setRequired(true).setMaxLength(100))
    .addStringOption(o => o.setName('color').setDescription('Primary hex color, e.g. #5865F2.').setRequired(true).setMaxLength(7))
    .addStringOption(o => o.setName('icon_emoji').setDescription('One Unicode or custom emoji.').setMaxLength(100))
    .addAttachmentOption(o => o.setName('icon_image').setDescription('Optional role icon image.'))
    .addStringOption(o => o.setName('secondary_color').setDescription('Optional second hex color for a gradient.').setMaxLength(7)),
  new SlashCommandBuilder().setName('booster-role-share').setDescription('Give or remove another member access to your role.')
    .addUserOption(o => o.setName('member').setDescription('Member to share your role with.').setRequired(true))
    .addStringOption(o => o.setName('action').setDescription('Add or remove role access.').setRequired(true)
      .addChoices({ name: 'Add access', value: 'add' }, { name: 'Remove access', value: 'remove' })),
  new SlashCommandBuilder().setName('booster-role-edit').setDescription('Edit your personal NRR booster role.')
    .addStringOption(o => o.setName('name').setDescription('New role name.').setMaxLength(100))
    .addStringOption(o => o.setName('color').setDescription('New primary hex color.').setMaxLength(7))
    .addStringOption(o => o.setName('secondary_color').setDescription('Optional second hex color for a gradient.').setMaxLength(7))
    .addStringOption(o => o.setName('icon_emoji').setDescription('Replace the role icon with one emoji.').setMaxLength(100))
    .addAttachmentOption(o => o.setName('icon_image').setDescription('Replace the role icon with an image.')),
  new SlashCommandBuilder().setName('booster-role-delete').setDescription('Delete your personal NRR booster role.'),
];
async function migrate() {
  await db.query(`CREATE TABLE IF NOT EXISTS nrr_booster_roles (
    guild_id TEXT NOT NULL, owner_id TEXT NOT NULL, role_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (guild_id, owner_id), UNIQUE (guild_id, role_id)
  )`);
}
async function getOwnedRole(guildId, ownerId, guild) {
  const r = await db.query('SELECT role_id FROM nrr_booster_roles WHERE guild_id=$1 AND owner_id=$2', [guildId, ownerId]);
  if (!r.rows[0]) return null;
  const role = await guild.roles.fetch(r.rows[0].role_id).catch(() => null);
  if (!role) { await db.query('DELETE FROM nrr_booster_roles WHERE guild_id=$1 AND owner_id=$2', [guildId, ownerId]); return null; }
  return role;
}
function hex(value, label) {
  const raw = String(value || '').trim();
  if (!/^#?[0-9a-fA-F]{6}$/.test(raw)) throw new Error(label + ' must be a six-digit hex color, such as #5865F2.');
  return parseInt(raw.replace('#', ''), 16);
}
async function access(i) {
  if (!config.guildId || i.guildId !== config.guildId || !i.guild) {
    await i.reply({ content: '❌ Booster roles are available only inside NRR.', ephemeral: true }); return null;
  }
  const m = await i.guild.members.fetch(i.user.id).catch(() => null);
  const roleAccess = [...ACCESS_ROLES].some(id => m?.roles.cache.has(id));
  if (!m || (!isSuperuser(m) && !m.premiumSince && !roleAccess)) {
    await i.reply({ content: '❌ You need an active NRR boost or an authorized booster-perk role.', ephemeral: true }); return null;
  }
  return m;
}
async function requireBot(guild, role = null) {
  const bot = guild.members.me || await guild.members.fetchMe();
  if (!bot.permissions.has(PermissionFlagsBits.ManageRoles)) throw new Error('I need Manage Roles permission to manage booster roles.');
  if (role && bot.roles.highest.comparePositionTo(role) <= 0) throw new Error('My highest role must be above your booster role before I can manage it.');
  return bot;
}
async function roleIcon(i) {
  const attachment = i.options.getAttachment('icon_image');
  const raw = String(i.options.getString('icon_emoji') || '').trim();
  if (attachment && raw) throw new Error('Choose either an icon image or an emoji, not both.');
  let url = attachment?.url || null;
  if (raw) {
    const custom = raw.match(/^<(a?):([A-Za-z0-9_]{2,32}):(\d{17,22})>$/);
    if (custom) url = 'https://cdn.discordapp.com/emojis/' + custom[3] + '.' + (custom[1] ? 'gif' : 'png') + '?size=128&quality=lossless';
    else {
      const parts = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(raw)];
      if (parts.length !== 1 || !/[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(raw)) throw new Error('Enter one Unicode emoji or provide a custom emoji/image.');
      return { unicodeEmoji: raw };
    }
  }
  if (!url) return {};
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(parsed.hostname)) throw new Error('Role icons must be Discord-hosted images or custom emojis.');
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('I could not retrieve that role icon.');
  const source = Buffer.from(await response.arrayBuffer());
  if (!source.length || source.length > 10 * 1024 * 1024) throw new Error('The role icon image is empty or too large.');
  const buffer = await sharp(source).rotate().resize(64, 64, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
  if (buffer.length > 256 * 1024) throw new Error('The processed role icon exceeds Discord’s 256 KB limit.');
  return { icon: buffer };
}
async function gradient(role, primary, secondary) {
  await role.guild.client.rest.patch(Routes.guildRole(role.guild.id, role.id), {
    body: { colors: { primary_color: primary, secondary_color: secondary, tertiary_color: null } },
  });
}
async function create(i) {
  const member = await access(i); if (!member) return;
  if (await getOwnedRole(i.guildId, member.id, i.guild)) return i.reply({ content: '❌ You already have a booster role. Use /booster-role-edit or /booster-role-delete first.', ephemeral: true });
  const name = String(i.options.getString('name', true)).trim();
  if (!name || name.length > 100 || /@everyone|@here/.test(name)) return i.reply({ content: '❌ Enter a valid role name (1–100 characters).', ephemeral: true });
  let primary, secondary, icon;
  try {
    primary = hex(i.options.getString('color', true), 'Primary color');
    const second = i.options.getString('secondary_color');
    secondary = second ? hex(second, 'Secondary color') : null;
    icon = await roleIcon(i);
    if ((icon.icon || icon.unicodeEmoji) && !i.guild.features.includes('ROLE_ICONS')) {
      throw new Error('This server does not currently have the ROLE_ICONS feature required for role icons.');
    }
    if (secondary !== null && !i.guild.features.includes('ENHANCED_ROLE_COLORS')) {
      throw new Error('This server does not currently have the ENHANCED_ROLE_COLORS feature required for gradient roles.');
    }
  } catch (e) { return i.reply({ content: '❌ ' + e.message, ephemeral: true }); }
  const anchor = await i.guild.roles.fetch(POSITION_ANCHOR_ID).catch(() => null);
  if (!anchor) return i.reply({ content: '❌ I could not find the configured role-position anchor. Please contact an administrator.', ephemeral: true });
  try {
    const bot = await requireBot(i.guild);
    if (anchor.position <= 1 || bot.roles.highest.position <= anchor.position) throw new Error('The bot’s highest role must be above the configured anchor role, and the anchor must have room below it.');
    await i.deferReply({ ephemeral: true });
    const role = await i.guild.roles.create({ name, color: primary, permissions: [], ...icon, reason: 'NRR booster role created for ' + i.user.tag });
    try {
      await role.setPosition(anchor.position - 1);
      if (secondary !== null) await gradient(role, primary, secondary);
      await member.roles.add(role, 'Assign personal booster role to its owner');
      await db.query('INSERT INTO nrr_booster_roles(guild_id,owner_id,role_id) VALUES($1,$2,$3)', [i.guildId, member.id, role.id]);
    } catch (e) { await role.delete('Rollback incomplete booster role setup').catch(() => {}); throw e; }
    return i.editReply({ content: '✅ Your booster role **' + name + '** has been created below the configured role and assigned to you. Use /booster-role-share to share it with members.' });
  } catch (e) {
    console.error('[BoosterRoles] create failed:', e);
    const note = secondary !== null ? ' Gradient colors may require the server’s relevant Discord boost level and role-color feature.' : '';
    return (i.deferred ? i.editReply({ content: '❌ ' + e.message + note }) : i.reply({ content: '❌ ' + e.message + note, ephemeral: true })).catch(() => {});
  }
}
async function share(i) {
  const member = await access(i); if (!member) return;
  const role = await getOwnedRole(i.guildId, member.id, i.guild);
  if (!role) return i.reply({ content: '❌ You have not created a booster role yet. Use /booster-role-create first.', ephemeral: true });
  const user = i.options.getUser('member', true), action = i.options.getString('action', true);
  if (user.bot || user.id === member.id) return i.reply({ content: '❌ Choose another human server member.', ephemeral: true });
  const target = await i.guild.members.fetch(user.id).catch(() => null);
  if (!target) return i.reply({ content: '❌ That member is no longer in NRR.', ephemeral: true });
  try {
    await requireBot(i.guild, role);
    if (action === 'add') await target.roles.add(role, 'Shared by the booster role owner');
    else await target.roles.remove(role, 'Booster role access removed by its owner');
    return i.reply({ content: action === 'add' ? '✅ <@' + target.id + '> can now use your role.' : '➖ <@' + target.id + '> no longer has your role.', ephemeral: true, allowedMentions: { parse: [] } });
  } catch (e) { return i.reply({ content: '❌ ' + e.message, ephemeral: true }); }
}
async function edit(i) {
  const member = await access(i); if (!member) return;
  const role = await getOwnedRole(i.guildId, member.id, i.guild);
  if (!role) return i.reply({ content: '❌ You have not created a booster role yet. Use /booster-role-create first.', ephemeral: true });
  const name = i.options.getString('name'), primaryRaw = i.options.getString('color'), secondRaw = i.options.getString('secondary_color');
  const image = i.options.getAttachment('icon_image'), emoji = i.options.getString('icon_emoji');
  if (!name && !primaryRaw && !secondRaw && !image && !emoji) return i.reply({ content: '❌ Provide at least one property to update.', ephemeral: true });
  if (name && (!name.trim() || name.trim().length > 100 || /@everyone|@here/.test(name))) return i.reply({ content: '❌ Enter a valid role name (1–100 characters).', ephemeral: true });
  if (image && emoji) return i.reply({ content: '❌ Choose either an icon image or an emoji, not both.', ephemeral: true });
  try {
    await requireBot(i.guild, role);
    const changes = {};
    if (name) changes.name = name.trim();
    if (image || emoji) {
      const icon = await roleIcon(i);
      if ((icon.icon || icon.unicodeEmoji) && !i.guild.features.includes('ROLE_ICONS')) throw new Error('This server does not currently have the ROLE_ICONS feature required for role icons.');
      Object.assign(changes, icon);
    }
    if (Object.keys(changes).length) await role.edit(changes, 'Updated by its booster role owner');
    if (primaryRaw || secondRaw) {
      const primary = primaryRaw ? hex(primaryRaw, 'Primary color') : role.color;
      if (secondRaw) {
        if (!i.guild.features.includes('ENHANCED_ROLE_COLORS')) throw new Error('This server does not currently have the ENHANCED_ROLE_COLORS feature required for gradient roles.');
        await gradient(role, primary, hex(secondRaw, 'Secondary color'));
      } else await role.setColor(primary, 'Updated by its booster role owner');
    }
    return i.reply({ content: '✅ Your booster role has been updated.', ephemeral: true });
  } catch (e) {
    console.error('[BoosterRoles] edit failed:', e);
    return i.reply({ content: '❌ ' + e.message + ' Gradient colors may require the server’s relevant Discord boost level and role-color feature.', ephemeral: true }).catch(() => {});
  }
}
async function remove(i) {
  const member = await access(i); if (!member) return;
  const role = await getOwnedRole(i.guildId, member.id, i.guild);
  if (!role) return i.reply({ content: '❌ You do not have a booster role to delete.', ephemeral: true });
  try {
    await requireBot(i.guild, role);
    await role.delete('Deleted by its booster role owner');
    await db.query('DELETE FROM nrr_booster_roles WHERE guild_id=$1 AND owner_id=$2', [i.guildId, member.id]);
    return i.reply({ content: '🗑️ Your booster role has been deleted.', ephemeral: true });
  } catch (e) { return i.reply({ content: '❌ ' + e.message, ephemeral: true }).catch(() => {}); }
}
function handles(i) { return i.isChatInputCommand() && ['booster-role-create','booster-role-share','booster-role-edit','booster-role-delete'].includes(i.commandName); }
async function handleInteraction(i) {
  if (!handles(i)) return false;
  if (i.commandName === 'booster-role-create') return create(i);
  if (i.commandName === 'booster-role-share') return share(i);
  if (i.commandName === 'booster-role-edit') return edit(i);
  if (i.commandName === 'booster-role-delete') return remove(i);
  return false;
}
module.exports = { commands, migrate, getOwnedRole, handles, handleInteraction };
