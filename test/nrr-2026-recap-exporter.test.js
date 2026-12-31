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
