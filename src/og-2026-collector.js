'use strict';

const db = require('./db');
// The recap archive uses the UTC 2026 calendar window and stores only messages
// that contain text or attachments. OG ranking deliberately uses those exact
// persisted records; it never starts a second Discord history scan.
const ARCHIVE_YEAR_START = Date.UTC(2026, 0, 1);
const ARCHIVE_YEAR_END = Date.UTC(2027, 0, 1);

async function getArchiveStatus(guildId) {
  const result = await db.query(
    'SELECT COUNT(*)::int AS selected_channels, ' +
    'COUNT(*) FILTER (WHERE p.status=\'completed\')::int AS completed_channels, ' +
    'COUNT(*) FILTER (WHERE p.status=\'error\')::int AS failed_channels, ' +
    'COALESCE(SUM(p.scanned_count),0)::bigint AS scanned_messages, ' +
    '(SELECT COUNT(*)::bigint FROM nrr_recap_2026_messages m WHERE m.guild_id=$1) AS saved_messages ' +
    'FROM nrr_recap_2026_selected_channels s ' +
    'LEFT JOIN nrr_recap_2026_progress p ON p.guild_id=s.guild_id AND p.channel_id=s.channel_id ' +
    'WHERE s.guild_id=$1',
    [guildId]
  );
  const row = result.rows[0] || {};
  return {
    selectedChannels: Number(row.selected_channels || 0),
    completedChannels: Number(row.completed_channels || 0),
    failedChannels: Number(row.failed_channels || 0),
    scannedMessages: Number(row.scanned_messages || 0),
    savedMessages: Number(row.saved_messages || 0),
  };
}

async function getTopCurrentMembers(guild, limit = 50) {
  const result = await db.query(
    'SELECT author_id,MAX(author_name) AS author_name,COUNT(*)::bigint AS message_count ' +
    'FROM nrr_recap_2026_messages ' +
    'WHERE guild_id=$1 AND created_at >= $2 AND created_at < $3 ' +
    'GROUP BY author_id ORDER BY COUNT(*) DESC,author_id ASC',
    [guild.id, new Date(ARCHIVE_YEAR_START).toISOString(), new Date(ARCHIVE_YEAR_END).toISOString()]
  );
  const winners = [];
  for (const row of result.rows) {
    if (winners.length >= limit) break;
    const userId = String(row.author_id);
    let member = guild.members.cache.get(userId);
    if (!member) member = await guild.members.fetch({ user: userId }).catch(() => null);
    if (!member || member.user?.bot) continue;
    winners.push({
      rank: winners.length + 1,
      userId,
      username: member.displayName || row.author_name || member.user.username,
      messageCount: Number(row.message_count),
      member,
    });
  }
  return winners;
}

module.exports = { getArchiveStatus, getTopCurrentMembers };
