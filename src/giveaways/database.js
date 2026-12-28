const db = require('../db');

let schemaReady = false;

async function ensureSchema() {
  if (schemaReady) return;
  await db.query(`
    CREATE TABLE IF NOT EXISTS nrr_giveaways (
      id BIGSERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT,
      host_id TEXT NOT NULL,
      prize TEXT NOT NULL,
      winner_count INTEGER NOT NULL DEFAULT 1 CHECK (winner_count BETWEEN 1 AND 100),
      ends_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'active', 'ending', 'ended', 'cancelled')),
      entry_mode TEXT NOT NULL DEFAULT 'weighted'
        CHECK (entry_mode IN ('weighted', 'unique')),
      settings JSONB NOT NULL DEFAULT '{}'::jsonb,
      winners JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      ended_at TIMESTAMPTZ,
      ending_started_at TIMESTAMPTZ
    );

    ALTER TABLE nrr_giveaways ADD COLUMN IF NOT EXISTS ending_started_at TIMESTAMPTZ;

    CREATE INDEX IF NOT EXISTS idx_nrr_giveaways_guild_status
      ON nrr_giveaways(guild_id, status, ends_at);
    CREATE INDEX IF NOT EXISTS idx_nrr_giveaways_due
      ON nrr_giveaways(status, ends_at)
      WHERE status = 'active';

    CREATE TABLE IF NOT EXISTS nrr_giveaway_entries (
      giveaway_id BIGINT NOT NULL REFERENCES nrr_giveaways(id) ON DELETE CASCADE,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      entry_count INTEGER NOT NULL DEFAULT 1 CHECK (entry_count BETWEEN 1 AND 10000),
      joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (giveaway_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_nrr_giveaway_entries_user
      ON nrr_giveaway_entries(guild_id, user_id, joined_at DESC);

    CREATE TABLE IF NOT EXISTS nrr_giveaway_audit (
      id BIGSERIAL PRIMARY KEY,
      giveaway_id BIGINT NOT NULL REFERENCES nrr_giveaways(id) ON DELETE CASCADE,
      guild_id TEXT NOT NULL,
      actor_id TEXT,
      action TEXT NOT NULL,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_nrr_giveaway_audit_giveaway
      ON nrr_giveaway_audit(giveaway_id, created_at DESC);
  `);
  schemaReady = true;
}

async function createGiveaway(data) {
  const result = await db.query(`
    INSERT INTO nrr_giveaways
      (guild_id, channel_id, host_id, prize, winner_count, ends_at,
       entry_mode, settings, created_by, status, started_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,'active',NOW())
    RETURNING *
  `, [
    data.guildId, data.channelId, data.hostId, data.prize,
    data.winnerCount, data.endsAt, data.entryMode || 'weighted',
    JSON.stringify(data.settings || {}), data.createdBy,
  ]);
  return result.rows[0];
}

async function setGiveawayMessage(id, messageId) {
  await db.query('UPDATE nrr_giveaways SET message_id = $2 WHERE id = $1', [id, messageId]);
}

async function getGiveaway(id, guildId) {
  const result = await db.query('SELECT * FROM nrr_giveaways WHERE id = $1 AND guild_id = $2', [id, guildId]);
  return result.rows[0] || null;
}

async function listGiveaways(guildId, status = null, limit = 10) {
  const result = await db.query(`
    SELECT g.*,
      (SELECT COUNT(*)::int FROM nrr_giveaway_entries e WHERE e.giveaway_id = g.id) AS participant_count,
      (SELECT COALESCE(SUM(e.entry_count), 0)::int FROM nrr_giveaway_entries e WHERE e.giveaway_id = g.id) AS total_entries
    FROM nrr_giveaways g
    WHERE g.guild_id = $1 AND ($2::text IS NULL OR g.status = $2)
    ORDER BY g.created_at DESC LIMIT $3
  `, [guildId, status, limit]);
  return result.rows;
}

async function updateGiveaway(id, guildId, patch) {
  const allowed = ['channel_id', 'host_id', 'prize', 'winner_count', 'ends_at', 'entry_mode', 'settings'];
  const fields = [];
  const values = [id, guildId];
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    values.push(key === 'settings' ? JSON.stringify(patch[key]) : patch[key]);
    fields.push(key + ' = $' + values.length + (key === 'settings' ? '::jsonb' : ''));
  }
  if (!fields.length) return getGiveaway(id, guildId);
  const result = await db.query(
    'UPDATE nrr_giveaways SET ' + fields.join(', ') + ' WHERE id = $1 AND guild_id = $2 AND status = \'active\' RETURNING *',
    values
  );
  return result.rows[0] || null;
}

async function addEntry(giveawayId, guildId, userId, entryCount = 1) {
  const result = await db.query(`
    INSERT INTO nrr_giveaway_entries (giveaway_id, guild_id, user_id, entry_count)
    SELECT g.id, g.guild_id, $3, $4
    FROM nrr_giveaways g
    WHERE g.id = $1 AND g.guild_id = $2 AND g.status = 'active' AND g.ends_at > NOW()
    ON CONFLICT (giveaway_id, user_id) DO UPDATE
      SET entry_count = EXCLUDED.entry_count, updated_at = NOW()
    RETURNING *
  `, [giveawayId, guildId, userId, entryCount]);
  return result.rows[0] || null;
}

async function removeEntry(giveawayId, userId) {
  const result = await db.query(
    'DELETE FROM nrr_giveaway_entries WHERE giveaway_id = $1 AND user_id = $2 RETURNING user_id',
    [giveawayId, userId]
  );
  return result.rowCount > 0;
}

async function listEntries(giveawayId, limit = 100) {
  const result = await db.query(`
    SELECT user_id, entry_count, joined_at, updated_at
    FROM nrr_giveaway_entries WHERE giveaway_id = $1
    ORDER BY joined_at ASC LIMIT $2
  `, [giveawayId, limit]);
  return result.rows;
}

async function claimStaleEnding(id) {
  const result = await db.query(`
    UPDATE nrr_giveaways SET ending_started_at = NOW()
    WHERE id = $1 AND status = 'ending'
      AND (ending_started_at IS NULL OR ending_started_at <= NOW() - INTERVAL '2 minutes')
    RETURNING *
  `, [id]);
  return result.rows[0] || null;
}

async function getEntries(giveawayId) {
  const result = await db.query(
    'SELECT user_id, entry_count, joined_at FROM nrr_giveaway_entries WHERE giveaway_id = $1 ORDER BY joined_at ASC',
    [giveawayId]
  );
  return result.rows;
}

async function claimEnding(id, force = false) {
  const result = await db.query(`
    UPDATE nrr_giveaways SET status = 'ending', ending_started_at = NOW()
    WHERE id = $1 AND status = 'active' AND ($2::boolean = TRUE OR ends_at <= NOW())
    RETURNING *
  `, [id, force]);
  return result.rows[0] || null;
}

async function setPendingWinners(id, winnerIds) {
  const result = await db.query(`
    UPDATE nrr_giveaways
    SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{pendingWinnerIds}', $2::jsonb, TRUE)
    WHERE id = $1 AND status = 'ending'
    RETURNING *
  `, [id, JSON.stringify(winnerIds)]);
  return result.rows[0] || null;
}

async function completeGiveaway(id, winnerIds) {
  const result = await db.query(`
    UPDATE nrr_giveaways SET status = 'ended', winners = $2::jsonb, ended_at = NOW(),
      settings = COALESCE(settings, '{}'::jsonb) - 'pendingWinnerIds'
    WHERE id = $1 AND status = 'ending' RETURNING *
  `, [id, JSON.stringify(winnerIds)]);
  return result.rows[0] || null;
}

async function stageReroll(id, guildId, winnerIds, excludedUserIds = []) {
  const result = await db.query(`
    UPDATE nrr_giveaways
    SET settings = jsonb_set(
      jsonb_set(COALESCE(settings, '{}'::jsonb), '{pendingRerollIds}', $3::jsonb, TRUE),
      '{rerollHistory}', $4::jsonb, TRUE
    )
    WHERE id = $1 AND guild_id = $2 AND status = 'ended'
    RETURNING *
  `, [id, guildId, JSON.stringify(winnerIds), JSON.stringify([...new Set(excludedUserIds.map(String))])]);
  return result.rows[0] || null;
}

async function setWinners(id, guildId, winnerIds) {
  const result = await db.query(`
    UPDATE nrr_giveaways SET winners = $3::jsonb, settings = COALESCE(settings, '{}'::jsonb) - 'pendingRerollIds'
    WHERE id = $1 AND guild_id = $2 AND status = 'ended' RETURNING *
  `, [id, guildId, JSON.stringify(winnerIds)]);
  return result.rows[0] || null;
}

async function cancelGiveaway(id, guildId, actorId) {
  const result = await db.query(`
    UPDATE nrr_giveaways SET status = 'cancelled', ended_at = NOW()
    WHERE id = $1 AND guild_id = $2 AND status IN ('draft','active') RETURNING *
  `, [id, guildId]);
  if (result.rows[0]) await recordAudit(id, guildId, actorId, 'cancelled');
  return result.rows[0] || null;
}

async function recordAudit(giveawayId, guildId, actorId, action, details = {}) {
  await db.query(`
    INSERT INTO nrr_giveaway_audit (giveaway_id, guild_id, actor_id, action, details)
    VALUES ($1,$2,$3,$4,$5::jsonb)
  `, [giveawayId, guildId, actorId, action, JSON.stringify(details)]);
}

async function getAudit(giveawayId, limit = 25) {
  const result = await db.query(
    'SELECT * FROM nrr_giveaway_audit WHERE giveaway_id = $1 ORDER BY created_at DESC LIMIT $2',
    [giveawayId, limit]
  );
  return result.rows;
}

module.exports = {
  ensureSchema, createGiveaway, setGiveawayMessage, getGiveaway, listGiveaways,
  updateGiveaway, addEntry, removeEntry, listEntries, getEntries,
  claimStaleEnding, claimEnding, setPendingWinners, completeGiveaway, setWinners,
  cancelGiveaway, recordAudit, getAudit, stageReroll,
};
