const { AuditLogEvent, PermissionFlagsBits } = require('discord.js');

const ROVER_BOT_ID = '298796807323123712';
const pending = new Set();

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function findRoVerNicknameChange(guild, memberId, previousNickname, expectedNickname, eventTimestamp) {
  const me = guild.members.me;
  if (!me?.permissions.has(PermissionFlagsBits.ViewAuditLog)) {
    console.warn('[RoVerNicknameGuard] Missing View Audit Log permission; cannot verify nickname editor.');
    return false;
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await wait(700);
    const logs = await guild.fetchAuditLogs({ type: AuditLogEvent.MemberUpdate, limit: 12 });
    const match = logs.entries.find(entry => {
      if (entry.target?.id !== memberId || entry.executor?.id !== ROVER_BOT_ID) return false;
      if (Math.abs(entry.createdTimestamp - eventTimestamp) > 15000) return false;
      return entry.changes?.some(change => change.key === 'nick' && change.old === previousNickname && change.new === expectedNickname);
    });
    if (match) return true;
  }
  return false;
}

async function onMemberUpdate(oldMember, newMember) {
  if (!oldMember.guild || oldMember.user?.bot) return;
  if (oldMember.nickname === newMember.nickname || pending.has(newMember.id)) return;

  const guild = newMember.guild;
  const me = guild.members.me;
  if (!me?.permissions.has(PermissionFlagsBits.ManageNicknames)) {
    console.warn('[RoVerNicknameGuard] Missing Manage Nicknames permission; cannot restore member nicknames.');
    return;
  }

  pending.add(newMember.id);
  try {
    const eventTimestamp = Date.now();
    const confirmed = await findRoVerNicknameChange(guild, newMember.id, oldMember.nickname, newMember.nickname, eventTimestamp);
    if (!confirmed) return;

    const current = await guild.members.fetch(newMember.id).catch(() => null);
    if (!current || current.nickname !== newMember.nickname) return;

    await current.setNickname(oldMember.nickname, 'Restore member nickname after RoVer verification sync');
    console.log('[RoVerNicknameGuard] Restored nickname for ' + newMember.user.tag + ' after confirmed RoVer sync.');
  } catch (error) {
    console.error('[RoVerNicknameGuard] Could not restore nickname:', error);
  } finally {
    pending.delete(newMember.id);
  }
}

module.exports = { onMemberUpdate };
