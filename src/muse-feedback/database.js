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

    CREATE TABLE IF NOT EXISTS muse_feedback_chat_messages (
      id BIGSERIAL PRIMARY KEY,
      direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
      discord_message_id TEXT UNIQUE,
      discord_message_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
      guild_id TEXT,
      channel_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      content TEXT NOT NULL,
      referenced_message_id TEXT,
      reply_to_chat_id BIGINT REFERENCES muse_feedback_chat_messages (id) ON DELETE SET NULL,
      ping_owner BOOLEAN NOT NULL DEFAULT FALSE,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'answering', 'answered', 'sent', 'failed')),
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      answered_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS muse_feedback_chat_status_idx
      ON muse_feedback_chat_messages (direction, status, created_at ASC);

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
  const messages = await query(
    `DELETE FROM muse_feedback_messages
     WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [retentionDays],
  );
  const chat = await query(
    `DELETE FROM muse_feedback_chat_messages
     WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`,
    [retentionDays],
  );
  return (messages.rowCount || 0) + (chat.rowCount || 0);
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
      (SELECT COUNT(*)::int FROM muse_feedback_chat_messages
        WHERE direction = 'inbound' AND status = 'pending') AS pending_chat_prompts,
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


// --- Private-channel conversation relay -----------------------------------
// Inbound rows are Alfadil's prompts (status pending -> answering ->
// answered/failed). Outbound rows are Muse's replies and Muse-initiated
// messages (status pending -> sent/failed). Only prompts that mention or
// reply to the bot in the private channel are ever stored (see chat.js).

async function createChatPrompt(record) {
  const result = await query(
    `INSERT INTO muse_feedback_chat_messages (
       direction, discord_message_id, guild_id, channel_id, author_id,
       content, referenced_message_id, status, created_at
     ) VALUES ('inbound',$1,$2,$3,$4,$5,$6,'pending',$7)
     ON CONFLICT (discord_message_id) DO NOTHING
     RETURNING *`,
    [
      record.discordMessageId,
      record.guildId,
      record.channelId,
      record.authorId,
      record.content,
      record.referencedMessageId || null,
      record.createdAt,
    ],
  );
  if (result.rows[0]) return { prompt: result.rows[0], inserted: true };
  const existing = await query(
    'SELECT * FROM muse_feedback_chat_messages WHERE discord_message_id = $1',
    [record.discordMessageId],
  );
  return { prompt: existing.rows[0] || null, inserted: false };
}

async function countPendingChatPrompts() {
  const result = await query(
    `SELECT COUNT(*)::int AS count FROM muse_feedback_chat_messages
     WHERE direction = 'inbound' AND status IN ('pending', 'answering')`,
  );
  return result.rows[0].count;
}

async function listChatPrompts({ status = 'pending', limit = 20 } = {}) {
  const cappedLimit = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 20));
  const result = await query(
    `SELECT * FROM muse_feedback_chat_messages
     WHERE direction = 'inbound' AND ($1::text IS NULL OR status = $1)
     ORDER BY created_at ASC
     LIMIT $2`,
    [status, cappedLimit],
  );
  return result.rows;
}

// Last N answered exchanges, oldest first, so Muse can hold a conversation.
async function listChatContext(limit = 10) {
  const cappedLimit = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 10));
  const result = await query(
    `SELECT p.id AS prompt_id, p.content AS prompt, p.discord_message_id,
            p.referenced_message_id, p.created_at AS prompt_at,
            r.content AS reply, r.created_at AS reply_at
     FROM muse_feedback_chat_messages p
     LEFT JOIN muse_feedback_chat_messages r
       ON r.reply_to_chat_id = p.id AND r.direction = 'outbound'
     WHERE p.direction = 'inbound' AND p.status = 'answered'
     ORDER BY p.created_at DESC
     LIMIT $1`,
    [cappedLimit],
  );
  return result.rows.reverse();
}

async function getChatPrompt(id) {
  const result = await query(
    `SELECT * FROM muse_feedback_chat_messages
     WHERE id = $1 AND direction = 'inbound'`,
    [id],
  );
  return result.rows[0] || null;
}

// Atomic claim: only one reply attempt can move pending -> answering, so a
// duplicate bridge call cannot double-post.
async function claimChatPrompt(id) {
  const result = await query(
    `UPDATE muse_feedback_chat_messages
     SET status = 'answering'
     WHERE id = $1 AND direction = 'inbound' AND status = 'pending'
     RETURNING *`,
    [id],
  );
  return result.rows[0] || null;
}

async function completeChatPrompt(id, { body, discordMessageIds = [] }) {
  const reply = await query(
    `INSERT INTO muse_feedback_chat_messages (
       direction, discord_message_id, discord_message_ids, channel_id,
       author_id, content, reply_to_chat_id, status, answered_at
     )
     SELECT 'outbound', $2, $3::jsonb, channel_id, 'muse', $4, id, 'sent', NOW()
     FROM muse_feedback_chat_messages WHERE id = $1
     RETURNING *`,
    [id, discordMessageIds[0] || null, JSON.stringify(discordMessageIds), body],
  );
  await query(
    `UPDATE muse_feedback_chat_messages
     SET status = 'answered', answered_at = NOW(), error = NULL
     WHERE id = $1`,
    [id],
  );
  return reply.rows[0];
}

async function failChatPrompt(id, error) {
  await query(
    `UPDATE muse_feedback_chat_messages
     SET status = 'failed', error = $2
     WHERE id = $1 AND direction = 'inbound'`,
    [id, String(error || 'unknown error').slice(0, 500)],
  );
}

async function createOutboundChatMessage({ body, pingOwner = false, channelId, authorId = 'muse' }) {
  const result = await query(
    `INSERT INTO muse_feedback_chat_messages (
       direction, channel_id, author_id, content, ping_owner, status
     ) VALUES ('outbound',$1,$2,$3,$4,'pending')
     RETURNING *`,
    [channelId, authorId, body, Boolean(pingOwner)],
  );
  return result.rows[0];
}

async function completeOutboundChatMessage(id, { discordMessageIds = [] }) {
  const result = await query(
    `UPDATE muse_feedback_chat_messages
     SET status = 'sent', discord_message_id = $2,
         discord_message_ids = $3::jsonb, answered_at = NOW(), error = NULL
     WHERE id = $1 AND direction = 'outbound'
     RETURNING *`,
    [id, discordMessageIds[0] || null, JSON.stringify(discordMessageIds)],
  );
  return result.rows[0] || null;
}

async function failOutboundChatMessage(id, error) {
  await query(
    `UPDATE muse_feedback_chat_messages
     SET status = 'failed', error = $2
     WHERE id = $1 AND direction = 'outbound'`,
    [id, String(error || 'unknown error').slice(0, 500)],
  );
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
  createChatPrompt,
  countPendingChatPrompts,
  listChatPrompts,
  listChatContext,
  getChatPrompt,
  claimChatPrompt,
  completeChatPrompt,
  failChatPrompt,
  createOutboundChatMessage,
  completeOutboundChatMessage,
  failOutboundChatMessage,
};
