'use strict';

// Storage for the game-advice module. Uses the bot's existing Postgres pool
// through ../db, but only ever touches its own game_advice_* tables (plus a
// read-only opt-out cross-check against muse_feedback_optouts, see isOptedOut).
// The db module is required lazily so smoke tests can import this file
// without a database (or the pg package) present.

let cachedQuery = null;
function query(text, params) {
  if (!cachedQuery) cachedQuery = require('../db').query;
  return cachedQuery(text, params);
}

async function migrate() {
  await query(`
    CREATE TABLE IF NOT EXISTS game_advice_messages (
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
    CREATE INDEX IF NOT EXISTS game_advice_messages_created_idx
      ON game_advice_messages (created_at DESC);
    CREATE INDEX IF NOT EXISTS game_advice_messages_channel_idx
      ON game_advice_messages (channel_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS game_advice_messages_author_idx
      ON game_advice_messages (author_id);

    CREATE TABLE IF NOT EXISTS game_advice_optouts (
      user_id TEXT PRIMARY KEY,
      opted_out_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS game_advice_tips (
      id BIGSERIAL PRIMARY KEY,
      category TEXT NOT NULL DEFAULT 'general',
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      rationale TEXT,
      source_message_ids TEXT[] NOT NULL DEFAULT '{}',
      confidence NUMERIC(3,2) NOT NULL DEFAULT 0.50
        CHECK (confidence >= 0 AND confidence <= 1),
      created_by TEXT NOT NULL DEFAULT 'muse',
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected', 'published')),
      review_channel_id TEXT,
      review_message_id TEXT,
      decided_by TEXT,
      decided_at TIMESTAMPTZ,
      published_at TIMESTAMPTZ,
      times_served INTEGER NOT NULL DEFAULT 0,
      last_served_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS game_advice_tips_status_idx
      ON game_advice_tips (status, category, created_at DESC);

    CREATE TABLE IF NOT EXISTS game_advice_runs (
      id BIGSERIAL PRIMARY KEY,
      run_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'completed',
      detail JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function pruneExpired(retentionDays) {
  // Only collected messages expire. Tips are kept: their body is
  // self-contained, though source_message_ids may dangle after pruning.
  const result = await query(
    `DELETE FROM game_advice_messages
     WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [retentionDays],
  );
  return result.rowCount || 0;
}

// Opt-out decision (documented in README/PR3-NOTES): this module keeps its
// own opt-out table, but also honours muse-feedback opt-outs — a member who
// opted out of feedback collection should not silently be collected here.
// The reverse is not automatic: !game-advice-optout does not delete feedback
// messages. If the shared message-collection core later provides one opt-out
// registry, both modules should switch to it.
async function isOptedOut(userId) {
  const own = await query('SELECT 1 FROM game_advice_optouts WHERE user_id = $1', [userId]);
  if (own.rowCount > 0) return true;
  try {
    const feedback = await query(
      'SELECT 1 FROM muse_feedback_optouts WHERE user_id = $1',
      [userId],
    );
    return feedback.rowCount > 0;
  } catch (error) {
    if (error.code === '42P01') return false; // feedback table not created yet
    throw error;
  }
}

async function optOut(userId) {
  await query(
    `INSERT INTO game_advice_optouts (user_id) VALUES ($1)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId],
  );
  const deleted = await query('DELETE FROM game_advice_messages WHERE author_id = $1', [userId]);
  return deleted.rowCount || 0;
}

async function optIn(userId) {
  await query('DELETE FROM game_advice_optouts WHERE user_id = $1', [userId]);
}

async function storeMessage(record) {
  await query(
    `INSERT INTO game_advice_messages (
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
  const result = await query('DELETE FROM game_advice_messages WHERE message_id = $1', [messageId]);
  return result.rowCount || 0;
}

async function listMessages({ since = null, until = null, channelId = null, limit = 200 } = {}) {
  const cappedLimit = Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 200));
  const result = await query(
    `SELECT message_id, guild_id, channel_id, parent_channel_id, author_id,
            author_username, content, reply_to_message_id, attachments_count,
            created_at, edited_at
     FROM game_advice_messages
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
      (SELECT COUNT(*)::int FROM game_advice_messages) AS messages,
      (SELECT COUNT(DISTINCT author_id)::int FROM game_advice_messages) AS authors,
      (SELECT COUNT(DISTINCT channel_id)::int FROM game_advice_messages) AS channels,
      (SELECT COUNT(*)::int FROM game_advice_optouts) AS optouts,
      (SELECT COUNT(*)::int FROM game_advice_tips WHERE status = 'pending') AS pending_tips,
      (SELECT COUNT(*)::int FROM game_advice_tips WHERE status IN ('approved', 'published')) AS servable_tips,
      (SELECT MIN(created_at) FROM game_advice_messages) AS oldest_message_at,
      (SELECT MAX(created_at) FROM game_advice_messages) AS newest_message_at
  `);
  return result.rows[0];
}

// Creates a pending tip. Near-duplicate guard: if a pending/approved/
// published tip already has the same title (case-insensitive), returns that
// row with duplicate=true instead of inserting another copy.
async function createTip(tip) {
  const existing = await query(
    `SELECT * FROM game_advice_tips
     WHERE LOWER(title) = LOWER($1) AND status IN ('pending', 'approved', 'published')
     ORDER BY created_at ASC LIMIT 1`,
    [tip.title],
  );
  if (existing.rows[0]) return { ...existing.rows[0], duplicate: true };

  const result = await query(
    `INSERT INTO game_advice_tips (
       category, title, body, rationale, source_message_ids, confidence, created_by
     ) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [
      tip.category,
      tip.title,
      tip.body,
      tip.rationale || null,
      tip.sourceMessageIds || [],
      tip.confidence,
      tip.createdBy || 'muse',
    ],
  );
  return { ...result.rows[0], duplicate: false };
}

async function getTip(id) {
  const result = await query('SELECT * FROM game_advice_tips WHERE id = $1', [id]);
  return result.rows[0] || null;
}

async function listTips({ status = null, category = null, limit = 50 } = {}) {
  const cappedLimit = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
  const result = await query(
    `SELECT * FROM game_advice_tips
     WHERE ($1::text IS NULL OR status = $1)
       AND ($2::text IS NULL OR category = $2)
     ORDER BY created_at DESC LIMIT $3`,
    [status, category, cappedLimit],
  );
  return result.rows;
}

async function setTipReviewMessage(id, channelId, messageId) {
  await query(
    'UPDATE game_advice_tips SET review_channel_id = $2, review_message_id = $3, updated_at = NOW() WHERE id = $1',
    [id, channelId, messageId],
  );
}

// Only a pending tip can be decided; returns null if already decided.
async function decideTip(id, status, decidedBy) {
  if (!['approved', 'rejected'].includes(status)) throw new Error(`Invalid tip decision: ${status}`);
  const result = await query(
    `UPDATE game_advice_tips
     SET status = $2, decided_by = $3, decided_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND status = 'pending'
     RETURNING *`,
    [id, status, decidedBy],
  );
  return result.rows[0] || null;
}

// Picks a random servable (approved/published) tip, optionally by category,
// records the serve, and flips approved -> published on first public serve.
async function randomServableTip({ category = null } = {}) {
  const picked = await query(
    `SELECT * FROM game_advice_tips
     WHERE status IN ('approved', 'published')
       AND ($1::text IS NULL OR category = $1)
     ORDER BY RANDOM() LIMIT 1`,
    [category],
  );
  const tip = picked.rows[0];
  if (!tip) return null;
  const updated = await query(
    `UPDATE game_advice_tips
     SET times_served = times_served + 1,
         last_served_at = NOW(),
         status = 'published',
         published_at = COALESCE(published_at, NOW()),
         updated_at = NOW()
     WHERE id = $1 RETURNING *`,
    [tip.id],
  );
  return updated.rows[0];
}

async function recordRun({ runType, status = 'completed', detail = {} }) {
  const result = await query(
    'INSERT INTO game_advice_runs (run_type, status, detail) VALUES ($1,$2,$3) RETURNING *',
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
  createTip,
  getTip,
  listTips,
  setTipReviewMessage,
  decideTip,
  randomServableTip,
  recordRun,
};
