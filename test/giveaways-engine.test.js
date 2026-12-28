const test = require('node:test');
const assert = require('node:assert/strict');
const { parseDuration, chooseWinners, formatDuration } = require('../src/giveaways/engine');

test('parseDuration accepts supported durations and returns a future date', () => {
  const now = 1_800_000_000_000;
  assert.equal(parseDuration('30m', now).getTime(), now + 30 * 60 * 1000);
  assert.equal(parseDuration('2d', now).getTime(), now + 2 * 24 * 60 * 60 * 1000);
  assert.equal(parseDuration('1w', now).getTime(), now + 7 * 24 * 60 * 60 * 1000);
});

test('parseDuration rejects invalid and out-of-range values', () => {
  assert.throws(() => parseDuration('0m'));
  assert.throws(() => parseDuration('5fortnights'));
  assert.throws(() => parseDuration('366d'));
});

test('unique mode selects distinct entrants regardless of stored weight', () => {
  const entries = [
    { user_id: '100000000000000001', entry_count: 10000 },
    { user_id: '100000000000000002', entry_count: 1 },
    { user_id: '100000000000000003', entry_count: 500 },
  ];
  const winners = chooseWinners(entries, 3, 'unique');
  assert.equal(winners.length, 3);
  assert.equal(new Set(winners).size, 3);
});

test('weighted mode still selects each user at most once', () => {
  const entries = [
    { user_id: '100000000000000001', entry_count: 10000 },
    { user_id: '100000000000000002', entry_count: 1 },
    { user_id: '100000000000000003', entry_count: 10 },
  ];
  const winners = chooseWinners(entries, 3, 'weighted');
  assert.equal(winners.length, 3);
  assert.equal(new Set(winners).size, 3);
});

test('reroll exclusion removes previous winners from the candidate pool', () => {
  const entries = [
    { user_id: '100000000000000001', entry_count: 10000 },
    { user_id: '100000000000000002', entry_count: 1 },
    { user_id: '100000000000000003', entry_count: 1 },
  ];
  const winners = chooseWinners(entries, 2, 'weighted', ['100000000000000001']);
  assert.equal(winners.length, 2);
  assert.equal(winners.includes('100000000000000001'), false);
});

test('formatDuration produces readable compact values', () => {
  assert.equal(formatDuration(90_000), '1m 30s');
  assert.equal(formatDuration(0), '0s');
});

test('daily message eligibility queries only the configured NRR Main Server guild', async () => {
  const { meetsDailyMessageRequirement } = require('../src/giveaways/eligibility');
  const calls = [];
  const query = async (statement, params) => {
    calls.push({ statement, params });
    return { rows: [{ count: 12 }] };
  };
  const mainGuildId = '1082454086231801916';
  const staffGuildId = '1523777931053236346';
  assert.equal(await meetsDailyMessageRequirement(query, mainGuildId, '100000000000000001', 10), true);
  assert.equal(calls[0].params[0], mainGuildId);
  assert.notEqual(calls[0].params[0], staffGuildId);
  assert.match(calls[0].statement, /guild_id\s*=\s*\$1/);
  assert.equal(await meetsDailyMessageRequirement(query, mainGuildId, '100000000000000001', 13), false);
});

test('all 18 supplied giveaway emoji IDs are registered and unique', () => {
  const emojis = require('../src/giveaways/emojis');
  const values = Object.values(emojis);
  assert.equal(values.length, 18);
  assert.equal(new Set(values.map(item => item.id)).size, 18);
  for (const item of values) {
    assert.match(item.id, /^\\d{17,22}$/);
    assert.ok(item.name);
  }
});
