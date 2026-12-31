'use strict';

const { PermissionFlagsBits } = require('discord.js');
const db = require('./db');
const archive = require('./nrr-2026-recap/archive');
const { YEAR_START, YEAR_END } = require('./og-2026-logic');

const PAGE_SIZE = 100;
const PAGE_DELAY_MS = 200;

async function ensureTables() {
  await db.query(
    'CREATE TABLE IF NOT EXISTS nrr_og_2026_messages (message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL);' +
    'CREATE INDEX IF NOT EXISTS idx_nrr_og_2026_rank ON nrr_og_2026_messages(guild_id,author_id);' +
    'CREATE TABLE IF NOT EXISTS nrr_og_2026_channel_progress (guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, channel_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'pending\', cursor_id TEXT, scanned_count BIGINT NOT NULL DEFAULT 0, last_error TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(guild_id,channel_id));'
  );
}

async function scanChannel(guild, channel, onProgress) {
  const botMember = guild.members.me || await guild.members.fetchMe();
  const permissions = channel.permissionsFor(botMember);
  if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) return { skipped: true };

  const previous = await db.query(
    'SELECT status,cursor_id FROM nrr_og_2026_channel_progress WHERE guild_id=$1 AND channel_id=$2',
    [guild.id, channel.id]
  );
  if (previous.rows[0]?.status === 'completed') return { completed: true };

  let before = previous.rows[0]?.cursor_id || undefined;
  let scanned = 0;
  let pages = 0;
  while (true) {
    const page = await channel.messages.fetch({ limit: PAGE_SIZE, ...(before ? { before } : {}) });
    pages += 1;
    if (!page.size) {
      await db.query(
        'INSERT INTO nrr_og_2026_channel_progress(guild_id,channel_id,channel_name,status,cursor_id,scanned_count,updated_at) VALUES($1,$2,$3,\'completed\',$4,$5,NOW()) ON CONFLICT(guild_id,channel_id) DO UPDATE SET status=\'completed\',cursor_id=EXCLUDED.cursor_id,scanned_count=nrr_og_2026_channel_progress.scanned_count+EXCLUDED.scanned_count,updated_at=NOW()',
        [guild.id, channel.id, channel.name, before || null, scanned]
      );
      return { completed: true, scanned };
    }

    const rows = [];
    let reachedStart = false;
    for (const message of page.values()) {
      if (message.createdTimestamp < YEAR_START) { reachedStart = true; continue; }
      if (message.createdTimestamp >= YEAR_END || message.author?.bot || message.webhookId) continue;
      rows.push({
        message_id: message.id,
        guild_id: guild.id,
        channel_id: channel.id,
        author_id: message.author.id,
        author_name: message.member?.displayName || message.author.globalName || message.author.username,
        created_at: new Date(message.createdTimestamp).toISOString(),
      });
    }

    if (rows.length) {
      await db.query(
        'INSERT INTO nrr_og_2026_messages(message_id,guild_id,channel_id,author_id,author_name,created_at) SELECT x.message_id,x.guild_id,x.channel_id,x.author_id,x.author_name,x.created_at FROM jsonb_to_recordset($1::jsonb) AS x(message_id TEXT,guild_id TEXT,channel_id TEXT,author_id TEXT,author_name TEXT,created_at TIMESTAMPTZ) ON CONFLICT(message_id) DO NOTHING',
        [JSON.stringify(rows)]
      );
    }
    scanned += page.size;
    const oldest = [...page.values()].reduce((a,b) => a.createdTimestamp < b.createdTimestamp ? a : b);
    before = oldest.id;
    const finished = reachedStart || page.size < PAGE_SIZE;
    await db.query(
      'INSERT INTO nrr_og_2026_channel_progress(guild_id,channel_id,channel_name,status,cursor_id,scanned_count,updated_at) VALUES($1,$2,$3,$4,$5,$6,NOW()) ON CONFLICT(guild_id,channel_id) DO UPDATE SET channel_name=EXCLUDED.channel_name,status=EXCLUDED.status,cursor_id=EXCLUDED.cursor_id,scanned_count=nrr_og_2026_channel_progress.scanned_count+EXCLUDED.scanned_count,last_error=NULL,updated_at=NOW()',
      [guild.id, channel.id, channel.name, finished ? 'completed' : 'scanning', before, scanned]
    );
    scanned = 0;
    if (finished) return { completed: true, pages };
    if (onProgress) await onProgress({ channelName: channel.name, pages });
    await new Promise(resolve => setTimeout(resolve, PAGE_DELAY_MS));
  }
}

async function scanGuild(guild, onProgress) {
  await ensureTables();
  const channels = await guild.channels.fetch();
  const eligible = [...channels.values()].filter(channel =>
    archive.isPublicTextChannel(channel, guild) &&
    channel.isTextBased?.() &&
    channel.messages?.fetch
  );
  let completed = 0;
  let skipped = 0;
  for (const channel of eligible) {
    try {
      const result = await scanChannel(guild, channel, onProgress ? progress => onProgress({ ...progress, completed, total: eligible.length }) : undefined);
      if (result.skipped) skipped += 1;
      else completed += 1;
      if (onProgress) await onProgress({ channelName: channel.name, pages: result.pages || 0, completed, total: eligible.length });
    } catch (error) {
      await db.query(
        'INSERT INTO nrr_og_2026_channel_progress(guild_id,channel_id,channel_name,status,last_error,updated_at) VALUES($1,$2,$3,\'error\',$4,NOW()) ON CONFLICT(guild_id,channel_id) DO UPDATE SET status=\'error\',last_error=EXCLUDED.last_error,updated_at=NOW()',
        [guild.id, channel.id, channel.name, String(error?.message || error).slice(0, 1000)]
      );
      throw new Error('Independent OG scan stopped in #' + channel.name + ': ' + String(error?.message || error));
    }
  }
  const state = await db.query(
    'SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status=\'completed\')::int AS completed, COUNT(*) FILTER (WHERE status=\'error\')::int AS failed FROM nrr_og_2026_channel_progress WHERE guild_id=$1',
    [guild.id]
  );
  const counts = state.rows[0] || { total: 0, completed: 0, failed: 0 };
  if (Number(counts.failed) || Number(counts.completed) < eligible.length) {
    throw new Error('Independent OG scan incomplete: ' + counts.completed + '/' + eligible.length + ' channels completed.');
  }
  return { channels: eligible.length, skipped, ...counts };
}

async function prepareForFinalPass(guildId) {
  await ensureTables();
  await db.query(
    'UPDATE nrr_og_2026_channel_progress SET status=\'pending\',cursor_id=NULL,scanned_count=0,last_error=NULL,updated_at=NOW() WHERE guild_id=$1',
    [guildId]
  );
}

async function getTopCurrentMembers(guild, limit = 50) {
  await ensureTables();
  const result = await db.query(
    'SELECT author_id,MAX(author_name) AS author_name,COUNT(*)::bigint AS message_count FROM nrr_og_2026_messages WHERE guild_id=$1 AND created_at >= $2 AND created_at < $3 GROUP BY author_id ORDER BY COUNT(*) DESC,author_id ASC',
    [guild.id, new Date(YEAR_START).toISOString(), new Date(YEAR_END).toISOString()]
  );
  const winners = [];
  for (let offset = 0; offset < result.rows.length && winners.length < limit; offset += 100) {
    const rows = result.rows.slice(offset, offset + 100);
    const members = await guild.members.fetch({ user: rows.map(row => String(row.author_id)) }).catch(() => null);
    for (const row of rows) {
      const member = members?.get?.(String(row.author_id)) || guild.members.cache.get(String(row.author_id));
      if (!member) continue;
      winners.push({
        rank: winners.length + 1,
        userId: String(row.author_id),
        username: member.displayName || row.author_name || member.user.username,
        messageCount: Number(row.message_count),
        member,
      });
      if (winners.length === limit) break;
    }
  }
  return winners;
}

module.exports = { ensureTables, scanGuild, prepareForFinalPass, getTopCurrentMembers };
