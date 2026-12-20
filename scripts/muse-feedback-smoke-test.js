'use strict';

// Smoke tests for src/muse-feedback. No Discord, database, or network
// services required: the store is faked and the bridge binds an ephemeral
// localhost port. Run: node scripts/muse-feedback-smoke-test.js

const assert = require('assert');
const { loadConfig, collectionReady } = require('../src/muse-feedback/config');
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

(async () => {
  await testConfig();
  await testCollector();
  await testBridge();
  console.log('All muse-feedback smoke tests passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
