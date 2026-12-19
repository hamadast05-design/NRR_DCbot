'use strict';

// Smoke tests for src/game-advice. No Discord, database, or network services
// required: stores/cores are faked and the bridge binds an ephemeral
// localhost port. Run: node scripts/game-advice-smoke-test.js

const assert = require('assert');
const { loadConfig, collectionReady } = require('../src/game-advice/config');
const collector = require('../src/game-advice/collector');
const { validateTipCandidate } = require('../src/game-advice/tips');
const { createBridgeServer, secretMatches } = require('../src/game-advice/bridge');

const CHANNEL = '111111111111111111';
const THREAD_PARENT = '222222222222222222';
const SOURCE_ID = '333333333333333333';

function readyConfig(overrides = {}) {
  return {
    ...loadConfig({
      GAME_ADVICE_ENABLED: 'true',
      GAME_ADVICE_COLLECTION_ENABLED: 'true',
      GAME_ADVICE_NOTICE_ACKNOWLEDGED: 'true',
      GAME_ADVICE_CHANNEL_IDS: `${CHANNEL}, ${THREAD_PARENT}`,
    }),
    ...overrides,
  };
}

function fakeMessage(overrides = {}) {
  return {
    id: SOURCE_ID,
    guildId: '444444444444444444',
    channelId: CHANNEL,
    channel: { id: CHANNEL, parentId: null },
    author: { id: '555555555555555555', username: 'player', bot: false },
    webhookId: null,
    content: 'Tip: keep a reserve army before declaring war.',
    attachments: { size: 0 },
    createdAt: new Date(),
    ...overrides,
  };
}

function fakeStore() {
  const state = { messages: new Map(), optouts: new Set(), tips: [], runs: [] };
  return {
    state,
    async isOptedOut(userId) { return state.optouts.has(userId); },
    async storeMessage(record) { state.messages.set(record.messageId, record); },
    async deleteMessage(id) { return state.messages.delete(id) ? 1 : 0; },
    async stats() {
      return {
        messages: state.messages.size,
        pending_tips: state.tips.filter((t) => t.status === 'pending').length,
        servable_tips: state.tips.filter((t) => ['approved', 'published'].includes(t.status)).length,
      };
    },
    async listMessages() { return [...state.messages.values()]; },
    async listTips({ status = null, category = null } = {}) {
      return state.tips.filter((t) => (!status || t.status === status) && (!category || t.category === category));
    },
    async createTip(tip) {
      const existing = state.tips.find(
        (t) => t.title.toLowerCase() === tip.title.toLowerCase()
          && ['pending', 'approved', 'published'].includes(t.status),
      );
      if (existing) return { ...existing, duplicate: true };
      const row = {
        id: state.tips.length + 1,
        status: 'pending',
        source_message_ids: tip.sourceMessageIds,
        created_by: tip.createdBy,
        ...tip,
        duplicate: false,
      };
      state.tips.push(row);
      return row;
    },
    async randomServableTip({ category = null } = {}) {
      const tip = state.tips.find(
        (t) => ['approved', 'published'].includes(t.status) && (!category || t.category === category),
      );
      if (!tip) return null;
      tip.status = 'published';
      tip.times_served = (tip.times_served || 0) + 1;
      return tip;
    },
    async recordRun(run) { const row = { id: state.runs.length + 1, ...run }; state.runs.push(row); return row; },
  };
}

async function testConfig() {
  const off = loadConfig({});
  assert.strictEqual(off.enabled, false);
  assert.strictEqual(off.autoPostEnabled, false);
  assert.strictEqual(collectionReady(off), false);
  assert.deepStrictEqual(off.channelIds, []);
  assert.ok(off.categories.includes('combat'));

  const ready = readyConfig();
  assert.strictEqual(collectionReady(ready), true);
  assert.strictEqual(collectionReady(readyConfig({ noticeAcknowledged: false })), false);
  assert.strictEqual(collectionReady(readyConfig({ channelIds: [] })), false);
  console.log('ok - config parsing and collection gates');
}

async function testTipValidation() {
  const cfg = readyConfig();
  const good = validateTipCandidate({
    category: 'Combat',
    title: 'Keep a reserve',
    body: 'Keep a reserve army before declaring war.',
    sourceMessageIds: [SOURCE_ID, SOURCE_ID, 'not-an-id'],
    confidence: 0.82,
    createdBy: 'muse',
  }, cfg);
  assert.strictEqual(good.ok, true);
  assert.strictEqual(good.tip.category, 'combat');
  assert.deepStrictEqual(good.tip.sourceMessageIds, [SOURCE_ID]);

  // Unknown category, low confidence, missing sources, missing confidence.
  assert.strictEqual(validateTipCandidate({ category: 'nope', title: 'x', body: 'y', confidence: 0.9, sourceMessageIds: [SOURCE_ID] }, cfg).ok, false);
  assert.strictEqual(validateTipCandidate({ category: 'combat', title: 'x', body: 'y', confidence: 0.2, sourceMessageIds: [SOURCE_ID] }, cfg).ok, false);
  assert.strictEqual(validateTipCandidate({ category: 'combat', title: 'x', body: 'y', confidence: 0.9, sourceMessageIds: [] }, cfg).ok, false);
  assert.strictEqual(validateTipCandidate({ category: 'combat', title: 'x', body: 'y', sourceMessageIds: [SOURCE_ID] }, cfg).ok, false);

  // Staff manual tips may omit sources/confidence.
  const staff = validateTipCandidate({
    category: 'beginner', title: 'Read the rules', body: 'Start with the rules channel.', createdBy: 'staff:123',
  }, cfg);
  assert.strictEqual(staff.ok, true);
  assert.strictEqual(staff.tip.confidence, 1);
  console.log('ok - tip quality/source validation');
}

async function testCollector() {
  const cfg = readyConfig();
  const store = fakeStore();

  assert.strictEqual(collector.isEligibleMessage(fakeMessage(), cfg ), true);
  assert.strictEqual(collector.isEligibleMessage(fakeMessage({ author: { id: '1', bot: true } }), cfg ), false);
  assert.strictEqual(collector.isEligibleMessage(fakeMessage({ channelId: '999999999999999999', channel: { id: '999999999999999999', parentId: null } }), cfg ), false);
  assert.strictEqual(collector.isEligibleMessage(fakeMessage({ content: 'mail me at a@b.com' }), cfg ), false);
  assert.strictEqual(collector.isEligibleMessage(fakeMessage({
    channelId: '666666666666666666',
    channel: { id: '666666666666666666', parentId: THREAD_PARENT },
  }), cfg ), true);

  let result = await collector.collectMessage(fakeMessage(), { cfg, store });
  assert.deepStrictEqual(result, { stored: true });

  store.state.optouts.add('555555555555555555');
  result = await collector.collectMessage(fakeMessage({ id: '777777777777777777' }), { cfg, store });
  assert.strictEqual(result.stored, false);
  store.state.optouts.clear();

  result = await collector.handleMessageUpdate(null, fakeMessage({ content: 'my email is a@b.com' }), { cfg, store });
  assert.strictEqual(result.stored, false);
  assert.strictEqual(store.state.messages.size, 0);

  await collector.collectMessage(fakeMessage(), { cfg, store });
  assert.strictEqual(await collector.handleMessageDelete(fakeMessage(), { store }), 1);
  result = await collector.collectMessage(fakeMessage(), { cfg: readyConfig({ collectionEnabled: false }), store });
  assert.strictEqual(result.stored, false);
  console.log('ok - collector eligibility, opt-out, edit/delete (shared core)');
}

async function testBridge() {
  assert.strictEqual(secretMatches('abc', 'abc'), true);
  assert.strictEqual(secretMatches('abc', 'abd'), false);

  const cfg = readyConfig({ bridgeSecret: 'test-secret-that-is-long-enough' });
  const store = fakeStore();
  let reviewed = null;
  const server = createBridgeServer({
    cfg,
    store,
    onTip: async (tip) => { reviewed = tip; return true; },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: `Bearer ${cfg.bridgeSecret}`, 'Content-Type': 'application/json' };
  try {
    let res = await fetch(`${base}/health`);
    assert.strictEqual(res.status, 200);

    res = await fetch(`${base}/game-advice/stats`);
    assert.strictEqual(res.status, 401);

    // Ungrounded candidate is refused.
    res = await fetch(`${base}/game-advice/tips`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ category: 'combat', title: 'No sources', body: 'Trust me.', confidence: 0.9 }),
    });
    assert.strictEqual(res.status, 400);

    res = await fetch(`${base}/game-advice/tips`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        category: 'combat',
        title: 'Keep a reserve',
        body: 'Keep a reserve army before declaring war.',
        source_message_ids: [SOURCE_ID],
        confidence: 0.82,
      }),
    });
    assert.strictEqual(res.status, 201);
    let payload = await res.json();
    assert.strictEqual(payload.reviewPosted, true);
    assert.strictEqual(payload.tip.status, 'pending');
    assert.strictEqual(reviewed.title, 'Keep a reserve');

    // Duplicate title returns the existing tip, no second review post.
    reviewed = null;
    res = await fetch(`${base}/game-advice/tips`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({
        category: 'combat', title: 'keep a reserve', body: 'Again.',
        source_message_ids: [SOURCE_ID], confidence: 0.9,
      }),
    });
    assert.strictEqual(res.status, 200);
    payload = await res.json();
    assert.strictEqual(payload.tip.duplicate, true);
    assert.strictEqual(reviewed, null);

    // Pending tips are not servable; approved ones are, and flip to published.
    res = await fetch(`${base}/game-advice/tips/random`, { headers: auth });
    payload = await res.json();
    assert.strictEqual(payload.tip, null);
    store.state.tips[0].status = 'approved';
    res = await fetch(`${base}/game-advice/tips/random?category=combat`, { headers: auth });
    payload = await res.json();
    assert.strictEqual(payload.tip.status, 'published');
    assert.strictEqual(payload.tip.times_served, 1);

    res = await fetch(`${base}/game-advice/tips/random?category=nope`, { headers: auth });
    assert.strictEqual(res.status, 400);

    res = await fetch(`${base}/other`, { headers: auth });
    assert.strictEqual(res.status, 404);
  } finally {
    server.close();
  }
  console.log('ok - bridge auth, tip submission, dedupe, serving gate');
}

(async () => {
  await testConfig();
  await testTipValidation();
  await testCollector();
  await testBridge();
  console.log('All game-advice smoke tests passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
