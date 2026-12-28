const {
  SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits,
  ContainerBuilder, TextDisplayBuilder, MessageFlags, ModalBuilder, TextInputBuilder,
  TextInputStyle, StringSelectMenuBuilder,
} = require('discord.js');
const db = require('./db');
const { config } = require('./config');
const { hasAssistantHosterManagerRole } = require('./access');

const PREFIX = 'creator:';
const MONITOR_CHANNEL_ID = '1576364401873653840';
const GREED_BOT_ID = '1149535834756874250';
const DEFAULT_DESTINATION_CHANNEL_ID = '1576364401873653840';
const DEFAULT_PING_ROLE_ID = '1333254974213455904';
const processing = new Set();

const commands = [new SlashCommandBuilder().setName('creator').setDescription('Open NRR Content Creator management.')];

function canManage(i) {
  return Boolean(i.memberPermissions?.has?.(PermissionFlagsBits.Administrator) || hasAssistantHosterManagerRole(i.member));
}
async function gate(i) {
  if (!i.inGuild() || !i.guild) { await i.reply({ content: 'Use this command in NRR.', ephemeral: true }); return false; }
  if (!canManage(i)) { await i.reply({ content: 'Administrator or Assistant Hoster Manager access required.', ephemeral: true, allowedMentions: { parse: [] } }); return false; }
  return true;
}
function box(title, body) {
  const c = new ContainerBuilder().setAccentColor(0x2b2d31);
  c.addTextDisplayComponents(new TextDisplayBuilder().setContent(title), new TextDisplayBuilder().setContent(body));
  return c;
}
function panel() {
  const c = box('## 🎬 NRR Content Creator Program', 'Manage Creator Feed settings.\n\nGreed Bot is the source of truth for creator detection. Every valid TikTok or YouTube upload it posts in the private monitoring channel is forwarded automatically; NRR does not require a separate creator registration.');
  c.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(PREFIX + 'list').setLabel('Registry').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(PREFIX + 'add').setLabel('Add creator').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(PREFIX + 'settings').setLabel('Feed settings').setStyle(ButtonStyle.Secondary),
  ));
  return c;
}
async function migrate() {
  await db.query("CREATE TABLE IF NOT EXISTS creator_accounts(id BIGSERIAL PRIMARY KEY,guild_id TEXT NOT NULL,creator_name TEXT NOT NULL,platform TEXT NOT NULL CHECK(platform IN ('youtube','tiktok')),handle TEXT NOT NULL,active BOOLEAN NOT NULL DEFAULT TRUE,last_seen TIMESTAMPTZ,UNIQUE(guild_id,platform,handle))");
  await db.query('CREATE TABLE IF NOT EXISTS creator_feed_settings(guild_id TEXT PRIMARY KEY,destination_channel_id TEXT NOT NULL,ping_role_id TEXT NOT NULL)');
  await db.query('CREATE TABLE IF NOT EXISTS creator_videos(guild_id TEXT NOT NULL,platform TEXT NOT NULL,video_id TEXT NOT NULL,creator_name TEXT NOT NULL,handle TEXT NOT NULL,title TEXT NOT NULL,url TEXT NOT NULL,thumbnail TEXT,published_at TIMESTAMPTZ,message_id TEXT,channel_id TEXT,detected_at TIMESTAMPTZ DEFAULT NOW(),PRIMARY KEY(guild_id,platform,video_id))');
  await db.query("CREATE TABLE IF NOT EXISTS creator_publish_jobs(id UUID PRIMARY KEY,guild_id TEXT NOT NULL,platform TEXT NOT NULL,video_id TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('sending','sent','failed','uncertain')),message_id TEXT,channel_id TEXT,error TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW())");
  await db.query("CREATE UNIQUE INDEX IF NOT EXISTS creator_publish_sending_uncertain_idx ON creator_publish_jobs(guild_id,platform,video_id) WHERE status IN ('sending','uncertain')");
  await db.query('INSERT INTO creator_feed_settings(guild_id,destination_channel_id,ping_role_id) VALUES($1,$2,$3) ON CONFLICT(guild_id) DO UPDATE SET destination_channel_id=EXCLUDED.destination_channel_id', [config.guildId || '', DEFAULT_DESTINATION_CHANNEL_ID, DEFAULT_PING_ROLE_ID]);
}
function extractLabel(content, label) {
  const match = String(content || '').match(new RegExp('(?:^|\\n)\\s*' + label + '\\s*:\\s*(https?://[^\\s<>]+|[^\\r\\n]+)', 'i'));
  return match ? match[1].trim().replace(/[)>.,]+$/, '') : null;
}
function extractVideoUrl(content) {
  const urls = String(content || '').match(/https?:\/\/[^\s<>]+/gi) || [];
  return urls.map(v => v.replace(/[)>.,]+$/, '')).find(v => /(?:tiktok\.com\/@[^/]+\/video\/\d+|youtube\.com\/(?:watch\?v=|shorts\/)|youtu\.be\/)/i.test(v)) || null;
}
function videoIdFrom(platform, url, content) {
  const labelled = String(content || '').match(/(?:^|\n)\s*Video ID\s*:\s*([A-Za-z0-9_-]+)/i)?.[1];
  if (labelled) return labelled;
  if (platform === 'tiktok') return url?.match(/\/video\/(\d+)/i)?.[1] || null;
  return url?.match(/(?:[?&]v=|\/shorts\/|youtu\.be\/)([A-Za-z0-9_-]{6,})/i)?.[1] || null;
}
function cleanTextLines(content) {
  return String(content || '').replace(/<@!?&?\d+>/g, ' ').split(/\r?\n/).map(x => x.trim()).filter(Boolean)
    .filter(x => !/^Posted!\s*/i.test(x))
    .filter(x => !/^(?:Creator Avatar|Creator Profile|Video ID|Platform|Published|Video Type|Thumbnail)\s*:/i.test(x))
    .filter(x => !/^https?:\/\//i.test(x)).filter(x => !/https?:\/\//i.test(x))
    .filter(x => !/^@Content Ping\b/i.test(x));
}
function normalizeTikTokHandle(value) {
  const text = String(value || '').trim();
  const fromUrl = text.match(/tiktok\.com\/@?([^/?#]+)/i)?.[1];
  return (fromUrl || text.replace(/^@/, '').replace(/^https?:\/\//i, '')).replace(/^@/, '').split(/[/?#]/)[0].toLowerCase();
}
function normalizeYouTubeChannel(value) {
  const text = String(value || '').trim();
  const channel = text.match(/youtube\.com\/channel\/([^/?#]+)/i)?.[1];
  const handle = text.match(/youtube\.com\/@([^/?#]+)/i)?.[1];
  return (channel || (handle ? '@' + handle : text.replace(/^https?:\/\//i, ''))).replace(/\/$/, '').toLowerCase();
}
function matchesAccount(account, platform, profileUrl, postedName) {
  const stored = platform === 'tiktok' ? normalizeTikTokHandle(account.handle) : normalizeYouTubeChannel(account.handle);
  const incoming = platform === 'tiktok' ? normalizeTikTokHandle(profileUrl) : normalizeYouTubeChannel(profileUrl);
  if (stored && incoming && stored === incoming) return true;
  return String(account.creator_name || '').trim().toLowerCase() === String(postedName || '').trim().toLowerCase();
}
function parseGreedMessage(message) {
  const content = String(message.content || '');
  const embeds = Array.isArray(message.embeds) ? message.embeds : [];
  // Greed may put metadata in Discord embed fields instead of message.content.
  // Normalize both sources before parsing so either message format is supported.
  const embedText = embeds.flatMap(embed => [
    embed.title,
    embed.description,
    embed.url,
    embed.author?.name,
    embed.author?.url,
    embed.footer?.text,
    ...(Array.isArray(embed.fields) ? embed.fields.flatMap(field => [field.name, field.value]) : []),
  ]).filter(value => typeof value === 'string' && value.trim()).join('\n');
  const sourceText = [content, embedText].filter(Boolean).join('\n');
  const platformText = sourceText.match(/(?:^|\n)\s*Platform\s*:\s*(TikTok|YouTube)/i)?.[1];
  const url = extractVideoUrl(sourceText)
    || embeds.map(e => e.url).find(v => typeof v === 'string' && /(?:tiktok\.com|youtube\.com|youtu\.be)/i.test(v))
    || null;
  const platform = (platformText || (url && /tiktok\.com/i.test(url) ? 'TikTok' : 'YouTube')).toLowerCase();
  if (!url || !['tiktok', 'youtube'].includes(platform)) return null;
  const postedName = sourceText.match(/Posted!\s*([^\r\n]+)/i)?.[1]?.trim()
    || embeds.map(e => e.author?.name).find(Boolean)
    || null;
  const profileUrl = extractLabel(sourceText, 'Creator Profile')
    || embeds.map(e => e.author?.url).find(v => typeof v === 'string' && /^https:\/\//i.test(v))
    || null;
  const thumbnail = extractLabel(sourceText, 'Thumbnail')
    || embeds.map(e => e.image?.url || e.thumbnail?.url).find(v => typeof v === 'string' && /^https:\/\//i.test(v))
    || null;
  const videoId = videoIdFrom(platform, url, sourceText);
  if (!videoId) return null;
  const lines = cleanTextLines(sourceText);
  const title = lines[0] || embeds.find(e => e.title)?.title || postedName || 'New upload';
  return {
    platform, videoId: String(videoId), creatorName: postedName, profileUrl,
    title: String(title).slice(0, 240), description: lines.slice(1).join('\n').slice(0, 1800),
    url, thumbnail: thumbnail && /^https:\/\//i.test(thumbnail) ? thumbnail : null,
  };
}
async function findRegisteredCreator(guildId, video) {
  const result = await db.query('SELECT * FROM creator_accounts WHERE guild_id=$1 AND platform=$2 AND active=true ORDER BY id', [guildId, video.platform]);
  return result.rows.find(a => matchesAccount(a, video.platform, video.profileUrl, video.creatorName)) || null;
}
async function publish(client, guildId, creator, video) {
  const settings = (await db.query('SELECT * FROM creator_feed_settings WHERE guild_id=$1', [guildId])).rows[0]
    || { destination_channel_id: DEFAULT_DESTINATION_CHANNEL_ID, ping_role_id: DEFAULT_PING_ROLE_ID };
  const channel = await client.channels.fetch(settings.destination_channel_id).catch(() => null);
  if (!channel?.send) throw new Error('Configured Creator Feed destination is unavailable.');
  const role = settings.ping_role_id ? await client.guilds.fetch(guildId).then(g => g.roles.fetch(settings.ping_role_id)).catch(() => null) : null;
  if (settings.ping_role_id && !role) throw new Error('Configured Creator Feed notification role is unavailable.');

  const duplicate = await db.query(
    "SELECT 1 FROM creator_videos WHERE guild_id=$1 AND platform=$2 AND video_id=$3 UNION ALL SELECT 1 FROM creator_publish_jobs WHERE guild_id=$1 AND platform=$2 AND video_id=$3 AND status IN ('sending','sent','uncertain') LIMIT 1",
    [guildId, video.platform, video.videoId],
  );
  if (duplicate.rowCount) return { duplicate: true };

  const crypto = require('crypto');
  const jobId = crypto.randomUUID();
  try {
    await db.query("INSERT INTO creator_publish_jobs(id,guild_id,platform,video_id,status) VALUES($1,$2,$3,$4,'sending')", [jobId, guildId, video.platform, video.videoId]);
  } catch (error) {
    if (error.code === '23505') return { duplicate: true };
    throw error;
  }

  const label = video.platform === 'youtube' ? 'YouTube' : 'TikTok';
  const icon = video.platform === 'youtube' ? '▶️' : '🎵';
  const safe = value => String(value || '').replace(/([*_~|])/g, '\\$1');
  const container = new ContainerBuilder().setAccentColor(0x2b2d31);
  const ping = role ? '<@&' + role.id + '>\n\n' : '';
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    ping + '**' + safe(creator.creator_name) + '**\n\n(' + label + ': ' + safe(video.title) + ')\n\n[Watch Here](' + video.url + ')',
  ));
  if (video.thumbnail) {
    try { container.addMediaGalleryComponents(g => g.addItems(item => item.setURL(video.thumbnail))); }
    catch (error) { console.warn('[CreatorFeed] Thumbnail could not be attached:', error.message); }
  }
  container.addTextDisplayComponents(new TextDisplayBuilder().setContent('-# ' + icon + ' ' + label + ' · Official NRR Content Creator'));

  let sent;
  try {
    sent = await channel.send({
      components: [container], flags: MessageFlags.IsComponentsV2,
      allowedMentions: role ? { parse: [], roles: [role.id] } : { parse: [] },
    });
  } catch (error) {
    await db.query("UPDATE creator_publish_jobs SET status='uncertain',error=$2,updated_at=NOW() WHERE id=$1", [jobId, String(error.message || error).slice(0, 500)]).catch(() => {});
    throw error;
  }
  await db.query("UPDATE creator_publish_jobs SET status='sent',message_id=$2,channel_id=$3,updated_at=NOW() WHERE id=$1", [jobId, sent.id, channel.id]);
  await db.query(
    'INSERT INTO creator_videos(guild_id,platform,video_id,creator_name,handle,title,url,thumbnail,published_at,message_id,channel_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,NOW(),$9,$10) ON CONFLICT(guild_id,platform,video_id) DO UPDATE SET creator_name=EXCLUDED.creator_name,title=EXCLUDED.title,url=EXCLUDED.url,thumbnail=EXCLUDED.thumbnail,message_id=EXCLUDED.message_id,channel_id=EXCLUDED.channel_id',
    [guildId, video.platform, video.videoId, creator.creator_name, creator.handle, video.title, video.url, video.thumbnail, sent.id, channel.id],
  );
  return { duplicate: false, message: sent, channel };
}
async function handleMessage(message) {
  if (!message?.guildId || message.channelId !== MONITOR_CHANNEL_ID || message.author?.id !== GREED_BOT_ID) return false;
  const video = parseGreedMessage(message);
  if (!video) { console.warn('[CreatorFeed] Unrecognized Greed upload message:', message.id); return true; }
  // Greed's dashboard owns creator monitoring. Do not gate forwarding on NRR's legacy creator registry.
  const profileHandle = video.profileUrl?.match(/tiktok\.com\/@([^/?#]+)/i)?.[1]
    || video.profileUrl?.match(/youtube\.com\/@([^/?#]+)/i)?.[1]
    || null;
  const creator = {
    creator_name: video.creatorName || (profileHandle ? '@' + profileHandle : video.platform === 'tiktok' ? 'TikTok Creator' : 'YouTube Creator'),
    handle: video.profileUrl || profileHandle || video.videoId,
  };
  const key = message.guildId + ':' + video.platform + ':' + video.videoId;
  if (processing.has(key)) return true;
  processing.add(key);
  try {
    const result = await publish(message.client, message.guildId, creator, video);
    if (!result.duplicate) console.info('[CreatorFeed] Published', video.platform, video.videoId, 'for', creator.creator_name);
  } catch (error) {
    console.error('[CreatorFeed] Could not publish Greed upload:', video.platform, video.videoId, error);
  } finally { processing.delete(key); }
  return true;
}
function addModal(i, account = null) {
  const modal = new ModalBuilder().setCustomId(PREFIX + (account ? 'edit-modal:' + account.id : 'add-modal')).setTitle(account ? 'Edit Creator Account' : 'Register Creator Account');
  for (const [id, label, value] of [
    ['creator', 'Creator display name', account?.creator_name || ''],
    ['platform', 'Platform: youtube or tiktok', account?.platform || ''],
    ['handle', 'Account URL, channel ID or @username', account?.handle || ''],
  ]) {
    const input = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(200);
    if (value) input.setValue(value);
    modal.addComponents(new ActionRowBuilder().addComponents(input));
  }
  if (account) modal.addComponents(new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId('active').setLabel('Monitoring active? true or false').setStyle(TextInputStyle.Short).setRequired(true).setValue(String(account.active)),
  ));
  return i.showModal(modal);
}
async function registry(i) {
  const r = await db.query('SELECT id,creator_name,platform,handle,active FROM creator_accounts WHERE guild_id=$1 ORDER BY creator_name', [i.guildId]);
  const lines = r.rows.map(x => '**' + x.creator_name + '** · ' + x.platform + ' · ' + x.handle + ' · ' + (x.active ? 'Active' : 'Paused') + ' · #' + x.id);
  const c = box('## Creator Registry', lines.length ? lines.join('\n').slice(0, 3500) : 'No creators are registered yet.');
  if (r.rows.length) {
    const options = r.rows.slice(0, 25).map(x => ({ label: (x.creator_name + ' · ' + x.platform).slice(0, 100), value: String(x.id) }));
    c.addActionRowComponents(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(PREFIX + 'manage').setPlaceholder('Edit or pause a creator').addOptions(options)));
    c.addActionRowComponents(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(PREFIX + 'remove').setPlaceholder('Remove a creator').addOptions(options)));
  }
  return i.reply({ components: [c], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
}
async function handle(i) {
  if (i.isChatInputCommand() && i.commandName === 'creator') {
    if (!await gate(i)) return true;
    return i.reply({ components: [panel()], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
  if (!(i.isButton() || i.isStringSelectMenu() || i.isModalSubmit()) || !i.customId?.startsWith(PREFIX)) return false;
  if (!await gate(i)) return true;

  if (i.isButton()) {
    const action = i.customId.slice(PREFIX.length);
    if (action === 'list') return registry(i);
    if (action === 'add') return addModal(i);
    if (action === 'settings') {
      const s = (await db.query('SELECT * FROM creator_feed_settings WHERE guild_id=$1', [i.guildId])).rows[0];
      const modal = new ModalBuilder().setCustomId(PREFIX + 'settings-modal').setTitle('Creator Feed Settings');
      for (const [id, label, value] of [
        ['channel', 'Public feed destination channel ID', s?.destination_channel_id || DEFAULT_DESTINATION_CHANNEL_ID],
        ['role', 'Notification role ID (optional)', s?.ping_role_id || DEFAULT_PING_ROLE_ID],
      ]) {
        const input = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short).setRequired(id === 'channel').setMaxLength(22);
        if (value) input.setValue(value);
        modal.addComponents(new ActionRowBuilder().addComponents(input));
      }
      return i.showModal(modal);
    }
  }
  if (i.isStringSelectMenu() && i.customId === PREFIX + 'manage') {
    const a = (await db.query('SELECT * FROM creator_accounts WHERE id=$1 AND guild_id=$2', [Number(i.values[0]), i.guildId])).rows[0];
    if (!a) return i.reply({ content: 'Creator account not found.', ephemeral: true });
    return addModal(i, a);
  }
  if (i.isStringSelectMenu() && i.customId === PREFIX + 'remove') {
    await db.query('DELETE FROM creator_accounts WHERE id=$1 AND guild_id=$2', [Number(i.values[0]), i.guildId]);
    return i.update({ components: [box('## Creator removed', 'The selected creator account is no longer eligible for automatic feed posts.')], flags: MessageFlags.IsComponentsV2 | MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
  if (i.isModalSubmit() && i.customId === PREFIX + 'add-modal') {
    const name = i.fields.getTextInputValue('creator').trim();
    const platform = i.fields.getTextInputValue('platform').trim().toLowerCase();
    const handle = i.fields.getTextInputValue('handle').trim();
    if (!name || !['youtube', 'tiktok'].includes(platform) || !handle || handle.length > 200) return i.reply({ content: 'Enter a creator name, platform (youtube or tiktok), and account identifier.', ephemeral: true });
    await db.query('INSERT INTO creator_accounts(guild_id,creator_name,platform,handle,active,last_seen) VALUES($1,$2,$3,$4,true,NOW()) ON CONFLICT(guild_id,platform,handle) DO UPDATE SET creator_name=EXCLUDED.creator_name,active=true', [i.guildId, name, platform, handle]);
    return i.reply({ content: 'Creator registered. Greed uploads from this account can now be forwarded to the public feed.', ephemeral: true });
  }
  if (i.isModalSubmit() && i.customId.startsWith(PREFIX + 'edit-modal:')) {
    const id = Number(i.customId.slice((PREFIX + 'edit-modal:').length));
    const name = i.fields.getTextInputValue('creator').trim();
    const platform = i.fields.getTextInputValue('platform').trim().toLowerCase();
    const handle = i.fields.getTextInputValue('handle').trim();
    const activeText = i.fields.getTextInputValue('active').trim().toLowerCase();
    if (!name || !['youtube', 'tiktok'].includes(platform) || !handle || !['true', 'false'].includes(activeText)) return i.reply({ content: 'Check the creator name, platform, account identifier, and active value (true/false).', ephemeral: true });
    await db.query('UPDATE creator_accounts SET creator_name=$1,platform=$2,handle=$3,active=$4,last_seen=NOW() WHERE id=$5 AND guild_id=$6', [name, platform, handle, activeText === 'true', id, i.guildId]);
    return i.reply({ content: 'Creator account updated.', ephemeral: true });
  }
  if (i.isModalSubmit() && i.customId === PREFIX + 'settings-modal') {
    const channelId = i.fields.getTextInputValue('channel').trim();
    const roleId = i.fields.getTextInputValue('role').trim();
    if (!/^\d{17,22}$/.test(channelId) || (roleId && !/^\d{17,22}$/.test(roleId))) return i.reply({ content: 'Enter a valid destination channel ID and an optional valid role ID.', ephemeral: true });
    const channel = await i.guild.channels.fetch(channelId).catch(() => null);
    const role = roleId ? await i.guild.roles.fetch(roleId).catch(() => null) : null;
    if (!channel?.isTextBased() || !channel.send || (roleId && !role)) return i.reply({ content: 'The destination channel or notification role could not be found.', ephemeral: true });
    await db.query('INSERT INTO creator_feed_settings(guild_id,destination_channel_id,ping_role_id) VALUES($1,$2,$3) ON CONFLICT(guild_id) DO UPDATE SET destination_channel_id=EXCLUDED.destination_channel_id,ping_role_id=EXCLUDED.ping_role_id', [i.guildId, channelId, roleId]);
    return i.reply({ content: 'Creator Feed settings saved.', ephemeral: true });
  }
  return true;
}
function handles(i) {
  return (i.isChatInputCommand() && i.commandName === 'creator')
    || ((i.isButton() || i.isStringSelectMenu() || i.isModalSubmit()) && i.customId?.startsWith(PREFIX));
}
module.exports = { commands, migrate, handle, handles, handleMessage };
