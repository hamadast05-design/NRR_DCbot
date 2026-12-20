'use strict';

// Smoke tests for the Noam AI shared-collector adapter (PR #2).
// Plain node, fake store/channels: no Discord, database, or network.
// Run: node scripts/noam-shared-collector-smoke-test.js

const assert = require('assert');
const { createNoamCollector, collectionReady } = require('../src/noam-ai/collector');

const GUILD_ID = '1082454086231801916';
const PUBLIC_CHANNEL = '111111111111111111';
const PRIVATE_CHANNEL = '222222222222222222';
const NOAM_USER = '830865461021114438';

function fakeConfig(overrides = {}) {
  return {
    guildId: GUILD_ID,
    noamUserIds: [NOAM_USER],
    lookbackDays: 365,
    collectionEnabled: true,
    collectionNoticeAcknowledged: true,
    collectionChannelIds: [PUBLIC_CHANNEL],
    collectionMaxPerChannel: 5000,
    ...overrides,
  };
}

function fakeStore() {
  const state = { rows: [], deleted: [], optouts: new Set(), targets: [], states: [], errors: [] };
  return {
    state,
    async isOptedOut(userId) { return state.optouts.has(userId); },
    async storeMessages(rows) { state.rows.push(...rows); return rows.length; },
    async deleteMessage(id) { state.deleted.push(id); },
    async clearCollectionErrors() {},
    async recordCollectionError(parentId, stage, error) { state.errors.push({ parentId, stage, error }); },
    async registerCollectionTarget(id, type) { state.targets.push({ id, type }); },
    async updateCollectionState(id, before, completed, increment, error) {
      state.states.push({ id, before, completed, increment, error });
    },
  };
}

function fakeChannel({ id, type = 0, isPublic = true, parent = null, messages = [], threads = [] }) {
  const guild = { id: GUILD_ID, roles: { everyone: {} } };
  const channel = {
    id,
    type,
    guild,
    parent,
    parentId: parent?.id || null,
    isDMBased: () => false,
    createdTimestamp: Date.now(),
    isThread: () => type === 11,
    permissionsFor: () => ({ has: () => isPublic }),
    messages: {
      fetch: async ({ before } = {}) => {
        const start = before ? messages.findIndex((m) => m.id === before) + 1 : 0;
        const batch = messages.slice(start, start + 100);
        return new Map(batch.map((m) => [m.id, m]));
      },
    },
    threads: {
      fetchActive: async () => ({ threads: new Map(threads.map((t) => [t.id, t])) }),
      fetchArchived: async () => ({ threads: new Map(), hasMore: false }),
    },
  };
  return channel;
}

function fakeMessage(channel, overrides = {}) {
  return {
    id: '333333333333333333',
    guildId: GUILD_ID,
    guild: channel.guild,
    channelId: channel.id,
    channel,
    author: { id: '555555555555555555', username: 'member', bot: false },
    member: { displayName: 'Member Display' },
    webhookId: null,
    content: 'convoy at <@999999999999999999> tonight',
    cleanContent: 'convoy at @someone tonight',
    attachments: { size: 0 },
    createdAt: new Date(),
    createdTimestamp: Date.now(),
    ...overrides,
  };
}

async function testGates() {
  assert.strictEqual(collectionReady(fakeConfig()), true);
  assert.strictEqual(collectionReady(fakeConfig({ collectionEnabled: false })), false);
  assert.strictEqual(collectionReady(fakeConfig({ collectionNoticeAcknowledged: false })), false);
  assert.strictEqual(collectionReady(fakeConfig({ collectionChannelIds: [] })), false);

  const store = fakeStore();
  const channel = fakeChannel({ id: PUBLIC_CHANNEL });
  // Empty allowlist collects nothing even with both switches on.
  const noAllowlist = createNoamCollector({ cfg: fakeConfig({ collectionChannelIds: [] }), store });
  assert.strictEqual((await noAllowlist.storeLiveMessage(fakeMessage(channel))).stored, false);
  // Live kill switch off collects nothing.
  const switchedOff = createNoamCollector({ cfg: fakeConfig({ collectionEnabled: false }), store });
  assert.strictEqual((await switchedOff.storeLiveMessage(fakeMessage(channel))).stored, false);
  assert.strictEqual(store.state.rows.length, 0);
  console.log('ok - collection gates (switches, notice, empty allowlist)');
}

async function testLiveCollection() {
  const store = fakeStore();
  const collector = createNoamCollector({ cfg: fakeConfig(), store });
  const channel = fakeChannel({ id: PUBLIC_CHANNEL });

  const result = await collector.storeLiveMessage(fakeMessage(channel));
  assert.strictEqual(result.stored, true);
  assert.strictEqual(store.state.rows.length, 1);
  const row = store.state.rows[0];
  assert.strictEqual(row.userId, '555555555555555555');
  assert.strictEqual(row.username, 'Member Display'); // display name preserved
  assert.strictEqual(row.content, 'convoy at @someone tonight'); // cleanContent
  assert.strictEqual(row.isNoam, false);

  // Noam's own simulated user IDs keep the is_noam flag.
  await collector.storeLiveMessage(fakeMessage(channel, {
    id: '444444444444444444',
    author: { id: NOAM_USER, username: 'noam', bot: false },
  }));
  assert.strictEqual(store.state.rows[1].isNoam, true);

  // Private configured channel, sensitive content, opt-outs, bots: never stored.
  const privateChannel = fakeChannel({ id: PUBLIC_CHANNEL, isPublic: false });
  assert.strictEqual((await collector.storeLiveMessage(fakeMessage(privateChannel, { id: '1' }))).stored, false);
  assert.strictEqual((await collector.storeLiveMessage(fakeMessage(channel, { id: '2', content: 'mail a@b.com', cleanContent: 'mail a@b.com' }))).stored, false);
  store.state.optouts.add('555555555555555555');
  assert.strictEqual((await collector.storeLiveMessage(fakeMessage(channel, { id: '3' }))).stored, false);
  store.state.optouts.clear();
  assert.strictEqual((await collector.storeLiveMessage(fakeMessage(channel, {
    id: '4', author: { id: '6', username: 'bot', bot: true },
  }))).stored, false);
  assert.strictEqual(store.state.rows.length, 2);

  // Edit into sensitive content deletes the stored copy; delete syncs too.
  await collector.handleMessageUpdate(null, fakeMessage(channel, { content: 'password: x', cleanContent: 'password: x' }));
  assert.ok(store.state.deleted.includes('333333333333333333'));
  await collector.handleMessageDelete(fakeMessage(channel, { id: '444444444444444444' }));
  assert.ok(store.state.deleted.includes('444444444444444444'));
  console.log('ok - live collection mapping, privacy filters, edit/delete sync');
}

async function testHistoricalCollection() {
  const store = fakeStore();
  // Historical collection keeps original semantics: notice + allowlist,
  // even while the live switch is still off.
  const cfg = fakeConfig({
    collectionEnabled: false,
    collectionChannelIds: [PUBLIC_CHANNEL, PRIVATE_CHANNEL],
  });
  const collector = createNoamCollector({ cfg, store });

  const thread = fakeChannel({ id: '666666666666666666', type: 11 });
  const publicChannel = fakeChannel({ id: PUBLIC_CHANNEL, threads: [] });
  thread.parent = publicChannel;
  thread.parentId = PUBLIC_CHANNEL;
  publicChannel.threads.fetchActive = async () => ({ threads: new Map([[thread.id, thread]]) });
  const privateChannel = fakeChannel({ id: PRIVATE_CHANNEL, isPublic: false });

  const history = [
    fakeMessage(publicChannel, { id: '777777777777777777', content: 'old convoy tip', cleanContent: 'old convoy tip' }),
    fakeMessage(publicChannel, { id: '888888888888888888', content: 'another tip', cleanContent: 'another tip' }),
  ];
  publicChannel.messages.fetch = async ({ before } = {}) => {
    const start = before ? history.findIndex((m) => m.id === before) + 1 : 0;
    return new Map(history.slice(start).map((m) => [m.id, m]));
  };
  thread.messages.fetch = async () => new Map([[
    '999999999999999999',
    fakeMessage(thread, { id: '999999999999999999', content: 'thread tip', cleanContent: 'thread tip' }),
  ]]);

  const channels = new Map([[PUBLIC_CHANNEL, publicChannel], [PRIVATE_CHANNEL, privateChannel], [thread.id, thread]]);
  const guild = {
    id: GUILD_ID,
    channels: {
      cache: { get: (id) => channels.get(id) },
      fetch: async (id) => channels.get(id) || null,
    },
  };

  const report = await collector.collectGuild(guild);
  assert.strictEqual(report.started, true);
  assert.strictEqual(report.discovered, 2); // public channel + its public thread; private skipped
  assert.strictEqual(report.skipped, 1);
  assert.strictEqual(report.completed, 2);
  assert.strictEqual(report.newlyStored, 3);
  assert.strictEqual(store.state.rows.length, 3);
  assert.ok(store.state.states.every((s) => s.completed));

  // Notice gate still locks historical collection.
  const locked = createNoamCollector({ cfg: fakeConfig({ collectionNoticeAcknowledged: false }), store: fakeStore() });
  await assert.rejects(() => locked.collectGuild(guild), /notice/);
  console.log('ok - historical collection (allowlist, threads, private skip, notice gate)');
}

(async () => {
  await testGates();
  await testLiveCollection();
  await testHistoricalCollection();
  console.log('All noam shared-collector smoke tests passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
