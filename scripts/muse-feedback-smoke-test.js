'use strict';

// Smoke tests for src/muse-feedback. No Discord, database, or network
// services required: the store is faked and the bridge binds an ephemeral
// localhost port. Run: node scripts/muse-feedback-smoke-test.js

const assert = require('assert');
const { loadConfig, collectionReady, DEFAULT_REVIEW_CHANNEL_ID } = require('../src/muse-feedback/config');
const channelSelection = require('../src/muse-feedback/channel-selection');
const { buildPickerContainer, command: pickerCommand } = require('../src/muse-feedback/channel-picker');
const collector = require('../src/muse-feedback/collector');
const { createBridgeServer, secretMatches } = require('../src/muse-feedback/bridge');

const CHANNEL = '111111111111111111';
const THREAD_PARENT = '222222222222222222';

function readyConfig(overrides = {}) {
  return {
    ...loadConfig({
      MUSE_FEEDBACK_ENABLED: 'true',
      MUSE_FEEDBACK_COLLECTION_ENABLED: 'true',
      MUSE_FEEDBACK_NOTICE_ACKNOWLEDGED: 'true',
      MUSE_FEEDBACK_CHANNEL_IDS: `${CHANNEL}, ${THREAD_PARENT}`,
    }),
    ...overrides,
  };
}

function fakeMessage(overrides = {}) {
  return {
    id: '333333333333333333',
    guildId: '444444444444444444',
    channelId: CHANNEL,
    channel: { id: CHANNEL, parentId: null },
    author: { id: '555555555555555555', username: 'member', bot: false },
    webhookId: null,
    content: 'Please add a weekend convoy event!',
    attachments: { size: 0 },
    createdAt: new Date(),
    ...overrides,
  };
}

function fakeStore() {
  const state = { messages: new Map(), optouts: new Set(), proposals: [], digests: [], runs: [] };
  return {
    state,
    async isOptedOut(userId) { return state.optouts.has(userId); },
    async storeMessage(record) { state.messages.set(record.messageId, record); },
    async deleteMessage(id) { return state.messages.delete(id) ? 1 : 0; },
    async stats() { return { messages: state.messages.size, pending_proposals: state.proposals.length }; },
    async listMessages() { return [...state.messages.values()]; },
    async listDigests() { return state.digests; },
    async createDigest(digest) { const row = { id: state.digests.length + 1, ...digest }; state.digests.push(row); return row; },
    async listProposals() { return state.proposals; },
    async createProposal(proposal) {
      const row = { id: state.proposals.length + 1, status: 'pending', ...proposal };
      state.proposals.push(row);
      return row;
    },
    async recordRun(run) { const row = { id: state.runs.length + 1, ...run }; state.runs.push(row); return row; },
  };
}

async function testConfig() {
  const off = loadConfig({});
  assert.strictEqual(off.enabled, false);
  // Review channel defaults to the ID stored in the repo; env overrides.
  assert.strictEqual(DEFAULT_REVIEW_CHANNEL_ID, '1584103524340338802');
  assert.strictEqual(off.reviewChannelId, DEFAULT_REVIEW_CHANNEL_ID);
  assert.strictEqual(
    loadConfig({ MUSE_FEEDBACK_REVIEW_CHANNEL_ID: '999999999999999999' }).reviewChannelId,
    '999999999999999999',
  );
  assert.strictEqual(collectionReady(off), false);
  assert.deepStrictEqual(off.channelIds, []);

  const ready = readyConfig();
  assert.strictEqual(collectionReady(ready), true);
  assert.deepStrictEqual(ready.channelIds, [CHANNEL, THREAD_PARENT]);

  // Collection must stay off without the notice acknowledgement or allowlist.
  assert.strictEqual(collectionReady(readyConfig({ noticeAcknowledged: false })), false);
  assert.strictEqual(collectionReady(readyConfig({ channelIds: [] })), false);
  console.log('ok - config parsing and collection gates');
}

async function testCollector() {
  const cfg = readyConfig();
  const store = fakeStore();

  assert.strictEqual(collector.isEligibleMessage(fakeMessage(), cfg), true);
  assert.strictEqual(collector.isEligibleMessage(fakeMessage({ author: { id: '1', bot: true } }), cfg), false);
  assert.strictEqual(collector.isEligibleMessage(fakeMessage({ channelId: '999999999999999999', channel: { id: '999999999999999999', parentId: null } }), cfg), false);
  assert.strictEqual(collector.isEligibleMessage(fakeMessage({ content: '   ' }), cfg), false);
  assert.strictEqual(collector.isEligibleMessage(fakeMessage({ content: 'mail me at a@b.com' }), cfg), false);
  assert.strictEqual(collector.hasSensitivePattern('password: hunter2'), true);
  // Threads under an allowlisted parent channel are eligible.
  assert.strictEqual(collector.isEligibleMessage(fakeMessage({
    channelId: '666666666666666666',
    channel: { id: '666666666666666666', parentId: THREAD_PARENT },
  }), cfg), true);

  let result = await collector.collectMessage(fakeMessage(), { cfg, store });
  assert.deepStrictEqual(result, { stored: true });
  assert.strictEqual(store.state.messages.size, 1);

  // Opted-out authors are never stored.
  store.state.optouts.add('555555555555555555');
  result = await collector.collectMessage(fakeMessage({ id: '777777777777777777' }), { cfg, store });
  assert.strictEqual(result.stored, false);
  assert.strictEqual(store.state.messages.size, 1);
  store.state.optouts.clear();

  // Editing into sensitive content deletes the stored copy.
  result = await collector.handleMessageUpdate(null, fakeMessage({ content: 'my email is a@b.com' }), { cfg, store });
  assert.strictEqual(result.stored, false);
  assert.strictEqual(store.state.messages.size, 0);

  // Deletion removes the copy; disabled collection stores nothing.
  await collector.collectMessage(fakeMessage(), { cfg, store });
  assert.strictEqual(await collector.handleMessageDelete(fakeMessage(), { store }), 1);
  result = await collector.collectMessage(fakeMessage(), { cfg: readyConfig({ collectionEnabled: false }), store });
  assert.strictEqual(result.stored, false);
  console.log('ok - collector eligibility, opt-out, edit/delete handling');
}

async function testBridge() {
  assert.strictEqual(secretMatches('abc', 'abc'), true);
  assert.strictEqual(secretMatches('abc', 'abd'), false);
  assert.strictEqual(secretMatches('', 'abc'), false);

  const cfg = readyConfig({ bridgeSecret: 'test-secret-that-is-long-enough' });
  const store = fakeStore();
  let reviewed = null;
  const server = createBridgeServer({
    cfg,
    store,
    onProposal: async (proposal) => { reviewed = proposal; return true; },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: `Bearer ${cfg.bridgeSecret}`, 'Content-Type': 'application/json' };
  try {
    let res = await fetch(`${base}/health`);
    assert.strictEqual(res.status, 200);

    res = await fetch(`${base}/feedback/stats`);
    assert.strictEqual(res.status, 401);

    res = await fetch(`${base}/feedback/stats`, { headers: auth });
    assert.strictEqual(res.status, 200);

    res = await fetch(`${base}/feedback/proposals`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ kind: 'event', title: 'Weekend convoy', body: 'Run a convoy event on Saturday.' }),
    });
    assert.strictEqual(res.status, 201);
    const payload = await res.json();
    assert.strictEqual(payload.reviewPosted, true);
    assert.strictEqual(reviewed.title, 'Weekend convoy');
    assert.strictEqual(store.state.proposals[0].status, 'pending');

    res = await fetch(`${base}/feedback/proposals`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ title: 'Missing body' }),
    });
    assert.strictEqual(res.status, 400);

    res = await fetch(`${base}/nope`, { headers: auth });
    assert.strictEqual(res.status, 404);
  } finally {
    server.close();
  }
  console.log('ok - bridge auth and routes');
}

async function testChannelSelection() {
  const REVIEW = DEFAULT_REVIEW_CHANNEL_ID;
  const GUILD = '444444444444444444';
  const descriptor = (overrides = {}) => ({
    id: '111111111111111111', name: 'general', type: 0, guildId: GUILD, publicReadable: true, ...overrides,
  });
  const channels = [
    descriptor(),
    descriptor({ id: '222222222222222222', name: 'announcements', type: 5 }),
    descriptor({ id: '333333333333333333', name: 'suggestions', type: 15 }),
    descriptor({ id: '444444444444444441', name: 'staff-only', publicReadable: false }),
    descriptor({ id: '444444444444444442', name: 'mod-logs' }),
    descriptor({ id: '444444444444444443', name: 'audit_log' }),
    descriptor({ id: REVIEW, name: 'muse-review', publicReadable: false }),
    descriptor({ id: '444444444444444444', name: 'voice', type: 2 }),
    descriptor({ id: '444444444444444445', name: 'dm', type: 1, guildId: null }),
    descriptor({ id: '444444444444444446', name: 'blog-updates' }),
  ];
  const { accepted, rejected } = channelSelection.validateSelection(
    [...channels.map((c) => c.id), '999999999999999999'],
    channels,
    { reviewChannelId: REVIEW, guildId: GUILD },
  );
  assert.deepStrictEqual(accepted, [
    '111111111111111111', '222222222222222222', '333333333333333333', '444444444444444446',
  ]);
  const reasons = Object.fromEntries(rejected.map((r) => [r.id, r.reason]));
  assert.strictEqual(reasons['444444444444444441'], 'private');
  assert.strictEqual(reasons['444444444444444442'], 'logs-channel');
  assert.strictEqual(reasons['444444444444444443'], 'logs-channel');
  assert.strictEqual(reasons[REVIEW], 'review-channel');
  assert.strictEqual(reasons['444444444444444444'], 'unsupported-type');
  assert.strictEqual(reasons['444444444444444445'], 'dm');
  assert.strictEqual(reasons['999999999999999999'], 'not-found');
  assert.strictEqual(channelSelection.looksLikeLogsChannel('catalogue'), false);

  // Chunking: >25 channels split into 25-option menus, 3 menus per page.
  const many = Array.from({ length: 80 }, (_, i) => descriptor({
    id: String(100000000000000000n + BigInt(i)),
    name: `channel-${i}`,
    parentName: 'Community',
  }));
  const chunks = channelSelection.chunkChannels(many);
  assert.deepStrictEqual(chunks.map((c) => c.length), [25, 25, 25, 5]);
  assert.strictEqual(channelSelection.pageCount(80), 2);
  assert.strictEqual(channelSelection.pageCount(75), 1);
  assert.strictEqual(channelSelection.pageCount(0), 1);

  // Picker container: page 1 has 3 select menus (25/25/25) + button row,
  // with the current selection pre-ticked.
  const cfg = readyConfig();
  const session = {
    id: 'abc123', userId: '1', guildId: GUILD, eligible: many,
    pending: new Set([many[0].id, many[30].id]), page: 0, collectionOn: false,
  };
  const json = buildPickerContainer(session, cfg).toJSON();
  const rows = json.components.filter((c) => c.type === 1);
  assert.strictEqual(rows.length, 4); // 3 select menus + buttons
  assert.deepStrictEqual(rows.slice(0, 3).map((r) => r.components[0].options.length), [25, 25, 25]);
  assert.strictEqual(rows[0].components[0].options[0].default, true);
  assert.strictEqual(rows[1].components[0].options[5].default, true);
  assert.deepStrictEqual(
    rows[3].components.map((b) => b.label),
    ['◀ Prev', 'Next ▶', 'Select all public', 'Clear', 'Save'],
  );
  const page2 = buildPickerContainer({ ...session, page: 1 }, cfg).toJSON();
  const page2Rows = page2.components.filter((c) => c.type === 1);
  assert.strictEqual(page2Rows.length, 2); // 1 menu (5 options) + buttons
  assert.strictEqual(page2Rows[0].components[0].options.length, 5);

  // Slash command shape: guild-only, Manage Server default permission.
  const commandJson = pickerCommand.toJSON();
  assert.strictEqual(commandJson.name, 'muse-feedback-channels');
  assert.deepStrictEqual(commandJson.contexts, [0]);
  assert.strictEqual(commandJson.default_member_permissions, '32');

  // Persistence with a fake store: saved selection overrides env fallback,
  // including a stored empty list; no stored row keeps the env list.
  const backing = { value: null };
  const configStore = {
    async getChannelSelection() { return backing.value; },
    async saveChannelSelection(ids) { backing.value = [...ids]; },
  };
  const liveCfg = readyConfig();
  let loaded = await channelSelection.loadChannelSelection({ store: configStore, cfg: liveCfg });
  assert.strictEqual(loaded.source, 'env');
  assert.deepStrictEqual(liveCfg.channelIds, [CHANNEL, THREAD_PARENT]);

  await channelSelection.saveChannelSelection({
    store: configStore, cfg: liveCfg, ids: ['222222222222222222'], updatedBy: '1',
  });
  assert.deepStrictEqual(backing.value, ['222222222222222222']);
  assert.deepStrictEqual(liveCfg.channelIds, ['222222222222222222']); // applied live

  const restartedCfg = readyConfig();
  loaded = await channelSelection.loadChannelSelection({ store: configStore, cfg: restartedCfg });
  assert.strictEqual(loaded.source, 'database');
  assert.deepStrictEqual(restartedCfg.channelIds, ['222222222222222222']);

  await channelSelection.saveChannelSelection({ store: configStore, cfg: liveCfg, ids: [] });
  const clearedCfg = readyConfig();
  loaded = await channelSelection.loadChannelSelection({ store: configStore, cfg: clearedCfg });
  assert.strictEqual(loaded.source, 'database');
  assert.deepStrictEqual(clearedCfg.channelIds, []); // stored empty beats env
  assert.strictEqual(collectionReady({ ...clearedCfg, channelIds: clearedCfg.channelIds }), false);
  console.log('ok - channel selection validation, chunking, picker menu, persistence');
}

(async () => {
  await testConfig();
  await testChannelSelection();
  await testCollector();
  await testBridge();
  console.log('All muse-feedback smoke tests passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
