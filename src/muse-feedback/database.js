'use strict';

// Storage for the Muse feedback module. Uses the bot's existing Postgres
// pool through ../db, but only ever touches its own muse_feedback_* tables.
// The db module is required lazily so unit/smoke tests can import this file
// without a database (or the pg package) present.

let cachedQuery = null;
function query(text, params) {
  if (!cachedQuery) cachedQuery = require('../db').query;
  return cachedQuery(text, params);
}

async function migrate() {
  await query(`
    CREATE TABLE IF NOT EXISTS muse_feedback_messages (
      message_id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      parent_channel_id TEXT,
      author_id TEXT NOT NULL,
      author_username TEXT,
      content TEXT NOT NULL,
      reply_to_message_id TEXT,
      attachments_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL,
      edited_at TIMESTAMPTZ,
      collected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS muse_feedback_messages_created_idx
      ON muse_feedback_messages (created_at DESC);
    CREATE INDEX IF NOT EXISTS muse_feedback_messages_channel_idx
      ON muse_feedback_messages (channel_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS muse_feedback_messages_author_idx
      ON muse_feedback_messages (author_id);

    CREATE TABLE IF NOT EXISTS muse_feedback_optouts (
      user_id TEXT PRIMARY KEY,
      opted_out_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS muse_feedback_digests (
      id BIGSERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      period_start TIMESTAMPTZ,
      period_end TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS muse_feedback_proposals (
      id BIGSERIAL PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'idea',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      rationale TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),
      created_by TEXT NOT NULL DEFAULT 'muse',
      review_channel_id TEXT,
      review_message_id TEXT,
      decided_by TEXT,
      decided_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS muse_feedback_proposals_status_idx
      ON muse_feedback_proposals (status, created_at DESC);

    CREATE TABLE IF NOT EXISTS muse_feedback_runs (
      id BIGSERIAL PRIMARY KEY,
      run_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      detail JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS muse_feedback_config (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_by TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

const CHANNEL_SELECTION_KEY = 'channel_ids';

async function getConfigValue(key) {
  const result = await query('SELECT value FROM muse_feedback_config WHERE key = $1', [key]);
  return result.rows[0] ? result.rows[0].value : null;
}

async function setConfigValue(key, value, updatedBy = null) {
  await query(
    `INSERT INTO muse_feedback_config (key, value, updated_by)
     VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET
       value = EXCLUDED.value,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()`,
    [key, JSON.stringify(value), updatedBy],
  );
}

// Returns null when no selection was ever saved (env fallback applies), or
// the saved array of channel IDs (possibly empty after Clear + Save).
async function getChannelSelection() {
  const value = await getConfigValue(CHANNEL_SELECTION_KEY);
  return Array.isArray(value) ? value : null;
}

async function saveChannelSelection(channelIds, updatedBy = null) {
  await setConfigValue(CHANNEL_SELECTION_KEY, channelIds, updatedBy);
}

async function pruneExpired(retentionDays) {
  const result = await query(
    `DELETE FROM muse_feedback_messages
     WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [retentionDays],
  );
  return result.rowCount || 0;
}

async function isOptedOut(userId) {
  const result = await query('SELECT 1 FROM muse_feedback_optouts WHERE user_id = $1', [userId]);
  return result.rowCount > 0;
}

async function optOut(userId) {
  await query(
    `INSERT INTO muse_feedback_optouts (user_id) VALUES ($1)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId],
  );
  const deleted = await query('DELETE FROM muse_feedback_messages WHERE author_id = $1', [userId]);
  return deleted.rowCount || 0;
}

async function optIn(userId) {
  await query('DELETE FROM muse_feedback_optouts WHERE user_id = $1', [userId]);
}

async function storeMessage(record) {
  await query(
    `INSERT INTO muse_feedback_messages (
       message_id, guild_id, channel_id, parent_channel_id, author_id,
       author_username, content, reply_to_message_id, attachments_count,
       created_at, edited_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (message_id) DO UPDATE SET
       content = EXCLUDED.content,
       edited_at = EXCLUDED.edited_at,
       attachments_count = EXCLUDED.attachments_count`,
    [
      record.messageId,
      record.guildId,
      record.channelId,
      record.parentChannelId || null,
      record.authorId,
      record.authorUsername || null,
      record.content,
      record.replyToMessageId || null,
      record.attachmentsCount || 0,
      record.createdAt,
      record.editedAt || null,
    ],
  );
}

async function deleteMessage(messageId) {
  if (!messageId) return 0;
  const result = await query('DELETE FROM muse_feedback_messages WHERE message_id = $1', [messageId]);
  return result.rowCount || 0;
}

async function listMessages({ since = null, until = null, channelId = null, limit = 200 } = {}) {
  const cappedLimit = Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 200));
  const result = await query(
    `SELECT message_id, guild_id, channel_id, parent_channel_id, author_id,
            author_username, content, reply_to_message_id, attachments_count,
            created_at, edited_at
     FROM muse_feedback_messages
     WHERE ($1::timestamptz IS NULL OR created_at >= $1)
       AND ($2::timestamptz IS NULL OR created_at <= $2)
       AND ($3::text IS NULL OR channel_id = $3 OR parent_channel_id = $3)
     ORDER BY created_at ASC
     LIMIT $4`,
    [since, until, channelId, cappedLimit],
  );
  return result.rows;
}

async function stats() {
  const result = await query(`
    SELECT
      (SELECT COUNT(*)::int FROM muse_feedback_messages) AS messages,
      (SELECT COUNT(DISTINCT author_id)::int FROM muse_feedback_messages) AS authors,
      (SELECT COUNT(DISTINCT channel_id)::int FROM muse_feedback_messages) AS channels,
      (SELECT COUNT(*)::int FROM muse_feedback_optouts) AS optouts,
      (SELECT COUNT(*)::int FROM muse_feedback_proposals WHERE status = 'pending') AS pending_proposals,
      (SELECT MIN(created_at) FROM muse_feedback_messages) AS oldest_message_at,
      (SELECT MAX(created_at) FROM muse_feedback_messages) AS newest_message_at
  `);
  return result.rows[0];
}

async function createDigest({ title, body, periodStart = null, periodEnd = null }) {
  const result = await query(
    `INSERT INTO muse_feedback_digests (title, body, period_start, period_end)
     VALUES ($1,$2,$3,$4) RETURNING *`,
    [title, body, periodStart, periodEnd],
  );
  return result.rows[0];
}

async function listDigests(limit = 20) {
  const cappedLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
  const result = await query(
    'SELECT * FROM muse_feedback_digests ORDER BY created_at DESC LIMIT $1',
    [cappedLimit],
  );
  return result.rows;
}

async function createProposal({ kind = 'idea', title, body, rationale = null }) {
  const result = await query(
    `INSERT INTO muse_feedback_proposals (kind, title, body, rationale)
     VALUES ($1,$2,$3,$4) RETURNING *`,
    [kind, title, body, rationale],
  );
  return result.rows[0];
}

async function getProposal(id) {
  const result = await query('SELECT * FROM muse_feedback_proposals WHERE id = $1', [id]);
  return result.rows[0] || null;
}

async function listProposals({ status = null, limit = 50 } = {}) {
  const cappedLimit = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
  const result = await query(
    `SELECT * FROM muse_feedback_proposals
     WHERE ($1::text IS NULL OR status = $1)
     ORDER BY created_at DESC LIMIT $2`,
    [status, cappedLimit],
  );
  return result.rows;
}

async function setProposalReviewMessage(id, channelId, messageId) {
  await query(
    'UPDATE muse_feedback_proposals SET review_channel_id = $2, review_message_id = $3 WHERE id = $1',
    [id, channelId, messageId],
  );
}

// Only a pending proposal can be decided; returns null if it was already
// decided (double-click / race), so callers can say so instead of overwriting.
async function decideProposal(id, status, decidedBy) {
  if (!['approved', 'rejected'].includes(status)) throw new Error(`Invalid proposal status: ${status}`);
  const result = await query(
    `UPDATE muse_feedback_proposals
     SET status = $2, decided_by = $3, decided_at = NOW()
     WHERE id = $1 AND status = 'pending'
     RETURNING *`,
    [id, status, decidedBy],
  );
  return result.rows[0] || null;
}

async function recordRun({ runType, status = 'completed', detail = {} }) {
  const result = await query(
    'INSERT INTO muse_feedback_runs (run_type, status, detail) VALUES ($1,$2,$3) RETURNING *',
    [runType, status, JSON.stringify(detail)],
  );
  return result.rows[0];
}

module.exports = {
  migrate,
  pruneExpired,
  isOptedOut,
  optOut,
  optIn,
  storeMessage,
  deleteMessage,
  listMessages,
  stats,
  createDigest,
  listDigests,
  createProposal,
  getProposal,
  listProposals,
  setProposalReviewMessage,
  decideProposal,
  recordRun,
  getConfigValue,
  setConfigValue,
  getChannelSelection,
  saveChannelSelection,
};
