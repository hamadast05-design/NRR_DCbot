'use strict';

// Smoke tests for src/verification-tickets. No Discord/database/network:
// the db module is stubbed in the require cache before the module loads,
// and interactions are fakes. Run: node scripts/verification-tickets-smoke-test.js

const assert = require('assert');
const path = require('path');

// --- Fake DB -------------------------------------------------------------
const state = { settings: null, tickets: [], nextId: 1 };
const fakeDb = {
  state,
  async query(sql, params = []) {
    const s = sql.replace(/\s+/g, ' ');
    if (s.startsWith('CREATE TABLE')) return { rows: [] };
    if (s.includes('INSERT INTO verification_ticket_settings')) {
      state.settings = { guild_id: params[0], ticket_category_id: params[1], staff_role_id: params[2] };
      return { rows: [] };
    }
    if (s.includes('FROM verification_ticket_settings')) {
      return { rows: state.settings ? [state.settings] : [] };
    }
    if (s.includes('INSERT INTO verification_tickets')) {
      const open = state.tickets.some(t => t.guild_id === params[0] && t.user_id === params[1]
        && ['creating', 'pending'].includes(t.status));
      if (open) return { rows: [] };
      const row = {
        id: state.nextId++, guild_id: params[0], user_id: params[1],
        roblox_username: params[2], issue: params[3], tried: params[4],
        ticket_channel_id: null, status: 'creating', claimed_by: null,
        decided_by: null, decision_reason: null,
        submitted_at: new Date(), decided_at: null,
      };
      state.tickets.push(row);
      return { rows: [row] };
    }
    if (s.includes("status='denied' ORDER BY decided_at")) {
      const denied = state.tickets
        .filter(t => t.guild_id === params[0] && t.user_id === params[1] && t.status === 'denied')
        .sort((a, b) => b.decided_at - a.decided_at);
      return { rows: denied.length ? [{ decided_at: denied[0].decided_at }] : [] };
    }
    if (s.includes("status IN ('creating','pending') LIMIT 1")) {
      const open = state.tickets.find(t => t.guild_id === params[0] && t.user_id === params[1]
        && ['creating', 'pending'].includes(t.status));
      return { rows: open ? [open] : [] };
    }
    if (s.includes('SELECT * FROM verification_tickets WHERE guild_id=$1 AND id=$2')) {
      const row = state.tickets.find(t => t.guild_id === params[0] && t.id === params[1]);
      return { rows: row ? [row] : [] };
    }
    if (s.includes('SET ticket_channel_id=$1')) {
      const row = state.tickets.find(t => t.id === params[1]);
      row.ticket_channel_id = params[0]; row.status = 'pending';
      return { rows: [] };
    }
    if (s.includes('SET claimed_by=$1')) {
      const row = state.tickets.find(t => t.id === params[1] && !t.claimed_by);
      if (row) row.claimed_by = params[0];
      return { rows: [] };
    }
    if (s.includes('SET status=$1,decided_by=$2')) {
      const row = state.tickets.find(t => t.id === params[3]);
      row.status = params[0]; row.decided_by = params[1];
      row.decision_reason = params[2]; row.decided_at = new Date();
      return { rows: [] };
    }
    if (s.includes('SET status=$1,updated_at=NOW()')) {
      const row = state.tickets.find(t => t.id === params[1]);
      row.status = params[0];
      return { rows: [] };
    }
    if (s.startsWith('DELETE FROM verification_tickets')) {
      state.tickets = state.tickets.filter(t => t.id !== params[0]);
      return { rows: [] };
    }
    throw new Error('Unstubbed query: ' + s);
  },
};
const dbPath = require.resolve(path.join(__dirname, '..', 'src', 'db.js'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakeDb };

const vt = require('../src/verification-tickets');
const { PermissionFlagsBits } = require('discord.js');

const GUILD = '1082454086231801916';
const STAFF_ROLE = '333333333333333333';
const CATEGORY = '444444444444444444';
const TICKET_CHANNEL = '555555555555555555';

function roleCache(ids) {
  return { has: id => ids.includes(id) };
}
function fakeMember({ id, username, roleIds = [], joined = Date.now() - 86400000 }) {
  const held = [...roleIds];
  const member = {
    id,
    roleIds: held,
    grants: [],
    removals: [],
    user: {
      id, username, tag: username + '#0001',
      createdTimestamp: Date.now() - 90 * 86400000,
      displayAvatarURL: () => 'https://cdn.example/avatar.png',
      send: async () => {},
    },
    roles: {
      cache: roleCache(held),
      highest: { position: 10 },
      add: async (role, reason) => {
        const roleId = role.id || role;
        member.grants.push({ roleId, reason });
        if (!held.includes(roleId)) held.push(roleId);
      },
      remove: async (role, reason) => {
        const roleId = role.id || role;
        member.removals.push({ roleId, reason });
        const index = held.indexOf(roleId);
        if (index !== -1) held.splice(index, 1);
      },
    },
    joinedTimestamp: joined,
    permissions: { has: () => true },
  };
  return member;
}
function fakeGuild({ members = {}, botHighest = 10, manageRoles = true } = {}) {
  const sent = [];
  const channel = {
    id: TICKET_CHANNEL, type: 0,
    isTextBased: () => true,
    send: async payload => { sent.push(payload); return { id: 'msg1' }; },
    permissionOverwrites: { edit: async () => {} },
    messages: { fetch: async () => new Map() },
  };
  return {
    sent, channel,
    roles: {
      everyone: { id: GUILD },
      cache: { get: () => null },
      fetch: async id => (id === vt.VERIFIED_ROLE_ID
        ? { id, position: 5 }
        : id === vt.UNVERIFIED_ROLE_ID ? { id, position: 3 }
          : id === STAFF_ROLE ? { id, position: 8 } : null),
    },
    members: {
      me: {
        id: '999999999999999999',
        permissions: { has: flag => manageRoles || flag !== PermissionFlagsBits.ManageRoles },
        roles: { highest: { position: botHighest } },
      },
      fetch: async id => members[id] || null,
    },
    channels: {
      fetch: async id => (id === CATEGORY ? { id, type: 4, name: 'tickets' } : channel),
      create: async () => channel,
    },
  };
}
function fakeInteraction(overrides = {}) {
  const calls = { replies: [], modals: [], updates: [], edits: [] };
  const interaction = {
    guildId: GUILD, channelId: TICKET_CHANNEL,
    user: { id: '111111111111111111', username: 'stuckmember', tag: 'stuckmember#0001' },
    member: fakeMember({ id: '111111111111111111', username: 'stuckmember' }),
    memberPermissions: { has: () => false },
    guild: fakeGuild(),
    channel: { id: TICKET_CHANNEL, send: async () => ({ id: 'm' }), permissionOverwrites: { edit: async () => {} } },
    client: { users: { fetch: async id => ({ id, send: async () => {}, displayAvatarURL: () => 'https://cdn.example/a.png' }) } },
    inGuild: () => true,
    isChatInputCommand: () => false,
    isButton: () => false,
    isModalSubmit: () => false,
    reply: async payload => { calls.replies.push(payload); return payload; },
    editReply: async payload => { calls.edits.push(payload); return payload; },
    deferReply: async () => {},
    showModal: async modal => { calls.modals.push(modal); return modal; },
    update: async payload => { calls.updates.push(payload); return payload; },
    calls,
    ...overrides,
  };
  return interaction;
}
function button(customId, overrides = {}) {
  return fakeInteraction({ isButton: () => true, customId, ...overrides });
}
function staffInteraction(customId, overrides = {}) {
  return button(customId, {
    user: { id: '222222222222222222', username: 'staff', tag: 'staff#0001' },
    member: fakeMember({ id: '222222222222222222', username: 'staff', roleIds: [STAFF_ROLE] }),
    ...overrides,
  });
}

async function main() {
  // Command shape
  const cmd = vt.commands[0].toJSON();
  assert.strictEqual(cmd.name, 'verification_tickets');
  const opts = cmd.options[0].options.map(o => o.name);
  assert.deepStrictEqual(opts, ['ticket_category', 'staff_role']);

  // Panel + modal shape
  const panelData = vt.panel().toJSON();
  const panelJson = JSON.stringify(panelData);
  assert.strictEqual(panelData.accent_color, 0xea281b, 'panel accent #EA281B');
  assert.ok(panelJson.includes('🔐 Stuck verifying?'));
  assert.ok(panelJson.includes('🎫 Open a verification ticket'));
  assert.ok(!panelJson.includes('correct Roblox account'), 'double-check section removed');
  assert.ok(panelJson.includes("isn't working for you, code never arrives"));
  assert.ok(!panelJson.includes('—'), 'no em dashes in panel');
  assert.ok(panelData.components.some(c => c.type === 14), 'divider separator before button');
  assert.ok(panelJson.includes('-# *⚠ ' + vt.SAFETY_LINE + '*'), 'warning as italic subtext with ⚠');
  const panelButton = panelData.components
    .flatMap(c => c.components || []).find(c => c.type === 2);
  assert.strictEqual(panelButton.style, 2, 'panel button is Secondary (light grey)');
  assert.strictEqual(panelButton.label, '🎫 Open a verification ticket');
  const modalJson = vt.ticketModal().toJSON();
  const fields = modalJson.components.map(row => row.components[0]);
  assert.deepStrictEqual(fields.map(f => [f.custom_id, f.required, f.max_length]), [
    ['roblox_username', true, 30], ['issue', true, 500], ['tried', false, 300],
  ]);
  const verifyModal = vt.verdictModal('verify', 7).toJSON();
  assert.strictEqual(verifyModal.custom_id, 'verifyticket:verify-submit:7');
  assert.strictEqual(verifyModal.components[0].components[0].required, true);

  // Pure helpers
  assert.strictEqual(vt.channelNameFor('Cool_User99', 'x'), 'verify-cool-user99');
  assert.strictEqual(vt.channelNameFor('!!!', 'fallback'), 'verify-fallback');
  assert.ok(vt.validateSubmission({ robloxUsername: '', issue: 'x' }));
  assert.ok(vt.validateSubmission({ robloxUsername: 'a'.repeat(31), issue: 'x' }));
  assert.strictEqual(vt.validateSubmission({ robloxUsername: 'abc', issue: 'code never arrives', tried: null }), null);
  const now = Date.now();
  assert.strictEqual(vt.cooldownRemainingMs(null, now), 0);
  assert.ok(vt.cooldownRemainingMs(new Date(now - 86400000), now) > 0);
  assert.strictEqual(vt.cooldownRemainingMs(new Date(now - 8 * 86400000), now), 0);

  // Controls by status
  const pending = { id: 1, status: 'pending', claimed_by: null };
  assert.strictEqual(vt.ticketControls(pending).length, 2);
  assert.strictEqual(vt.ticketControls({ ...pending, status: 'denied' }).length, 1);
  assert.strictEqual(vt.ticketControls({ ...pending, status: 'closed' }).length, 1);

  // handles()
  assert.ok(vt.handles(button('verifyticket:open')));
  assert.ok(!vt.handles(button('creatorapp:apply')));

  // Settings via post-panel (admin)
  let panelPayload; const panelChannel = { send: async payload => { panelPayload = payload; } };
  const post = fakeInteraction({
    isChatInputCommand: () => true, commandName: 'verification_tickets',
    memberPermissions: { has: flag => flag === PermissionFlagsBits.Administrator },
    channel: panelChannel,
    options: {
      getChannel: () => ({ id: CATEGORY, name: 'tickets' }),
      getRole: () => ({ id: STAFF_ROLE }),
    },
  });
  await vt.handle(post);
  assert.strictEqual(state.settings.staff_role_id, STAFF_ROLE);
  assert.deepStrictEqual(panelPayload.allowedMentions, { parse: [] }); // no ping on panel

  // Already-verified member: ephemeral, no modal, no ticket
  const verified = button('verifyticket:open', {
    member: fakeMember({ id: '111111111111111111', username: 'stuckmember', roleIds: [vt.VERIFIED_ROLE_ID] }),
  });
  await vt.handle(verified);
  assert.strictEqual(verified.calls.modals.length, 0);
  assert.strictEqual(verified.calls.replies[0].content, "You're already verified.");
  assert.strictEqual(state.tickets.length, 0);

  // Verified but member not cached on interaction: fetch decides
  const uncached = button('verifyticket:open', {
    member: { id: '111111111111111111' },
    guild: fakeGuild({ members: { '111111111111111111': fakeMember({ id: '111111111111111111', username: 'stuckmember', roleIds: [vt.VERIFIED_ROLE_ID] }) } }),
  });
  await vt.handle(uncached);
  assert.strictEqual(uncached.calls.modals.length, 0);
  assert.strictEqual(uncached.calls.replies[0].content, "You're already verified.");

  // Unverified member: modal opens
  const open = button('verifyticket:open');
  await vt.handle(open);
  assert.strictEqual(open.calls.modals.length, 1);

  // Submit: ticket created pending with channel
  const submit = fakeInteraction({
    isModalSubmit: () => true, customId: 'verifyticket:submit',
    fields: {
      getTextInputValue: name => ({
        roblox_username: 'CoolUser99', issue: 'code never arrives', tried: 'rejoined',
      })[name],
    },
  });
  await vt.handle(submit);
  assert.strictEqual(state.tickets.length, 1);
  assert.strictEqual(state.tickets[0].status, 'pending');
  assert.strictEqual(state.tickets[0].ticket_channel_id, TICKET_CHANNEL);
  assert.ok(submit.calls.edits[0].includes(TICKET_CHANNEL));

  // Duplicate open blocked
  const dup = button('verifyticket:open');
  await vt.handle(dup);
  assert.strictEqual(dup.calls.modals.length, 0);
  assert.ok(dup.calls.replies[0].content.includes('already have an open'));

  // Non-staff cannot verdict; staff claim works
  const memberVerify = button('verifyticket:verify:1');
  await vt.handle(memberVerify);
  assert.strictEqual(memberVerify.calls.modals.length, 0);
  const claim = staffInteraction('verifyticket:claim:1');
  await vt.handle(claim);
  assert.strictEqual(state.tickets[0].claimed_by, '222222222222222222');

  // Manual verify: Verified role granted, Unverified removed, audit recorded
  const member = fakeMember({
    id: '111111111111111111', username: 'stuckmember', roleIds: [vt.UNVERIFIED_ROLE_ID],
  });
  const verifySubmit = fakeInteraction({
    isModalSubmit: () => true, customId: 'verifyticket:verify-submit:1',
    user: { id: '222222222222222222', username: 'staff', tag: 'staff#0001' },
    member: fakeMember({ id: '222222222222222222', username: 'staff', roleIds: [STAFF_ROLE] }),
    guild: fakeGuild({ members: { '111111111111111111': member } }),
    fields: { getTextInputValue: () => 'Checked Roblox account ownership in ticket; alt check clear.' },
  });
  await vt.handle(verifySubmit);
  assert.strictEqual(state.tickets[0].status, 'verified_manually');
  assert.strictEqual(state.tickets[0].decided_by, '222222222222222222');
  assert.ok(state.tickets[0].decision_reason.includes('alt check clear'));
  assert.deepStrictEqual(member.grants.map(g => g.roleId), [vt.VERIFIED_ROLE_ID], 'bot grants Verified role');
  assert.ok(member.grants[0].reason.includes('ticket #1'), 'grant audit reason names ticket');
  assert.deepStrictEqual(member.removals.map(r => r.roleId), [vt.UNVERIFIED_ROLE_ID], 'Unverified removed');
  assert.ok(member.roleIds.includes(vt.VERIFIED_ROLE_ID));
  assert.ok(!member.roleIds.includes(vt.UNVERIFIED_ROLE_ID));
  assert.ok(verifySubmit.calls.edits[0].includes('Verified role granted'));

  // Deny path + cooldown + staff reopen override
  state.tickets.push({
    id: 2, guild_id: GUILD, user_id: '666666666666666666', roblox_username: 'AltAcc',
    issue: 'already linked', tried: null, ticket_channel_id: TICKET_CHANNEL,
    status: 'pending', claimed_by: null, decided_by: null, decision_reason: null,
    submitted_at: new Date(), decided_at: null,
  });
  state.nextId = 3;
  const denySubmit = fakeInteraction({
    isModalSubmit: () => true, customId: 'verifyticket:deny-submit:2',
    user: { id: '222222222222222222', username: 'staff', tag: 'staff#0001' },
    member: fakeMember({ id: '222222222222222222', username: 'staff', roleIds: [STAFF_ROLE] }),
    fields: { getTextInputValue: () => 'Blacklisted alt of a banned account.' },
  });
  await vt.handle(denySubmit);
  const denied = state.tickets.find(t => t.id === 2);
  assert.strictEqual(denied.status, 'denied');
  assert.ok(denied.decision_reason.includes('Blacklisted'));

  const cooled = button('verifyticket:open', {
    user: { id: '666666666666666666', username: 'altacc', tag: 'altacc#0001' },
    member: fakeMember({ id: '666666666666666666', username: 'altacc' }),
  });
  await vt.handle(cooled);
  assert.strictEqual(cooled.calls.modals.length, 0);
  assert.ok(cooled.calls.replies[0].content.includes('cannot verify'));

  const reopen = staffInteraction('verifyticket:reopen:2', {
    guild: fakeGuild({ members: { '666666666666666666': fakeMember({ id: '666666666666666666', username: 'altacc' }) } }),
  });
  await vt.handle(reopen);
  assert.strictEqual(denied.status, 'pending');

  // Hierarchy failure: clear error, ticket state unchanged, retry succeeds
  state.tickets.push({
    id: 3, guild_id: GUILD, user_id: '777777777777777777', roblox_username: 'NewUser',
    issue: 'error', tried: null, ticket_channel_id: TICKET_CHANNEL,
    status: 'pending', claimed_by: null, decided_by: null, decision_reason: null,
    submitted_at: new Date(), decided_at: null,
  });
  const blockedMember = fakeMember({
    id: '777777777777777777', username: 'newuser', roleIds: [vt.UNVERIFIED_ROLE_ID],
  });
  const blocked = fakeInteraction({
    isModalSubmit: () => true, customId: 'verifyticket:verify-submit:3',
    user: { id: '222222222222222222', username: 'staff', tag: 'staff#0001' },
    member: fakeMember({ id: '222222222222222222', username: 'staff', roleIds: [STAFF_ROLE] }),
    guild: fakeGuild({ members: { '777777777777777777': blockedMember }, botHighest: 5 }),
    fields: { getTextInputValue: () => 'Checked; looks legit.' },
  });
  await vt.handle(blocked);
  const ticket3 = state.tickets.find(t => t.id === 3);
  assert.strictEqual(ticket3.status, 'pending', 'hierarchy failure leaves ticket pending');
  assert.strictEqual(ticket3.decided_by, null);
  assert.strictEqual(blockedMember.grants.length, 0, 'no grant attempted past pre-check');
  assert.ok(blocked.calls.edits[0].includes('Could not grant the Verified role'));
  assert.ok(blocked.calls.edits[0].includes('unchanged'));

  const retry = fakeInteraction({
    isModalSubmit: () => true, customId: 'verifyticket:verify-submit:3',
    user: { id: '222222222222222222', username: 'staff', tag: 'staff#0001' },
    member: fakeMember({ id: '222222222222222222', username: 'staff', roleIds: [STAFF_ROLE] }),
    guild: fakeGuild({ members: { '777777777777777777': blockedMember }, botHighest: 10 }),
    fields: { getTextInputValue: () => 'Checked; looks legit.' },
  });
  await vt.handle(retry);
  assert.strictEqual(ticket3.status, 'verified_manually', 'retry after hierarchy fix succeeds');
  assert.ok(blockedMember.roleIds.includes(vt.VERIFIED_ROLE_ID));
  assert.ok(!blockedMember.roleIds.includes(vt.UNVERIFIED_ROLE_ID));

  // Idempotent: member already has Verified (e.g. verified normally
  // mid-ticket) — no duplicate grant, Unverified still cleaned, verdict
  // recorded.
  state.tickets.push({
    id: 4, guild_id: GUILD, user_id: '888888888888888888', roblox_username: 'AlreadyIn',
    issue: 'error', tried: null, ticket_channel_id: TICKET_CHANNEL,
    status: 'pending', claimed_by: null, decided_by: null, decision_reason: null,
    submitted_at: new Date(), decided_at: null,
  });
  const alreadyMember = fakeMember({
    id: '888888888888888888', username: 'alreadyin',
    roleIds: [vt.VERIFIED_ROLE_ID, vt.UNVERIFIED_ROLE_ID],
  });
  const already = fakeInteraction({
    isModalSubmit: () => true, customId: 'verifyticket:verify-submit:4',
    user: { id: '222222222222222222', username: 'staff', tag: 'staff#0001' },
    member: fakeMember({ id: '222222222222222222', username: 'staff', roleIds: [STAFF_ROLE] }),
    guild: fakeGuild({ members: { '888888888888888888': alreadyMember } }),
    fields: { getTextInputValue: () => 'Verified normally while ticket was open.' },
  });
  await vt.handle(already);
  assert.strictEqual(state.tickets.find(t => t.id === 4).status, 'verified_manually');
  assert.strictEqual(alreadyMember.grants.length, 0, 'no duplicate Verified grant');
  assert.deepStrictEqual(alreadyMember.removals.map(r => r.roleId), [vt.UNVERIFIED_ROLE_ID]);
  assert.ok(already.calls.edits[0].includes('already had the Verified role'));

  // Defaults: category + Staff Team role from repo config
  assert.strictEqual(vt.DEFAULT_TICKET_CATEGORY_ID, '1574459491330695351');
  assert.strictEqual(vt.DEFAULT_STAFF_ROLE_ID, '1180415723164668044');
  assert.strictEqual(vt.PANEL_CHANNEL_ID, '1422996048397336616');
  assert.strictEqual(vt.VERIFIED_ROLE_ID, '1422995711359848602');
  assert.strictEqual(vt.UNVERIFIED_ROLE_ID, '1584827835539787867');
  assert.strictEqual(vt.PANEL_ACCENT, 0xea281b);

  console.log('verification-tickets smoke tests passed');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
