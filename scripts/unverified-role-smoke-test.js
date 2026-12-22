'use strict';

// Smoke tests for src/unverified-role.js using fakes only: no Discord
// connection, no database. Run: node scripts/unverified-role-smoke-test.js

const assert = require('node:assert');
const { createUnverifiedRole, VERIFIED_ROLE_ID, DEFAULT_UNVERIFIED_ROLE_ID } = require('../src/unverified-role');

const UNVERIFIED = DEFAULT_UNVERIFIED_ROLE_ID;

function fakeDb() {
  const settings = new Map();
  return {
    settings,
    async query(sql, params = []) {
      if (/^CREATE TABLE/.test(sql)) return { rows: [] };
      if (/^SELECT unverified_role_id/.test(sql)) {
        const value = settings.get(params[0]);
        return { rows: value ? [{ unverified_role_id: value }] : [] };
      }
      if (/^INSERT INTO unverified_role_settings/.test(sql)) {
        settings.set(params[0], params[1]);
        return { rows: [] };
      }
      throw new Error('Unexpected SQL in fake db: ' + sql);
    },
  };
}

function fakeMember({ id, bot = false, roleIds = [], guild }) {
  const cache = new Map(roleIds.map(roleId => [roleId, { id: roleId }]));
  const member = {
    id,
    user: { id, bot },
    guild,
    roles: {
      cache: { has: roleId => cache.has(roleId) },
      added: [],
      removed: [],
      async add(role) { this.added.push(role.id); cache.set(role.id, role); },
      async remove(role) { this.removed.push(role.id); cache.delete(role.id); },
    },
  };
  return member;
}

function fakeGuild({ members = [], botHighestPosition = 10, manageRoles = true, unverifiedPosition = 1, fetchImpl = null, cacheMembers = null } = {}) {
  const unverifiedRole = { id: UNVERIFIED, position: unverifiedPosition, managed: false, members: { size: 0 } };
  const guild = {
    id: 'guild-1',
    memberCount: members.length,
    roles: {
      cache: { get: roleId => (roleId === UNVERIFIED ? unverifiedRole : undefined) },
      async fetch(roleId) { return roleId === UNVERIFIED ? unverifiedRole : null; },
    },
    members: {
      me: {
        permissions: { has: () => manageRoles },
        roles: { highest: { position: botHighestPosition } },
      },
      cache: new Map((cacheMembers || []).map(m => [m.id, m])),
      fetchCalls: 0,
      async fetch() {
        this.fetchCalls += 1;
        if (fetchImpl) return fetchImpl(this.fetchCalls);
        return new Map(members.map(m => [m.id, m]));
      },
    },
  };
  for (const member of members) member.guild = guild;
  return { guild, unverifiedRole };
}

function makeSystem(overrides = {}) {
  return createUnverifiedRole({
    db: fakeDb(),
    grantDelayMs: 0,
    sleep: async () => {},
    logger: { log() {}, warn() {}, error() {} },
    ...overrides,
  });
}

async function main() {
  // Join grant: unverified human gets the role.
  {
    const system = makeSystem();
    const { guild } = fakeGuild();
    const member = fakeMember({ id: 'u1', guild });
    assert.strictEqual(await system.onMemberAdd(member), true);
    assert.deepStrictEqual(member.roles.added, [UNVERIFIED]);
  }

  // Join: already-verified member gets nothing.
  {
    const system = makeSystem();
    const { guild } = fakeGuild();
    const member = fakeMember({ id: 'u2', roleIds: [VERIFIED_ROLE_ID], guild });
    assert.strictEqual(await system.onMemberAdd(member), false);
    assert.deepStrictEqual(member.roles.added, []);
  }

  // Join: bots are excluded.
  {
    const system = makeSystem();
    const { guild } = fakeGuild();
    const member = fakeMember({ id: 'b1', bot: true, guild });
    assert.strictEqual(await system.onMemberAdd(member), false);
    assert.deepStrictEqual(member.roles.added, []);
  }

  // Join: already holding Unverified is a no-op (idempotent).
  {
    const system = makeSystem();
    const { guild } = fakeGuild();
    const member = fakeMember({ id: 'u3', roleIds: [UNVERIFIED], guild });
    assert.strictEqual(await system.onMemberAdd(member), false);
    assert.deepStrictEqual(member.roles.added, []);
  }

  // Verify removal: gaining Verified removes Unverified.
  {
    const system = makeSystem();
    const { guild } = fakeGuild();
    const before = fakeMember({ id: 'u4', roleIds: [UNVERIFIED], guild });
    const after = fakeMember({ id: 'u4', roleIds: [UNVERIFIED, VERIFIED_ROLE_ID], guild });
    assert.strictEqual(await system.onMemberUpdate(before, after), true);
    assert.deepStrictEqual(after.roles.removed, [UNVERIFIED]);
  }

  // Losing Verified does NOT re-grant Unverified.
  {
    const system = makeSystem();
    const { guild } = fakeGuild();
    const before = fakeMember({ id: 'u5', roleIds: [VERIFIED_ROLE_ID], guild });
    const after = fakeMember({ id: 'u5', roleIds: [], guild });
    assert.strictEqual(await system.onMemberUpdate(before, after), false);
    assert.deepStrictEqual(after.roles.added, []);
  }

  // Hierarchy error: Unverified at/above bot highest role blocks grants.
  {
    const system = makeSystem();
    const { guild } = fakeGuild({ botHighestPosition: 1, unverifiedPosition: 5 });
    const member = fakeMember({ id: 'u6', guild });
    assert.strictEqual(await system.onMemberAdd(member), false);
    assert.deepStrictEqual(member.roles.added, []);
    const check = system.checkBotCanManage(guild, { id: UNVERIFIED, position: 5, managed: false });
    assert.strictEqual(check.ok, false);
    assert.match(check.error, /above the Unverified role/);
  }

  // Missing Manage Roles blocks grants with a clear error.
  {
    const system = makeSystem();
    const { guild } = fakeGuild({ manageRoles: false });
    const check = system.checkBotCanManage(guild, { id: UNVERIFIED, position: 1, managed: false });
    assert.strictEqual(check.ok, false);
    assert.match(check.error, /Manage Roles/);
  }

  // Backfill dry-run: counts only, grants nothing.
  {
    const system = makeSystem();
    const members = [
      fakeMember({ id: 'a', roleIds: [VERIFIED_ROLE_ID] }),
      fakeMember({ id: 'b', roleIds: [UNVERIFIED] }),
      fakeMember({ id: 'c' }),
      fakeMember({ id: 'd' }),
      fakeMember({ id: 'e', bot: true }),
      fakeMember({ id: 'f', roleIds: [VERIFIED_ROLE_ID, UNVERIFIED] }),
    ];
    const { guild } = fakeGuild({ members });
    const result = await system.backfill(guild, { dryRun: true });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.total, 6);
    assert.strictEqual(result.botsSkipped, 1);
    assert.strictEqual(result.verified, 2);
    assert.strictEqual(result.alreadyUnverified, 1);
    assert.strictEqual(result.needsGrant, 2);
    assert.strictEqual(result.verifiedWithUnverified, 1);
    assert.strictEqual(result.granted, 0);
    for (const member of members) assert.deepStrictEqual(member.roles.added, []);
  }

  // Backfill run: grants, cleans verified holders, skips bots; re-run is a no-op.
  {
    const system = makeSystem();
    const members = [
      fakeMember({ id: 'a', roleIds: [VERIFIED_ROLE_ID] }),
      fakeMember({ id: 'b', roleIds: [UNVERIFIED] }),
      fakeMember({ id: 'c' }),
      fakeMember({ id: 'd' }),
      fakeMember({ id: 'e', bot: true }),
      fakeMember({ id: 'f', roleIds: [VERIFIED_ROLE_ID, UNVERIFIED] }),
    ];
    const { guild } = fakeGuild({ members });
    const first = await system.backfill(guild, { dryRun: false });
    assert.strictEqual(first.granted, 2);
    assert.strictEqual(first.removed, 1);
    assert.strictEqual(first.failed, 0);
    const second = await system.backfill(guild, { dryRun: false });
    assert.strictEqual(second.granted, 0);
    assert.strictEqual(second.removed, 0);
    assert.strictEqual(second.needsGrant, 0);
    assert.strictEqual(second.alreadyUnverified, 3);
  }

  // Concurrent backfill guard.
  {
    const system = makeSystem({ grantDelayMs: 50, sleep: () => new Promise(r => setTimeout(r, 50)) });
    const members = [fakeMember({ id: 'x' }), fakeMember({ id: 'y' })];
    const { guild } = fakeGuild({ members });
    const running = system.backfill(guild, { dryRun: false });
    const concurrent = await system.backfill(guild, { dryRun: false });
    assert.strictEqual(concurrent.ok, false);
    assert.match(concurrent.error, /already running/);
    await running;
  }

  // Opcode-8 rate limit, then success: backfill retries, honouring the
  // retry-after parsed from Discord's message, and completes normally.
  {
    const waits = [];
    const system = makeSystem({ sleep: async ms => { waits.push(ms); } });
    const members = [fakeMember({ id: 'r1' }), fakeMember({ id: 'r2', roleIds: [VERIFIED_ROLE_ID] })];
    const { guild } = fakeGuild({
      members,
      fetchImpl: call => {
        if (call <= 2) throw new Error('Request with opcode 8 was rate limited. Retry after 6.782 seconds.');
        return new Map(members.map(m => [m.id, m]));
      },
    });
    const result = await system.backfill(guild, { dryRun: false });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.granted, 1);
    assert.strictEqual(guild.members.fetchCalls, 3);
    assert.deepStrictEqual(waits, [6782, 6782]);
  }

  // Persistent rate limit: bounded attempts, exponential fallback waits when
  // no retry-after is given, clear error, and nothing granted.
  {
    const waits = [];
    const system = makeSystem({ sleep: async ms => { waits.push(ms); } });
    const members = [fakeMember({ id: 'r3' })];
    const { guild } = fakeGuild({
      members,
      fetchImpl: () => { throw new Error('Request with opcode 8 was rate limited.'); },
    });
    const result = await system.backfill(guild, { dryRun: false });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /rate limited the member-list request after 5 attempts/);
    assert.match(result.error, /no roles were changed/);
    assert.strictEqual(guild.members.fetchCalls, 5);
    assert.deepStrictEqual(waits, [5000, 15000, 30000, 60000]);
    assert.deepStrictEqual(members[0].roles.added, []);
  }

  // A gateway cache that already covers the guild avoids opcode 8 entirely.
  {
    const system = makeSystem();
    const members = [fakeMember({ id: 'c1' }), fakeMember({ id: 'c2', roleIds: [VERIFIED_ROLE_ID] })];
    const { guild } = fakeGuild({
      members,
      cacheMembers: members,
      fetchImpl: () => { throw new Error('fetch must not be called when cache covers the guild'); },
    });
    const result = await system.backfill(guild, { dryRun: true });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.total, 2);
    assert.strictEqual(guild.members.fetchCalls, 0);
  }

  // Setup override persists through the settings table.
  {
    const database = fakeDb();
    const system = makeSystem({ db: database });
    assert.strictEqual(await system.getUnverifiedRoleId('guild-1'), UNVERIFIED);
    await system.setUnverifiedRoleId('guild-1', '999000111222333444');
    assert.strictEqual(await system.getUnverifiedRoleId('guild-1'), '999000111222333444');
    const fresh = makeSystem({ db: database });
    assert.strictEqual(await fresh.getUnverifiedRoleId('guild-1'), '999000111222333444');
  }

  console.log('unverified-role smoke tests passed');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
