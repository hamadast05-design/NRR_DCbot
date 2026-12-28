async function meetsDailyMessageRequirement(query, guildId, userId, minimum) {
  if (!Number.isInteger(minimum) || minimum <= 0) return true;
  const result = await query(`
    SELECT COUNT(*)::int AS count
    FROM nrr_message_activity
    WHERE guild_id = $1 AND user_id = $2
      AND created_at >= NOW() - INTERVAL '24 hours'
  `, [guildId, userId]);
  return Number(result.rows[0]?.count || 0) >= minimum;
}

module.exports = { meetsDailyMessageRequirement };
