'use strict';

// Smoke tests for src/muse-feedback. No Discord, database, or network
// services required: the store is faked and the bridge binds an ephemeral
// localhost port. Run: node scripts/muse-feedback-smoke-test.js

const assert = require('assert');
const { loadConfig, collectionReady, DEFAULT_REVIEW_CHANNEL_ID, DEFAULT_OWNER_USER_ID } = require('../src/muse-feedback/config');
const chat = require('../src/muse-feedback/chat');
const channelSelection = require('../src/muse-feedback/channel-selection');
const { buildPickerContainer, describeGuildChannels, eligibleChannels, command: pickerCommand } = require('../src/muse-feedback/channel-picker');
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
  const state = { messages: new Map(), optouts: new Set(), proposals: [], digests: [], runs: [], chat: [], nextChatId: 1 };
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
    async createChatPrompt(record) {
      const existing = state.chat.find((r) => r.discord_message_id === record.discordMessageId);
      if (existing) return { prompt: existing, inserted: false };
      const row = {
        id: state.nextChatId++, direction: 'inbound', status: 'pending',
        discord_message_id: record.discordMessageId, guild_id: record.guildId,
        channel_id: record.channelId, author_id: record.authorId,
        content: record.content, referenced_message_id: record.referencedMessageId,
        created_at: record.createdAt,
      };
      state.chat.push(row);
      return { prompt: row, inserted: true };
    },
    async countPendingChatPrompts() {
      return state.chat.filter((r) => r.direction === 'inbound' && ['pending', 'answering'].includes(r.status)).length;
    },
    async listChatPrompts({ status = 'pending', limit = 20 } = {}) {
      return state.chat
        .filter((r) => r.direction === 'inbound' && (!status || r.status === status))
        .slice(0, limit);
    },
    async listChatContext(limit = 10) {
      return state.chat
        .filter((r) => r.direction === 'inbound' && r.status === 'answered')
        .slice(-limit)
        .map((prompt) => ({
          prompt_id: prompt.id, prompt: prompt.content,
          reply: state.chat.find((r) => r.reply_to_chat_id === prompt.id)?.content || null,
        }));
    },
    async getChatPrompt(id) {
      return state.chat.find((r) => r.id === Number(id) && r.direction === 'inbound') || null;
    },
    async claimChatPrompt(id) {
      const row = await this.getChatPrompt(id);
      if (!row || row.status !== 'pending') return null;
      row.status = 'answering';
      return row;
    },
    async completeChatPrompt(id, { body, discordMessageIds }) {
      const prompt = await this.getChatPrompt(id);
      const row = {
        id: state.nextChatId++, direction: 'outbound', status: 'sent',
        channel_id: prompt.channel_id, author_id: 'muse', content: body,
        reply_to_chat_id: prompt.id, discord_message_ids: discordMessageIds,
      };
      state.chat.push(row);
      prompt.status = 'answered';
      return row;
    },
    async failChatPrompt(id, error) {
      const row = await this.getChatPrompt(id);
      if (row) { row.status = 'failed'; row.error = error; }
    },
    async createOutboundChatMessage({ body, pingOwner, channelId }) {
      const row = {
        id: state.nextChatId++, direction: 'outbound', status: 'pending',
        channel_id: channelId, author_id: 'muse', content: body, ping_owner: pingOwner,
      };
      state.chat.push(row);
      return row;
    },
    async completeOutboundChatMessage(id, { discordMessageIds }) {
      const row = state.chat.find((r) => r.id === id);
      row.status = 'sent';
      row.discord_message_ids = discordMessageIds;
      return row;
    },
    async failOutboundChatMessage(id, error) {
      const row = state.chat.find((r) => r.id === id);
      if (row) { row.status = 'failed'; row.error = error; }
    },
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
  assert.strictEqual(DEFAULT_OWNER_USER_ID, '1427371780087222463');
  assert.strictEqual(off.ownerUserId, DEFAULT_OWNER_USER_ID);
  assert.strictEqual(
    loadConfig({ MUSE_FEEDBACK_OWNER_USER_ID: '999999999999999999' }).ownerUserId,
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
  const postedReplies = [];
  const postedMessages = [];
  const chatService = chat.createChatService({
    store,
    reviewChannelId: cfg.reviewChannelId,
    postReply: async (prompt, body) => { postedReplies.push({ prompt, body }); return ['900000000000000001']; },
    postMessage: async (body, opts) => { postedMessages.push({ body, opts }); return ['900000000000000002']; },
  });
  const server = createBridgeServer({
    cfg,
    store,
    chatService,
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

    // Chat relay: seed a pending prompt, list it, reply once (idempotent).
    const seeded = await store.createChatPrompt({
      discordMessageId: '800000000000000001', guildId: '444444444444444444',
      channelId: cfg.reviewChannelId, authorId: cfg.ownerUserId,
      content: 'What are players asking for?', referencedMessageId: null,
      createdAt: new Date(),
    });
    const dup = await store.createChatPrompt({
      discordMessageId: '800000000000000001', guildId: '444444444444444444',
      channelId: cfg.reviewChannelId, authorId: cfg.ownerUserId,
      content: 'duplicate', referencedMessageId: null, createdAt: new Date(),
    });
    assert.strictEqual(dup.inserted, false);
    assert.strictEqual(dup.prompt.id, seeded.prompt.id);

    res = await fetch(`${base}/feedback/chat?status=pending`, { headers: auth });
    assert.strictEqual(res.status, 200);
    let chatPayload = await res.json();
    assert.strictEqual(chatPayload.prompts.length, 1);
    assert.strictEqual(chatPayload.prompts[0].content, 'What are players asking for?');
    assert.deepStrictEqual(chatPayload.context, []);

    res = await fetch(`${base}/feedback/chat/${seeded.prompt.id}/reply`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ body: 'Mostly weekend events.' }),
    });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(postedReplies.length, 1);

    res = await fetch(`${base}/feedback/chat/${seeded.prompt.id}/reply`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ body: 'again' }),
    });
    assert.strictEqual(res.status, 409); // no double-post
    assert.strictEqual(postedReplies.length, 1);

    res = await fetch(`${base}/feedback/chat?status=pending`, { headers: auth });
    chatPayload = await res.json();
    assert.strictEqual(chatPayload.prompts.length, 0);
    assert.strictEqual(chatPayload.context.length, 1);
    assert.strictEqual(chatPayload.context[0].reply, 'Mostly weekend events.');

    res = await fetch(`${base}/feedback/chat/messages`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ body: 'Brainstorm: convoy Fridays.', ping_owner: true }),
    });
    assert.strictEqual(res.status, 201);
    assert.strictEqual(postedMessages.length, 1);
    assert.strictEqual(postedMessages[0].opts.pingOwner, true);
    const outbound = store.state.chat.find((r) => r.content.startsWith('Brainstorm'));
    assert.strictEqual(outbound.channel_id, cfg.reviewChannelId);
    assert.strictEqual(outbound.status, 'sent');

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
    id: '111111111111111111', name: 'general', type: 0, guildId: GUILD,
    publicReadable: true, verifiedReadable: false, communityReadable: true,
    visibility: 'public', ...overrides,
  });
  const channels = [
    descriptor(),
    descriptor({ id: '222222222222222222', name: 'announcements', type: 5 }),
    descriptor({ id: '333333333333333333', name: 'suggestions', type: 15 }),
    descriptor({ id: '444444444444444441', name: 'staff-only', publicReadable: false, verifiedReadable: false, communityReadable: false, visibility: null }),
    descriptor({ id: '444444444444444447', name: 'verified-chat', publicReadable: false, verifiedReadable: true, communityReadable: true, visibility: 'verified' }),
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
    '111111111111111111', '222222222222222222', '333333333333333333',
    '444444444444444447', // verified-only is community-readable
    '444444444444444446',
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


  const cfg = readyConfig();
  assert.strictEqual(cfg.verifiedRoleName, 'Verified'); // repo-config default
  assert.strictEqual(cfg.verifiedRoleId, null);
  assert.strictEqual(loadConfig({ MUSE_FEEDBACK_VERIFIED_ROLE_ID: '900000000000000002' }).verifiedRoleId, '900000000000000002');
  assert.strictEqual(loadConfig({ MUSE_FEEDBACK_VERIFIED_ROLE_NAME: 'Member' }).verifiedRoleName, 'Member');

  // Verified-role resolution: exact name (case-insensitive), ID override
  // wins, missing/duplicate names fall back with a warning, never guess.
  const roles = [
    { id: '900000000000000001', name: '@everyone' },
    { id: '900000000000000002', name: 'verified' },
    { id: '900000000000000003', name: 'Staff' },
  ];
  let resolved = channelSelection.resolveVerifiedRole(roles, { verifiedRoleName: 'Verified' });
  assert.strictEqual(resolved.role.id, '900000000000000002');
  assert.strictEqual(resolved.warning, null);
  resolved = channelSelection.resolveVerifiedRole(
    [...roles, { id: '900000000000000004', name: 'Verified' }],
    { verifiedRoleName: 'Verified', verifiedRoleId: '900000000000000004' },
  );
  assert.strictEqual(resolved.role.id, '900000000000000004'); // ID beats duplicate names
  resolved = channelSelection.resolveVerifiedRole(roles, { verifiedRoleName: 'Member' });
  assert.strictEqual(resolved.role, null);
  assert.match(resolved.warning, /No role named "Member"/);
  resolved = channelSelection.resolveVerifiedRole(
    [...roles, { id: '900000000000000004', name: 'VERIFIED' }],
    { verifiedRoleName: 'Verified' },
  );
  assert.strictEqual(resolved.role, null);
  assert.match(resolved.warning, /2 roles are named "Verified"/);
  resolved = channelSelection.resolveVerifiedRole(roles, { verifiedRoleId: '900000000000000099' });
  assert.strictEqual(resolved.role, null);
  assert.match(resolved.warning, /was not found/);

  // Fake guild: descriptors mark public vs verified-only, staff-only is
  // excluded, and a missing Verified role falls back to @everyone-only.
  const everyoneRole = { id: GUILD, name: '@everyone' };
  const verifiedRole = { id: '900000000000000002', name: 'Verified' };
  const staffRole = { id: '900000000000000003', name: 'Staff' };
  const fakeChannel = (id, name, viewers) => ({
    id, name, type: 0, rawPosition: Number(id.slice(-2)), parent: { name: 'Community' },
    permissionsFor: (role) => ({ has: () => viewers.includes(role.id) }),
  });
  const fakeGuild = (roleList) => ({
    id: GUILD,
    roles: { everyone: everyoneRole, cache: new Map(roleList.map((r) => [r.id, r])) },
    channels: { cache: new Map([
      ['111111111111111111', fakeChannel('111111111111111111', 'rules', [GUILD])],
      ['222222222222222222', fakeChannel('222222222222222222', 'general-chat', [verifiedRole.id])],
      ['333333333333333333', fakeChannel('333333333333333333', 'staff-room', [staffRole.id])],
      ['444444444444444448', fakeChannel('444444444444444448', 'mod-logs', [verifiedRole.id])],
    ]) },
  });
  const described = describeGuildChannels(fakeGuild([everyoneRole, verifiedRole, staffRole]), cfg);
  assert.strictEqual(described.warning, null);
  const visibility = Object.fromEntries(described.channels.map((c) => [c.name, c.visibility]));
  assert.deepStrictEqual(visibility, {
    rules: 'public', 'general-chat': 'verified', 'staff-room': null, 'mod-logs': 'verified',
  });
  let picker = eligibleChannels(fakeGuild([everyoneRole, verifiedRole, staffRole]), cfg);
  assert.deepStrictEqual(picker.eligible.map((c) => c.name), ['rules', 'general-chat']);
  picker = eligibleChannels(fakeGuild([everyoneRole, staffRole]), cfg);
  assert.deepStrictEqual(picker.eligible.map((c) => c.name), ['rules']); // fallback
  assert.match(picker.warning, /No role named "Verified"/);

  // Container labels distinguish public vs verified-only and surface the
  // fallback warning.
  const labelled = buildPickerContainer({
    id: 'def456', userId: '1', guildId: GUILD, page: 0, collectionOn: true,
    eligible: [
      descriptor({ name: 'rules', parentName: 'Official' }),
      descriptor({ id: '222222222222222222', name: 'general-chat', parentName: 'Community', publicReadable: false, verifiedReadable: true, visibility: 'verified' }),
    ],
    pending: new Set(), warning: 'No role named "Verified" was found; showing @everyone-readable channels only.',
  }, cfg).toJSON();
  const labelledText = JSON.stringify(labelled);
  assert.match(labelledText, /Official · Public/);
  assert.match(labelledText, /Community · Verified only/);
  assert.match(labelledText, /1 public, 1 verified-only/);
  assert.match(labelledText, /⚠️ No role named/);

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
    ['◀ Prev', 'Next ▶', 'Select all community', 'Clear', 'Save'],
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


async function testChatRelay() {
  const cfg = readyConfig();
  const BOT = '777777777777777777';
  const base = {
    id: '800000000000000010', guildId: '444444444444444444',
    channelId: cfg.reviewChannelId,
    author: { id: cfg.ownerUserId, bot: false }, webhookId: null,
    content: `<@${BOT}> what is trending?`, reference: null,
    mentions: { users: new Map([[BOT, {}]]) }, createdAt: new Date(),
  };
  const detected = chat.detectChatPrompt(base, { cfg, botUserId: BOT });
  assert.ok(detected);
  assert.strictEqual(detected.content, 'what is trending?'); // mention stripped

  // Reply to a bot message counts; reply to anyone else does not.
  const reply = { ...base, content: 'and events?', mentions: { users: new Map() }, reference: { messageId: '800000000000000009' } };
  assert.ok(chat.detectChatPrompt(reply, { cfg, botUserId: BOT, referencedAuthorId: BOT }));
  assert.strictEqual(chat.detectChatPrompt(reply, { cfg, botUserId: BOT, referencedAuthorId: '123' }), null);

  // Everyone/everywhere else is ignored.
  assert.strictEqual(chat.detectChatPrompt({ ...base, author: { id: '555555555555555555', bot: false } }, { cfg, botUserId: BOT }), null);
  assert.strictEqual(chat.detectChatPrompt({ ...base, channelId: CHANNEL }, { cfg, botUserId: BOT }), null);
  assert.strictEqual(chat.detectChatPrompt({ ...base, guildId: null }, { cfg, botUserId: BOT }), null);
  assert.strictEqual(chat.detectChatPrompt({ ...base, author: { id: cfg.ownerUserId, bot: true } }, { cfg, botUserId: BOT }), null);
  assert.strictEqual(chat.detectChatPrompt({ ...base, webhookId: '1' }, { cfg, botUserId: BOT }), null);
  assert.strictEqual(chat.detectChatPrompt({ ...base, content: 'just chatting', mentions: { users: new Map() } }, { cfg, botUserId: BOT }), null);

  // Prompt length cap.
  const long = chat.detectChatPrompt(
    { ...base, content: `<@${BOT}> ${'x'.repeat(5000)}` }, { cfg, botUserId: BOT },
  );
  assert.strictEqual(long.content.length, chat.MAX_PROMPT_CHARS);

  // Chunking stays under the Discord limit and preserves content.
  const body = Array.from({ length: 200 }, (_, i) => `line ${i} ${'y'.repeat(30)}`).join('\n');
  const chunks = chat.chunkText(body);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.length <= chat.DISCORD_MESSAGE_LIMIT));
  assert.strictEqual(chunks.join('\n'), body);

  // Proposal payload pings Alfadil only and labels brainstorm ideas.
  const { buildProposalMessage } = require('../src/muse-feedback/index');
  const payload = buildProposalMessage({
    id: 7, kind: 'brainstorm', title: 'Convoy Fridays', body: 'Weekly convoy.', rationale: 'Fun.',
  });
  assert.strictEqual(payload.content, `<@${cfg.ownerUserId}>`);
  assert.deepStrictEqual(payload.allowedMentions, { users: [cfg.ownerUserId] });
  const embedJson = payload.embeds[0].toJSON();
  assert.strictEqual(embedJson.fields[0].value, "Brainstorm (Muse's own idea)");
  console.log('ok - chat relay detection, chunking, proposal ping');
}

(async () => {
  await testConfig();
  await testChannelSelection();
  await testCollector();
  await testBridge();
  await testChatRelay();
  console.log('All muse-feedback smoke tests passed.');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
