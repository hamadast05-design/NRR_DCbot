const test = require('node:test');
const assert = require('node:assert/strict');
const {
  detectNoamTrigger,
  noamChannelMode,
  isUsableStyleExample,
  selectStyleExamples,
  mergeRecentContext,
} = require('../src/noam-ai/logic');
const {
  isCollectableParent,
  canReadCollectableChannel,
} = require('../src/noam-ai/collector');
const { createCollector } = require('../src/message-collection');

const VERIFIED = '1422995711359848602';
const EVERYONE = '1082454086231801916';

function fakeChannel({ type = 0, readableBy = [], parent = null } = {}) {
  return {
    type,
    parent,
    guild: {
      roles: {
        everyone: { id: EVERYONE },
        cache: new Map([[VERIFIED, { id: VERIFIED }]]),
      },
    },
    isDMBased: () => false,
    permissionsFor: (role) => ({
      has: () => readableBy.includes(role?.id || role),
    }),
  };
}

test('collection accepts @everyone-readable and Verified-readable channels', () => {
  assert.equal(isCollectableParent(fakeChannel({ readableBy: [EVERYONE] }), VERIFIED), true);
  assert.equal(isCollectableParent(fakeChannel({ readableBy: [VERIFIED] }), VERIFIED), true);
  assert.equal(canReadCollectableChannel(fakeChannel({ readableBy: [VERIFIED] }), VERIFIED), true);
});

test('collection never accepts private/logs channels readable by neither', () => {
  assert.equal(isCollectableParent(fakeChannel({ readableBy: [] }), VERIFIED), false);
  assert.equal(isCollectableParent(fakeChannel({ readableBy: ['999999999999999999'] }), VERIFIED), false);
  assert.equal(canReadCollectableChannel(fakeChannel({ readableBy: [] }), VERIFIED), false);
});

test('public threads inherit the Verified-readable gate from their parent', () => {
  const verifiedParent = fakeChannel({ type: 15, readableBy: [VERIFIED] });
  const privateParent = fakeChannel({ type: 15, readableBy: [] });
  assert.equal(
    canReadCollectableChannel(fakeChannel({ type: 11, parent: verifiedParent }), VERIFIED),
    true,
  );
  assert.equal(
    canReadCollectableChannel(fakeChannel({ type: 11, parent: privateParent }), VERIFIED),
    false,
  );
});

test('trigger: bot mention, with the mention stripped from the question', () => {
  const bot = '111111111111111111';
  const result = detectNoamTrigger({ content: `<@${bot}> what happened yesterday?`, botUserId: bot });
  assert.equal(result.triggered, true);
  assert.equal(result.reason, 'bot-mention');
  assert.equal(result.question, 'what happened yesterday?');
  assert.equal(
    detectNoamTrigger({ content: 'hey', botUserId: bot, mentionedUserIds: [bot] }).triggered,
    true,
  );
});

test('trigger: addressing Noam by name, but not ordinary General Chat', () => {
  assert.equal(detectNoamTrigger({ content: 'noam what do you think' }).reason, 'name');
  assert.equal(detectNoamTrigger({ content: "Noam's take on this?" }).triggered, true);
  assert.equal(detectNoamTrigger({ content: 'anyone hosting tonight?' }).triggered, false);
  assert.equal(detectNoamTrigger({ content: 'the noams are coming' }).triggered, false);
});

test('trigger: replying to a Noam webhook message only', () => {
  const hook = '222222222222222222';
  assert.equal(
    detectNoamTrigger({ content: 'lol true', repliedToWebhookId: hook, noamWebhookId: hook }).reason,
    'reply-to-noam',
  );
  assert.equal(
    detectNoamTrigger({ content: 'lol true', repliedToWebhookId: '333333333333333333', noamWebhookId: hook }).triggered,
    false,
  );
  assert.equal(detectNoamTrigger({ content: 'lol true' }).triggered, false);
});

test('style examples filter commands, links-only, and very short messages', () => {
  assert.equal(isUsableStyleExample('!noam-status please run this now'), false);
  assert.equal(isUsableStyleExample('https://example.com/some/long/link'), false);
  assert.equal(isUsableStyleExample('lol'), false);
  assert.equal(isUsableStyleExample('we are not losing that map again, trust me'), true);
});

test('style selection dedupes, prefers relevance, and spreads lengths', () => {
  const base = Date.UTC(2026, 11, 1);
  const candidates = [
    { message_id: '1', content: 'the hosting queue was a disaster yesterday honestly', created_at: base, source_pool: 'relevant' },
    { message_id: '2', content: 'the hosting queue was a disaster yesterday honestly', created_at: base + 1000, source_pool: 'recent' },
    { message_id: '3', content: '!host now please everyone join', created_at: base + 2000, source_pool: 'recent' },
    { message_id: '4', content: 'https://example.com/clip', created_at: base + 3000, source_pool: 'recent' },
    { message_id: '5', content: 'gg that was clean', created_at: base + 4000, source_pool: 'recent' },
    {
      message_id: '6',
      content: 'listen, if nobody is going to host properly then do not complain when the server is empty, it is that simple and it happens every single week without fail',
      created_at: base + 5000,
      source_pool: 'varied',
    },
    { message_id: '7', content: 'ranked when, i am bored', created_at: base + 6000, source_pool: 'recent' },
  ];
  const picked = selectStyleExamples(candidates, { question: 'hosting queue', limit: 4 });
  const contents = picked.map((item) => item.content);
  assert.equal(new Set(contents).size, contents.length, 'no duplicates');
  assert.ok(contents.some((content) => content.includes('hosting queue')), 'relevant example kept');
  assert.ok(!contents.some((content) => content.startsWith('!')), 'commands filtered');
  assert.ok(!contents.some((content) => content.startsWith('https://')), 'link-only filtered');
  assert.ok(picked.length <= 4);
});

test('recent context merges, dedupes, excludes the trigger, newest last', () => {
  const relevant = [
    { message_id: 'a', username: 'x', content: 'hosting tonight?', created_at: '2026-12-29T08:00:00Z' },
    { message_id: 'b', username: 'y', content: 'queue is full', created_at: '2026-12-29T09:00:00Z' },
  ];
  const latest = [
    { message_id: 'b', username: 'y', content: 'queue is full', created_at: '2026-12-29T09:00:00Z' },
    { message_id: 'c', username: 'z', content: 'noam thoughts?', created_at: '2026-12-29T09:05:00Z' },
  ];
  const merged = mergeRecentContext(relevant, latest, { excludeMessageId: 'c' });
  assert.deepEqual(merged.map((item) => item.message_id), ['a', 'b']);
});

function fakeGuildWithMessages(total, { repeatPage = false } = {}) {
  const channelId = '1487521278591111399';
  const messages = Array.from({ length: total }, (_, i) => ({
    id: String(2000000000000000000n - BigInt(i)),
    guildId: '1082454086231801916',
    channelId,
    author: { id: '444444444444444444', username: 'member', bot: false },
    content: `message number ${i} about hosting`,
    // Deliberately ancient: uncapped backfill must not apply a lookback.
    createdTimestamp: Date.UTC(2020, 0, 1) + i * 1000,
    channel: { id: channelId },
  }));
  const channel = {
    id: channelId,
    messages: {
      fetch: async ({ limit, before }) => {
        let start = 0;
        if (before && !repeatPage) {
          start = messages.findIndex((message) => message.id === before) + 1;
        }
        const page = messages.slice(start, start + limit);
        return { size: page.length, values: () => page.values() };
      },
    },
  };
  return {
    channelId,
    guild: {
      channels: {
        cache: new Map([[channelId, channel]]),
        fetch: async () => channel,
      },
    },
  };
}

test('uncapped backfill walks full history beyond old caps and lookback', async () => {
  const { channelId, guild } = fakeGuildWithMessages(250);
  const stored = [];
  const collector = createCollector({
    isReady: () => true,
    channelIds: [channelId],
    guildId: '1082454086231801916',
    store: {
      isOptedOut: async () => false,
      storeMessage: async (record) => { stored.push(record.messageId); },
      deleteMessage: async () => 1,
    },
    backfillMaxDays: null,
    backfillMaxPerChannel: null,
  });
  const result = await collector.backfill(guild);
  assert.equal(result.stored, 250);
  assert.equal(result.days, null);
  assert.equal(new Set(stored).size, 250);
});

test('uncapped backfill stops when the pagination cursor does not advance', async () => {
  const { channelId, guild } = fakeGuildWithMessages(250, { repeatPage: true });
  const collector = createCollector({
    isReady: () => true,
    channelIds: [channelId],
    guildId: '1082454086231801916',
    store: {
      isOptedOut: async () => false,
      storeMessage: async () => {},
      deleteMessage: async () => 1,
    },
    backfillMaxDays: null,
    backfillMaxPerChannel: null,
  });
  const result = await collector.backfill(guild);
  // First page (100) + one repeated page detected by the cursor guard.
  assert.ok(result.scanned <= 200, `scanned ${result.scanned}`);
});

test('channel mode: General is trigger-only, testing answers everything, others silent', () => {
  const cfg = { channelId: '1487521278591111399', testChannelId: '1572013456092045423' };
  assert.equal(noamChannelMode('1487521278591111399', cfg), 'general');
  assert.equal(noamChannelMode('1572013456092045423', cfg), 'testing');
  assert.equal(noamChannelMode('999999999999999999', cfg), null);
  assert.equal(noamChannelMode(null, cfg), null);
  assert.equal(noamChannelMode('1487521278591111399', {}), null);
});

const {
  isAnnouncementLike,
  styleExampleBudget,
  validateManualExample,
  formatExamplesView,
} = require('../src/noam-ai/logic');
const { buildNoamInstructions, formatStyleExamples } = require('../src/noam-ai/ai');

test('style examples exclude announcement-like messages', () => {
  assert.equal(isAnnouncementLike('@everyone big update tomorrow, be ready'), true);
  assert.equal(isAnnouncementLike('## Server Update\nthings are changing'), true);
  assert.equal(isAnnouncementLike('x'.repeat(601)), true);
  assert.equal(isAnnouncementLike('**one** **two** **three** formatted post here'), true);
  assert.equal(isAnnouncementLike('- first point\n- second point\n- third point'), true);
  assert.equal(isAnnouncementLike('check https://a.example and https://b.example please'), true);
  assert.equal(isAnnouncementLike('nah we are not losing that map again lol'), false);
  assert.equal(isUsableStyleExample('@everyone announcement text here'), false);
});

test('long style examples are capped well below a third', () => {
  const base = Date.UTC(2026, 11, 1);
  const candidates = [];
  for (let i = 0; i < 30; i += 1) {
    candidates.push({
      message_id: 's' + i, content: 'short casual line number ' + i + ' lol',
      created_at: base + i, source_pool: 'recent',
    });
    candidates.push({
      message_id: 'l' + i,
      content: ('long formal explanation number ' + i + ' ').repeat(8).trim(),
      created_at: base + 10000 + i, source_pool: 'recent',
    });
  }
  const picked = selectStyleExamples(candidates, { question: '', limit: 20 });
  const longCount = picked.filter((item) => item.content.length >= 180).length;
  assert.equal(picked.length, 20);
  assert.ok(longCount <= 4, 'long examples ' + longCount + ' <= 4 (20%)');
});

test('manual examples budget prioritises without replacing auto', () => {
  assert.deepEqual(styleExampleBudget(0), { manual: 0, auto: 20 });
  assert.deepEqual(styleExampleBudget(3), { manual: 3, auto: 14 });
  assert.deepEqual(styleExampleBudget(30), { manual: 10, auto: 14 });
});

test('manual example validation', () => {
  assert.equal(validateManualExample('  nah bro  ').content, 'nah bro');
  assert.equal(validateManualExample('x').ok, false);
  assert.equal(validateManualExample('x'.repeat(501)).ok, false);
  assert.equal(validateManualExample('').ok, false);
});

test('prompt puts manual examples first and labels prioritisation', () => {
  const section = formatStyleExamples(
    [{ content: 'manual line one' }],
    [{ content: 'auto line one' }],
  );
  assert.ok(section.indexOf('HAND-PICKED') < section.indexOf('AUTO-COLLECTED'));
  assert.ok(section.indexOf('manual line one') < section.indexOf('auto line one'));
  assert.match(section, /pay the MOST attention/);
  assert.match(section, /secondary to the hand-picked/);
  const autoOnly = formatStyleExamples([], [{ content: 'auto line one' }]);
  assert.ok(!autoOnly.includes('HAND-PICKED'));
});

test('tone instructions are anti-arrogance, no old personality wording', () => {
  const instructions = buildNoamInstructions('xyztame');
  assert.match(instructions, /NOT arrogant, condescending, bossy/);
  assert.match(instructions, /teases and insult|tease and insult/);
  assert.match(instructions, /short replies by default/);
  assert.ok(!/confident, witty|sarcastic|ROASTING|founder\/owner/.test(instructions));
});

test('examples panel view lists manual first with ids, then auto, truncated', () => {
  const view = formatExamplesView(
    [{ id: 7, content: 'manual example here' }],
    [{ content: 'auto example here' }],
    { sampleQuestion: 'hosting?' },
  );
  assert.ok(view.indexOf('#7') < view.indexOf('auto example here'));
  assert.match(view, /prioritised/);
  const many = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, content: 'manual line ' + i + ' ' + 'word '.repeat(30) }));
  const truncated = formatExamplesView(many, many.map((m) => ({ content: m.content })), { maxLength: 1950 });
  assert.ok(truncated.length <= 1950);
});

test('/noam-examples is a single SuperUser-only command with no subcommands', () => {
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://u:p@localhost:5432/db';
  const noamAi = require('../src/noam-ai');
  assert.equal(noamAi.commands.length, 1);
  const json = noamAi.commands[0].toJSON();
  assert.equal(json.name, 'noam-examples');
  assert.equal(json.default_member_permissions, '8'); // Administrator visibility; runtime ID check is the gate
  assert.ok(!(json.options || []).some((option) => option.type === 1), 'no subcommands');
});

test('/noam-examples gate passes only the SuperUser ID, never admins or roles', () => {
  const noamAi = require('../src/noam-ai');
  const { SUPERUSER_ID, ASSISTANT_HOSTER_MANAGER_ROLE_ID } = require('../src/access');
  const guildId = '1082454086231801916';
  const adminPerms = { has: () => true }; // Administrator + ManageGuild
  const asUser = (id, extra = {}) => ({
    guildId, user: { id }, memberPermissions: adminPerms, ...extra,
  });
  assert.equal(noamAi.isExamplesSuperUser(asUser(SUPERUSER_ID)), true);
  // Another administrator: denied despite full permissions.
  assert.equal(noamAi.isExamplesSuperUser(asUser('111111111111111111')), false);
  // Assistant Hoster Manager role holder (isSuperuser() would pass): denied.
  assert.equal(noamAi.isExamplesSuperUser(asUser('222222222222222222', {
    member: { roles: { cache: new Map([[ASSISTANT_HOSTER_MANAGER_ROLE_ID, {}]]) } },
  })), false);
  // SuperUser ID in the wrong guild / DM: denied.
  assert.equal(noamAi.isExamplesSuperUser({ guildId: '999', user: { id: SUPERUSER_ID } }), false);
  assert.equal(noamAi.isExamplesSuperUser({ guildId: null, user: { id: SUPERUSER_ID } }), false);
});
