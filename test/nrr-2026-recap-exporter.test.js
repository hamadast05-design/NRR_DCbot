'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimateRowBytes, splitRows, MAX_ZIP_BYTES, MAX_BATCH_BYTES, PAGE_SIZE } = require('../src/nrr-2026-recap/exporter');

test('bulk export uses bounded pages and ZIP volumes', () => {
  assert.equal(PAGE_SIZE, 1000);
  assert.equal(MAX_ZIP_BYTES, 7 * 1024 * 1024);
  assert.equal(MAX_BATCH_BYTES, 20 * 1024 * 1024);
});

test('export row sizing accounts for JSON and CSV representations', () => {
  const row = {
    message_id: '1', created_at: '2026-01-01T00:00:00.000Z',
    channel_id: '2', channel_name: 'general', author_id: '3',
    author_name: 'Member', content: 'hello, world',
    reply_to_message_id: null, attachment_count: 0,
    message_url: 'https://discord.com/channels/1/2/1',
  };
  assert.ok(estimateRowBytes(row) > Buffer.byteLength(JSON.stringify(row)));
});

test('oversized batches can be divided without losing or reordering rows', () => {
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }];
  const [left, right] = splitRows(rows);
  assert.deepEqual(left, rows.slice(0, 3));
  assert.deepEqual(right, rows.slice(3));
  assert.deepEqual([...left, ...right], rows);
});

test('exporter writes a real ZIP volume from paginated records', async () => {
  const fs = require('node:fs/promises');
  const { createExportVolumes, cleanupExport } = require('../src/nrr-2026-recap/exporter');
  const row = {
    message_id: '1', guild_id: 'guild', channel_id: '2', channel_name: 'general',
    author_id: '3', author_name: 'Member', content: 'hello archive',
    reply_to_message_id: null, attachment_count: 0,
    message_url: 'https://discord.com/channels/guild/2/1',
    created_at: new Date('2026-01-01T00:00:00.000Z'), edited_at: null,
  };
  const fakeDb = {
    countMessages: async () => 1,
    getMessagesPage: async (_guild, _month, cursor) => cursor ? [] : [row],
  };
  const exported = await createExportVolumes({ db: fakeDb, guildId: 'guild' });
  try {
    assert.equal(exported.exported, 1);
    assert.equal(exported.files.length, 1);
    const zip = await fs.readFile(exported.files[0]);
    assert.equal(zip.subarray(0, 2).toString(), 'PK');
    assert.ok(zip.length <= MAX_ZIP_BYTES);
  } finally {
    await cleanupExport(exported);
  }
});
