require('dotenv').config();

function bool(value, fallback) {
  if (value === undefined) return fallback;
  return ['true', '1', 'yes', 'on'].includes(String(value).toLowerCase());
}

function positiveNumber(value, fallback, minimum = 1) {
  const number = Number(value);
  return Number.isFinite(number) && number >= minimum ? number : fallback;
}

// Stable NRR server configuration. Keep Discord snowflake IDs as strings.
const DISCORD_GUILD_ID = '1082454086231801916';
const STAFF_GUILD_ID = '1523777931053236346';
const STAFF_RANKING_CHANNEL_ID = '1567625278014890135';
const EVENT_MANAGER_ROLE_IDS = [
  '1213496602501582888',
  '1121128953965461544',
];
const EVENT_REVIEW_CHANNEL_ID = '1561521829661777990';

const config = {
  token: process.env.DISCORD_TOKEN,
  clientId: process.env.DISCORD_CLIENT_ID,
  guildId: DISCORD_GUILD_ID,
  inviteLogChannelId: '1128771690403467264',
  voiceHubTriggerChannelId: process.env.VOICEHUB_TRIGGER_CHANNEL_ID || '1571248658660200458',
  voiceHubControlChannelId: process.env.VOICEHUB_CONTROL_CHANNEL_ID || '1571249166687150330',
  staffGuildId: STAFF_GUILD_ID,
  staffQuestsEnabled: bool(process.env.STAFF_QUESTS_ENABLED, false),
  staffRankingChannelId: STAFF_RANKING_CHANNEL_ID,
  cooldownMs: positiveNumber(process.env.REPUTATION_COOLDOWN_MINUTES, 5) * 60 * 1000,
  allowBotTargets: bool(process.env.ALLOW_BOT_TARGETS, false),
  showDeparted: bool(process.env.SHOW_DEPARTED_ON_LEADERBOARDS, false),
  publicEvents: bool(process.env.PUBLIC_REPUTATION_EVENTS, false),
  logChannelId: process.env.REPUTATION_LOG_CHANNEL_ID || null,
  adminPermission: process.env.ADMIN_PERMISSION || 'ManageGuild',
  eventManagerRoleIds: EVENT_MANAGER_ROLE_IDS,
  eventReviewChannelId: EVENT_REVIEW_CHANNEL_ID,
  eventStickEnabled: bool(process.env.EVENT_STICK_ENABLED, true),
};

function validate() {
  if (!config.token) throw new Error('DISCORD_TOKEN is required.');
  if (!config.clientId) throw new Error('DISCORD_CLIENT_ID is required.');
}

module.exports = { config, validate };
