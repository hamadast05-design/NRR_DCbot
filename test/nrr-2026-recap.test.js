const test = require('node:test');
const assert = require('node:assert/strict');
const { isWithinWindow, isPublicTextChannel, serializeMessage, csvCell, toCsv } = require('../src/nrr-2026-recap/archive');

test('2026 archive window includes start and excludes next year', () => {
  assert.equal(isWithinWindow(Date.UTC(2026, 0, 1)), true);
  assert.equal(isWithinWindow(Date.UTC(2026, 11, 31, 23, 59, 59, 999)), true);
  assert.equal(isWithinWindow(Date.UTC(2027, 0, 1)), false);
  assert.equal(isWithinWindow('not-a-date'), false);
});

test('CSV cells escape commas, quotes, and line breaks', () => {
  assert.equal(csvCell('plain'), 'plain');
  assert.equal(csvCell('a,b'), '\"a,b\"');
  assert.equal(csvCell('say \"hi\"'), '\"say \"\"hi\"\"\"');
  assert.equal(csvCell('line\nbreak'), '\"line\nbreak\"');
});

test('CSV output uses CRLF records and preserves original message links', () => {
  const row = { message_id:'1', created_at:'2026-01-01T00:00:00.000Z', channel_id:'2', channel_name:'general', author_id:'3', author_name:'Member', content:'hello, world', reply_to_message_id:null, attachment_count:0, message_url:'https://discord.com/channels/1/2/1' };
  const csv = toCsv([row]);
  assert.match(csv, /\r\n/);
  assert.match(csv, /\"hello, world\"/);
  assert.match(csv, /https:\/\/discord.com\/channels\/1\/2\/1/);
});


test('serialization filters bots and out-of-window messages; channel validation rejects private channels', () => {
  const guild = { id: '1', roles: { everyone: { id: 'everyone' } } };
  const channel = { id: '2', guildId: '1', type: 0, name: 'general', permissionsFor: () => ({ has: () => true }) };
  const base = { id: '10', guild, guildId: '1', channel, channelId: '2', author: { id: '3', username: 'Member', bot: false }, member: { displayName: 'Member' }, content: 'A real public moment', attachments: { size: 0 }, createdTimestamp: Date.UTC(2026, 5, 1), url: 'https://discord.com/channels/1/2/10' };
  assert.equal(serializeMessage(base).content, 'A real public moment');
  assert.equal(serializeMessage({ ...base, author: { ...base.author, bot: true } }), null);
  assert.equal(serializeMessage({ ...base, createdTimestamp: Date.UTC(2025, 11, 31) }), null);
  const privateChannel = { ...channel, permissionsFor: () => ({ has: () => false }) };
  assert.equal(isPublicTextChannel(privateChannel, guild), false);
});
