'use strict';

// Unverified-role system.
//
// Purpose: give staff a role that contains exactly the members who have not
// verified yet, so announcements can ping stuck members without pinging the
// whole server, and so the size of the stuck population is visible.
//
// Lifecycle:
//   - join            -> grant Unverified (unless already Verified, or a bot)
//   - Verified gained -> remove Unverified
//   - Verified lost   -> nothing (no automatic re-grant; staff can re-run
//                        the backfill if they want the role restored)
//   - backfill        -> one-time/admin-run sweep for existing members,
//                        dry-run by default, idempotent and resumable
//
// The Unverified role already exists (created by Alfadil); its ID is the
// repo-config default below and can be overridden per guild through
// /unverified-role setup, stored in Postgres. No environment variables.

const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const db = require('./db');

const VERIFIED_ROLE_ID = '1422995711359848602';
const DEFAULT_UNVERIFIED_ROLE_ID = '1584827835539787867';
const ADMINISTRATOR = PermissionFlagsBits.Administrator;
const MANAGE_ROLES = PermissionFlagsBits.ManageRoles;
// Sequential grants with a small gap; discord.js also queues on rate limits.
// At this pace ~1,000 grants take roughly 5+ minutes of background work.
const DEFAULT_GRANT_DELAY_MS = 300;
const PROGRESS_EVERY_OPS = 100;
// guild.members.fetch() sends gateway opcode 8 (Request Guild Members),
// which Discord rate-limits hard (observed live: "Request with opcode 8 was
// rate limited. Retry after 6.782 seconds."). Retry with backoff instead of
// surfacing that as a failed backfill.
const DEFAULT_FETCH_MAX_ATTEMPTS = 5;
const DEFAULT_FETCH_RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
// A just-fetched member list is reused briefly so back-to-back commands
// (dry-run then real run) do not fire opcode 8 again. Join/verify handlers
// keep roles correct for anyone who arrives in the meantime.
const DEFAULT_FETCH_CACHE_TTL_MS = 60000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createUnverifiedRole(deps = {}) {
  const database = deps.db || db;
  const verifiedRoleId = deps.verifiedRoleId || VERIFIED_ROLE_ID;
  const defaultUnverifiedRoleId = deps.defaultUnverifiedRoleId || DEFAULT_UNVERIFIED_ROLE_ID;
  const grantDelayMs = deps.grantDelayMs ?? DEFAULT_GRANT_DELAY_MS;
  const fetchMaxAttempts = deps.fetchMaxAttempts ?? DEFAULT_FETCH_MAX_ATTEMPTS;
  const fetchRetryDelaysMs = deps.fetchRetryDelaysMs || DEFAULT_FETCH_RETRY_DELAYS_MS;
  const fetchCacheTtlMs = deps.fetchCacheTtlMs ?? DEFAULT_FETCH_CACHE_TTL_MS;
  const delay = deps.sleep || sleep;
  const logger = deps.logger || console;

  const roleIdCache = new Map(); // guildId -> unverified role id
  const runningBackfills = new Set(); // guildIds with a backfill in flight
  const memberListCache = new Map(); // guildId -> { at, members }

  const commands = [
    new SlashCommandBuilder()
      .setName('unverified-role')
      .setDescription('Manage the Unverified role for members who have not verified yet.')
      .setDefaultMemberPermissions(ADMINISTRATOR)
      .addSubcommand(sub => sub
        .setName('setup')
        .setDescription('Set which role is used as the Unverified role.')
        .addRoleOption(option => option
          .setName('role')
          .setDescription('The Unverified role (defaults to the configured role).')
          .setRequired(false)))
      .addSubcommand(sub => sub
        .setName('status')
        .setDescription('Show the configured Unverified role and whether the bot can manage it.'))
      .addSubcommand(sub => sub
        .setName('backfill')
        .setDescription('Grant the Unverified role to existing members who lack the Verified role.')
        .addBooleanOption(option => option
          .setName('dry_run')
          .setDescription('Only report counts, grant nothing (default: true).')
          .setRequired(false))),
  ];

  async function migrate() {
    await database.query(
      'CREATE TABLE IF NOT EXISTS unverified_role_settings (guild_id TEXT PRIMARY KEY, unverified_role_id TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());',
    );
  }

  async function getUnverifiedRoleId(guildId) {
    if (roleIdCache.has(guildId)) return roleIdCache.get(guildId);
    let roleId = defaultUnverifiedRoleId;
    try {
      const result = await database.query(
        'SELECT unverified_role_id FROM unverified_role_settings WHERE guild_id=$1',
        [guildId],
      );
      if (result.rows[0]?.unverified_role_id) roleId = result.rows[0].unverified_role_id;
    } catch (error) {
      logger.error('[UnverifiedRole] Settings lookup failed, using default role:', error);
    }
    roleIdCache.set(guildId, roleId);
    return roleId;
  }

  async function setUnverifiedRoleId(guildId, roleId) {
    await database.query(
      'INSERT INTO unverified_role_settings(guild_id,unverified_role_id) VALUES($1,$2) ON CONFLICT(guild_id) DO UPDATE SET unverified_role_id=EXCLUDED.unverified_role_id,updated_at=NOW()',
      [guildId, roleId],
    );
    roleIdCache.set(guildId, roleId);
  }

  function hasRole(member, roleId) {
    return Boolean(member?.roles?.cache?.has?.(roleId));
  }

  // Returns { ok: true } or { ok: false, error: 'human readable reason' }.
  function checkBotCanManage(guild, role) {
    if (!role) return { ok: false, error: 'The configured Unverified role could not be found in this server.' };
    if (role.managed) return { ok: false, error: 'The configured Unverified role is managed by an integration and cannot be granted by the bot.' };
    const me = guild?.members?.me;
    if (!me) return { ok: false, error: 'The bot member could not be resolved in this server.' };
    if (!me.permissions?.has?.(MANAGE_ROLES)) {
      return { ok: false, error: 'The bot needs the Manage Roles permission to grant or remove the Unverified role.' };
    }
    const highest = me.roles?.highest;
    if (!highest || role.position >= highest.position) {
      return {
        ok: false,
        error: 'The Unverified role sits at or above the bot\'s highest role. Move the bot\'s role above the Unverified role in Server Settings > Roles.',
      };
    }
    return { ok: true };
  }

  async function resolveRole(guild) {
    const roleId = await getUnverifiedRoleId(guild.id);
    const role = guild.roles?.cache?.get?.(roleId)
      || await guild.roles.fetch(roleId).catch(() => null);
    return { roleId, role };
  }

  async function onMemberAdd(member) {
    try {
      if (!member || member.user?.bot) return false;
      if (hasRole(member, verifiedRoleId)) return false;
      const { roleId, role } = await resolveRole(member.guild);
      if (hasRole(member, roleId)) return false;
      const check = checkBotCanManage(member.guild, role);
      if (!check.ok) {
        logger.warn('[UnverifiedRole] Join grant skipped:', check.error);
        return false;
      }
      await member.roles.add(role, 'Member joined without the Verified role');
      return true;
    } catch (error) {
      logger.error('[UnverifiedRole] Join grant failed:', error);
      return false;
    }
  }

  async function onMemberUpdate(oldMember, newMember) {
    try {
      if (!newMember || newMember.user?.bot) return false;
      // Only act on gaining Verified. Losing Verified does not re-grant
      // Unverified automatically; an admin backfill can restore it.
      if (!hasRole(newMember, verifiedRoleId)) return false;
      const { roleId, role } = await resolveRole(newMember.guild);
      if (!hasRole(newMember, roleId)) return false;
      const check = checkBotCanManage(newMember.guild, role);
      if (!check.ok) {
        logger.warn('[UnverifiedRole] Verify cleanup skipped:', check.error);
        return false;
      }
      await newMember.roles.remove(role, 'Member gained the Verified role');
      return true;
    } catch (error) {
      logger.error('[UnverifiedRole] Verify cleanup failed:', error);
      return false;
    }
  }

  // Pure classification over an iterable of members. Exported for tests.
  function classify(members, unverifiedRoleId) {
    const summary = {
      total: 0,
      botsSkipped: 0,
      verified: 0,
      alreadyUnverified: 0,
      needsGrant: [],
      verifiedWithUnverified: [],
    };
    for (const member of members) {
      summary.total += 1;
      if (member.user?.bot) {
        summary.botsSkipped += 1;
        continue;
      }
      const verified = hasRole(member, verifiedRoleId);
      const unverified = hasRole(member, unverifiedRoleId);
      if (verified) {
        summary.verified += 1;
        if (unverified) summary.verifiedWithUnverified.push(member);
      } else if (unverified) {
        summary.alreadyUnverified += 1;
      } else {
        summary.needsGrant.push(member);
      }
    }
    return summary;
  }

  function isRateLimitError(error) {
    if (!error) return false;
    if (error.code === 429 || error.status === 429 || error.httpStatus === 429) return true;
    return /rate limit|opcode 8/i.test(String(error.message || error));
  }

  // Discord reports the wait in several shapes: a numeric retryAfter
  // (milliseconds from discord.js REST errors, seconds in raw API bodies),
  // data.retry_after (seconds), or only inside the message text
  // ("Retry after 6.782 seconds"). Normalise all of them to milliseconds.
  function retryAfterMs(error) {
    const numeric = [error?.retryAfter, error?.retry_after, error?.data?.retry_after]
      .find(value => typeof value === 'number' && Number.isFinite(value) && value > 0);
    if (numeric !== undefined) return numeric < 1000 ? Math.ceil(numeric * 1000) : Math.ceil(numeric);
    const match = /retry after\s+([\d.]+)\s*(ms|milliseconds?|seconds?|s)\b/i
      .exec(String(error?.message || ''));
    if (match) {
      const value = parseFloat(match[1]);
      if (Number.isFinite(value) && value > 0) {
        return /^m/i.test(match[2]) ? Math.ceil(value) : Math.ceil(value * 1000);
      }
    }
    return null;
  }

  // Fetch every guild member, surviving opcode-8 rate limits. Reuses a
  // fresh-enough member list (our own recent fetch, or a gateway cache that
  // already covers ~the whole guild) instead of firing opcode 8 again.
  // Throws a clear error only after bounded attempts; callers change no
  // roles before this resolves, so failing here is always safe to re-run.
  async function fetchAllMembers(guild, options = {}) {
    const cached = memberListCache.get(guild.id);
    if (cached && Date.now() - cached.at < fetchCacheTtlMs) return cached.members;

    const cache = guild.members?.cache;
    const cacheSize = typeof cache?.size === 'number' ? cache.size : 0;
    const memberCount = guild.memberCount || 0;
    if (cacheSize > 0 && memberCount > 0 && cacheSize >= Math.floor(memberCount * 0.95)) {
      const members = [...cache.values()];
      memberListCache.set(guild.id, { at: Date.now(), members });
      return members;
    }

    let lastError = null;
    for (let attempt = 1; attempt <= fetchMaxAttempts; attempt += 1) {
      try {
        const fetched = await guild.members.fetch();
        const members = typeof fetched.values === 'function' ? [...fetched.values()] : [...fetched];
        memberListCache.set(guild.id, { at: Date.now(), members });
        return members;
      } catch (error) {
        lastError = error;
        if (!isRateLimitError(error) || attempt >= fetchMaxAttempts) break;
        const waitMs = retryAfterMs(error)
          ?? fetchRetryDelaysMs[Math.min(attempt - 1, fetchRetryDelaysMs.length - 1)]
          ?? 60000;
        logger.warn(
          '[UnverifiedRole] Member fetch rate limited (attempt ' + attempt + '/' + fetchMaxAttempts
          + '), retrying in ' + waitMs + 'ms.',
        );
        if (options.onRetry) {
          await options.onRetry({ attempt, maxAttempts: fetchMaxAttempts, waitMs }).catch(() => {});
        }
        await delay(waitMs);
      }
    }
    if (isRateLimitError(lastError)) {
      throw new Error(
        'Discord rate limited the member-list request after ' + fetchMaxAttempts
        + ' attempts. Wait a minute and run the backfill again; no roles were changed.',
      );
    }
    throw new Error(
      'Could not fetch the member list: ' + (lastError?.message || 'unknown error')
      + '. No roles were changed.',
    );
  }

  async function backfill(guild, options = {}) {
    const dryRun = options.dryRun !== false;
    const onProgress = options.onProgress || null;
    if (runningBackfills.has(guild.id)) {
      return { ok: false, error: 'A backfill is already running for this server. Wait for it to finish before starting another.' };
    }
    // Claim the guard synchronously, before any await, so two calls in the
    // same tick cannot both pass the check above.
    runningBackfills.add(guild.id);
    try {
      const { roleId, role } = await resolveRole(guild);
      const check = checkBotCanManage(guild, role);
      if (!check.ok) return { ok: false, error: check.error };

      let list;
      try {
        list = await fetchAllMembers(guild, { onRetry: options.onFetchRetry || null });
      } catch (error) {
        return { ok: false, error: error.message };
      }
      const summary = classify(list, roleId);
      const result = {
        ok: true,
        dryRun,
        roleId,
        total: summary.total,
        botsSkipped: summary.botsSkipped,
        verified: summary.verified,
        alreadyUnverified: summary.alreadyUnverified,
        needsGrant: summary.needsGrant.length,
        verifiedWithUnverified: summary.verifiedWithUnverified.length,
        granted: 0,
        removed: 0,
        skipped: 0,
        failed: 0,
      };
      if (dryRun) return result;

      const operations = [
        ...summary.needsGrant.map(member => ({ member, action: 'add' })),
        ...summary.verifiedWithUnverified.map(member => ({ member, action: 'remove' })),
      ];
      let done = 0;
      for (const { member, action } of operations) {
        // Idempotent/resumable: re-check current state before each change so
        // a re-run (or a member verifying mid-backfill) never double-applies.
        const verifiedNow = hasRole(member, verifiedRoleId);
        const unverifiedNow = hasRole(member, roleId);
        if (action === 'add' && (verifiedNow || unverifiedNow)) {
          result.skipped += 1;
        } else if (action === 'remove' && !unverifiedNow) {
          result.skipped += 1;
        } else {
          try {
            if (action === 'add') {
              await member.roles.add(role, 'Unverified backfill: member lacks the Verified role');
              result.granted += 1;
            } else {
              await member.roles.remove(role, 'Unverified backfill: member already has the Verified role');
              result.removed += 1;
            }
          } catch (error) {
            result.failed += 1;
            logger.error('[UnverifiedRole] Backfill ' + action + ' failed for member ' + member.id + ':', error);
          }
          if (grantDelayMs > 0) await delay(grantDelayMs);
        }
        done += 1;
        if (onProgress && (done % PROGRESS_EVERY_OPS === 0 || done === operations.length)) {
          await onProgress({ ...result, processed: done, totalOperations: operations.length }).catch(() => {});
        }
      }
      return result;
    } finally {
      runningBackfills.delete(guild.id);
    }
  }

  function isAdmin(interaction) {
    return Boolean(interaction.memberPermissions?.has?.(ADMINISTRATOR));
  }

  async function handleSetup(interaction) {
    const roleOption = interaction.options.getRole('role', false);
    const roleId = roleOption?.id || await getUnverifiedRoleId(interaction.guildId);
    const role = roleOption || await interaction.guild.roles.fetch(roleId).catch(() => null);
    if (roleOption) await setUnverifiedRoleId(interaction.guildId, roleId);
    const check = checkBotCanManage(interaction.guild, role);
    const lines = [
      'Unverified role is set to <@&' + roleId + '> (`' + roleId + '`).',
      check.ok
        ? '✅ The bot can manage this role (Manage Roles + hierarchy OK).'
        : '⚠️ ' + check.error,
      'Next: run `/unverified-role backfill` with dry_run on to preview counts, then again with dry_run off to grant.',
    ];
    return interaction.reply({ content: lines.join('\n'), ephemeral: true, allowedMentions: { parse: [] } });
  }

  async function handleStatus(interaction) {
    const { roleId, role } = await resolveRole(interaction.guild);
    const check = checkBotCanManage(interaction.guild, role);
    const cachedWithRole = role?.members?.size;
    const lines = [
      'Unverified role: <@&' + roleId + '> (`' + roleId + '`)',
      'Verified role: <@&' + verifiedRoleId + '> (`' + verifiedRoleId + '`)',
      check.ok
        ? '✅ The bot can manage the Unverified role.'
        : '⚠️ ' + check.error,
    ];
    if (typeof cachedWithRole === 'number') {
      lines.push('Members currently holding Unverified (cached): ' + cachedWithRole + ' of ' + (interaction.guild.memberCount ?? 'unknown') + ' total. Run a dry-run backfill for exact counts.');
    }
    if (runningBackfills.has(interaction.guildId)) lines.push('⏳ A backfill is currently running.');
    return interaction.reply({ content: lines.join('\n'), ephemeral: true, allowedMentions: { parse: [] } });
  }

  async function handleBackfill(interaction) {
    const dryRun = interaction.options.getBoolean('dry_run') ?? true;
    await interaction.deferReply({ ephemeral: true });
    let lastEdit = 0;
    const result = await backfill(interaction.guild, {
      dryRun,
      onFetchRetry: async ({ attempt, maxAttempts, waitMs }) => {
        await interaction.editReply({
          content: '⏳ Discord rate limited the member-list request. Retrying in '
            + Math.ceil(waitMs / 1000) + 's (attempt ' + (attempt + 1) + '/' + maxAttempts + ')…',
          allowedMentions: { parse: [] },
        });
      },
      onProgress: async progress => {
        const now = Date.now();
        if (now - lastEdit < 15000 && progress.processed < progress.totalOperations) return;
        lastEdit = now;
        await interaction.editReply({
          content: '⏳ Backfill running: ' + progress.processed + '/' + progress.totalOperations
            + ' processed, ' + progress.granted + ' granted, ' + progress.removed + ' cleaned, '
            + progress.skipped + ' skipped, ' + progress.failed + ' failed.',
          allowedMentions: { parse: [] },
        });
      },
    }).catch(error => ({ ok: false, error: error?.message || 'Backfill failed.' }));

    if (!result.ok) {
      return interaction.editReply({ content: '❌ ' + result.error, allowedMentions: { parse: [] } });
    }
    const lines = result.dryRun
      ? [
        '🔍 Dry run complete. Nothing was changed.',
        'Members scanned: ' + result.total + ' (bots skipped: ' + result.botsSkipped + ')',
        'Already verified: ' + result.verified,
        'Already holding Unverified: ' + result.alreadyUnverified,
        'Would be granted Unverified: **' + result.needsGrant + '**',
        'Verified but still holding Unverified (would be cleaned): ' + result.verifiedWithUnverified,
        'Run `/unverified-role backfill` with dry_run off to apply.',
      ]
      : [
        '✅ Backfill complete.',
        'Members scanned: ' + result.total + ' (bots skipped: ' + result.botsSkipped + ')',
        'Granted Unverified: **' + result.granted + '**',
        'Cleaned from verified members: ' + result.removed,
        'Skipped (already correct): ' + result.skipped,
        'Failed: ' + result.failed + (result.failed ? ' (see bot logs; re-running is safe and resumable)' : ''),
      ];
    return interaction.editReply({ content: lines.join('\n'), allowedMentions: { parse: [] } });
  }

  async function handle(interaction) {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'unverified-role') return false;
    if (!interaction.inGuild()) {
      await interaction.reply({ content: 'Use this command in the NRR server.', ephemeral: true });
      return true;
    }
    if (!isAdmin(interaction)) {
      await interaction.reply({ content: 'Administrator permission is required.', ephemeral: true, allowedMentions: { parse: [] } });
      return true;
    }
    const sub = interaction.options.getSubcommand();
    if (sub === 'setup') await handleSetup(interaction);
    else if (sub === 'status') await handleStatus(interaction);
    else if (sub === 'backfill') await handleBackfill(interaction);
    else await interaction.reply({ content: 'Unknown subcommand.', ephemeral: true });
    return true;
  }

  function handles(interaction) {
    return interaction.isChatInputCommand() && interaction.commandName === 'unverified-role';
  }

  return {
    commands,
    migrate,
    handle,
    handles,
    onMemberAdd,
    onMemberUpdate,
    backfill,
    fetchAllMembers,
    classify,
    checkBotCanManage,
    getUnverifiedRoleId,
    setUnverifiedRoleId,
  };
}

const defaultInstance = createUnverifiedRole();

module.exports = {
  ...defaultInstance,
  createUnverifiedRole,
  VERIFIED_ROLE_ID,
  DEFAULT_UNVERIFIED_ROLE_ID,
};
