'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// db.js creates a lazy pg pool; tests replace its query method before use.
process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:5432/test';
const db = require('../src/db');
const collector = require('../src/og-2026-collector');

test('OG archive status reads recap progress and saved-message totals', async () => {
  const originalQuery = db.query;
  let capturedSql = '';
  let capturedParams = null;
  db.query = async (sql, params) => {
    capturedSql = sql;
    capturedParams = params;
    return { rows: [{
      selected_channels: 29,
      completed_channels: 10,
      failed_channels: 0,
      scanned_messages: 486000,
      saved_messages: 483200,
    }] };
  };
  try {
    const status = await collector.getArchiveStatus('guild-1');
    assert.match(capturedSql, /nrr_recap_2026_selected_channels/);
    assert.match(capturedSql, /nrr_recap_2026_progress/);
    assert.match(capturedSql, /nrr_recap_2026_messages/);
    assert.deepEqual(capturedParams, ['guild-1']);
    assert.deepEqual(status, {
      selectedChannels: 29,
      completedChannels: 10,
      failedChannels: 0,
      scannedMessages: 486000,
      savedMessages: 483200,
    });
  } finally {
    db.query = originalQuery;
  }
});

test('OG ranking counts saved recap messages and filters to current non-bot members', async () => {
  const originalQuery = db.query;
  let capturedSql = '';
  let capturedParams = null;
  db.query = async (sql, params) => {
    capturedSql = sql;
    capturedParams = params;
    return { rows: [
      { author_id: 'user-1', author_name: 'Alpha', message_count: '125' },
      { author_id: 'user-2', author_name: 'Beta', message_count: '90' },
      { author_id: 'user-3', author_name: 'Former member', message_count: '80' },
      { author_id: 'bot-1', author_name: 'Bot', message_count: '70' },
    ] };
  };
  const membersById = new Map([
    ['user-1', { id: 'user-1', displayName: 'Alpha current', user: { username: 'alpha', bot: false } }],
    ['user-2', { id: 'user-2', displayName: 'Beta current', user: { username: 'beta', bot: false } }],
    ['bot-1', { id: 'bot-1', displayName: 'Bot', user: { username: 'bot', bot: true } }],
  ]);
  const fetchedIds = [];
  const guild = {
    id: 'guild-1',
    members: {
      cache: new Map(),
      fetch: async ({ user }) => {
        fetchedIds.push(user);
        const member = membersById.get(user);
        if (!member) throw new Error('Unknown member');
        return member;
      },
    },
  };
  try {
    const winners = await collector.getTopCurrentMembers(guild, 50);
    assert.match(capturedSql, /FROM nrr_recap_2026_messages/);
    assert.doesNotMatch(capturedSql, /nrr_og_2026_messages/);
    assert.deepEqual(capturedParams, [
      'guild-1',
      '2026-01-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
    ]);
    assert.deepEqual(winners.map(x => [x.userId, x.messageCount]), [
      ['user-1', 125],
      ['user-2', 90],
    ]);
    assert.deepEqual(fetchedIds, ['user-1', 'user-2', 'user-3', 'bot-1']);
  } finally {
    db.query = originalQuery;
  }
});
