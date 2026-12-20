const { Client, GatewayIntentBits, Events, PermissionFlagsBits, ActivityType } = require('discord.js');
const { config, validate } = require('./config');
const db = require('./db');
const { handleInteraction, handlePrefixMute } = require('./commands');
const gamePanel = require('./game-panel');
const { handlePrefixRoleCommands } = require('./hoster-role-commands');
const { hasPermission } = require('./access');
const eventSystem = require('./event');
const annihilateSystem = require('./annihilate');
const wordkillSystem = require('./wordkill');
const politicalTriviaSystem = require('./political-trivia');
const geographyTriviaSystem = require('./geography-trivia');
const guessPoliticianSystem = require('./guess-the-politician');
const flagRushSystem = require('./flagrush');
const capHuntSystem = require('./caphunt');
const mysteryGenSystem = require('./mysterygen');
const newsSystem = require('./news');
const qotdSystem = require('./qotd');
const chatRevivalSystem = require('./chat-revival');
const automationControl = require('./automation-control');
const gameRotationSystem = require('./game-rotation');
const staffAnalytics = require('./staff-analytics');
const staffRanking = require('./staff-ranking');
const boosterPerks = require('./booster-perks');
const voiceHub = require('./voicehub');
const noamAI = require('./noam-ai');
const museFeedback = require('./muse-feedback');
const gameAdvice = require('./game-advice');
const crustStaffPoints = require('./crust');
const staffQuests = require('./staff-quests');
const staffSurvey = require('./staff-survey');
const nr3Broadcast = require('./nr3-broadcast');
const creatorProgram = require('./creator-program');
const creatorApplications = require('./creator-applications');
const snowballSystem = require('./snowball');
const inviteLogger = require('./invite-logger');
const { registerApplicationCommands } = require('./command-registration');

validate();


const LEGACY_MEMBER_ROLE_ID = '1259221337252302878';
const MIGRATED_MEMBER_ROLE_ID = '1559668399204864080';
const ROLE_MIGRATION_KEY = 'nrr-legacy-member-role-migration-2026-11';

async function migrateLegacyRoleMembersOnce(guild, members) {
  const sourceRole = await guild.roles.fetch(LEGACY_MEMBER_ROLE_ID).catch(() => null);
  if (!sourceRole) return;

  await db.query(`
    CREATE TABLE IF NOT EXISTS nrr_one_time_migrations (
      migration_key TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (migration_key, guild_id)
    )
  `);
  const alreadyDone = await db.query(
    'SELECT 1 FROM nrr_one_time_migrations WHERE migration_key = $1 AND guild_id = $2',
    [ROLE_MIGRATION_KEY, guild.id]
  );
  if (alreadyDone.rowCount) {
    console.log(`[Role Migration] Already completed for ${guild.name}; skipping.`);
    return;
  }

  const targetRole = await guild.roles.fetch(MIGRATED_MEMBER_ROLE_ID).catch(() => null);
  if (!targetRole) {
    console.error(`[Role Migration] Target role ${MIGRATED_MEMBER_ROLE_ID} was not found in ${guild.name}.`);
    return;
  }

  const matchingMembers = [...members.values()].filter(member => member.roles.cache.has(LEGACY_MEMBER_ROLE_ID));
  console.log(`[Role Migration] Found ${matchingMembers.length} members with source role in ${guild.name}.`);
  for (const member of matchingMembers) {
    console.log(`[Role Migration] Member: ${member.user.tag} (${member.id})`);
  }

  let assigned = 0;
  let alreadyHad = 0;
  const failures = [];
  for (const member of matchingMembers) {
    if (member.roles.cache.has(MIGRATED_MEMBER_ROLE_ID)) {
      alreadyHad++;
      continue;
    }
    try {
      await member.roles.add(targetRole, 'One-time migration from legacy member role');
      assigned++;
    } catch (error) {
      failures.push({ userId: member.id, error: error?.message || String(error) });
      console.error(`[Role Migration] Could not assign target role to ${member.id}:`, error);
    }
  }

  if (failures.length === 0) {
    await db.query(
      'INSERT INTO nrr_one_time_migrations (migration_key, guild_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [ROLE_MIGRATION_KEY, guild.id]
    );
  } else {
    console.warn(`[Role Migration] ${failures.length} assignment(s) failed; incomplete migration will retry on the next startup.`);
  }
  console.log(`[Role Migration] Finished for ${guild.name}: ${assigned} assigned, ${alreadyHad} already had the role, ${failures.length} failed.`);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageReactions],
});

client.once(Events.ClientReady, async readyClient => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  readyClient.user.setPresence({
    status: 'online',
    activities: [
      {
        name: 'Initiating Orbital Strike on NR3.. 🚀',
        type: ActivityType.Playing
      },
      {
        name: 'Custom Status',
        type: ActivityType.Custom,
        state: 'PLAY /STEAL_OR_NOSTEAL RIGHT NOW IN NRR!'
      }
    ]
  });
  try {
    await registerApplicationCommands();
    await db.migrate();
    await inviteLogger.migrate();
    await creatorProgram.migrate();
    await creatorApplications.migrate();
    await crustStaffPoints.migrate();
    if (config.staffQuestsEnabled) {
      crustStaffPoints.startRetryWorker();
      await staffQuests.initialize(readyClient);
    } else {
      crustStaffPoints.stopRetryWorker();
      console.log('[Staff Quests] Paused: quest scheduler and Crust Staff Points retry worker are disabled.');
    }
    await staffSurvey.migrate();
    await inviteLogger.initialize(readyClient);
    await noamAI.migrate();
    await museFeedback.initialize(readyClient);
    await gameAdvice.initialize(readyClient);
    await db.query('DROP TABLE IF EXISTS nrr_album_cover_posts, nrr_album_cover_schedule, nrr_album_cover_images');
    await boosterPerks.migrate();
    await staffAnalytics.migrate();
    await staffRanking.startScheduler(readyClient);
    await qotdSystem.migrate();
    await voiceHub.initialize(readyClient);
    console.log('Database migrations ready.');
    const boosterGuild = readyClient.guilds.cache.get(config.guildId);
    if (boosterGuild) {
      setInterval(() => boosterPerks.retryCleanup(boosterGuild).catch(error => console.error('Booster asset cleanup retry failed:', error)), 5 * 60 * 1000);
      console.log('NRR Booster Perks session sync scheduled.');
    } else {
      console.warn('NRR Booster Perks are disabled: set DISCORD_GUILD_ID to the NRR server ID.');
    }
    await staffAnalytics.backfillAuditLogs(readyClient);
    setInterval(() => staffAnalytics.backfillAuditLogs(readyClient).catch(error => console.error('Punishment audit scan failed:', error)), 10 * 60 * 1000);

    setInterval(() => eventSystem.autoApprove(readyClient).catch(error => console.error('Event auto-approval failed:', error)), 30 * 1000);
    newsSystem.start(readyClient);
    // Temporarily disabled by administrator request: no Chat Revival or automatic game-invitation messages.
    console.log('Chat Revival and automatic game invitations are disabled.');

    for (const guild of readyClient.guilds.cache.values()) {
      const members = await guild.members.fetch();
      await migrateLegacyRoleMembersOnce(guild, members).catch(error => console.error(`[Role Migration] Failed for ${guild.name}:`, error));
      if (boosterGuild && guild.id === boosterGuild.id) await boosterPerks.syncGuild(guild, members);
      for (const member of members.values()) {
        if (!member.user.bot || config.allowBotTargets) {
          await db.ensureMember(guild.id, member.id, true);
        }
      }
      console.log(`Synced ${members.size} members for ${guild.name}.`);
    }
  } catch (error) {
    console.error('Startup database sync failed:', error);
  }
});

async function handleAutomationControlMessage(message) {
  if (!message.guild || message.author.bot || message.webhookId) return;
  const command = message.content.trim().toLowerCase();
  if (command !== '!stopic' && command !== '!openic') return;

  if (!hasPermission(message.author.id, message.member?.permissions, PermissionFlagsBits.ManageGuild, message.member)) {
    await message.reply({
      content: '❌ You need the Manage Server permission to control Chat Revival and automatic game invitations.',
      allowedMentions: { parse: [] }
    }).catch(() => {});
    return;
  }

  if (command === '!stopic') {
    const result = automationControl.stop();
    gameRotationSystem.pauseInvitations();
    await message.reply({
      content: result.changed
        ? '⏸️ Chat Revival and automatic game invitations are now paused.'
        : 'ℹ️ Chat Revival and automatic game invitations are already paused.',
      allowedMentions: { parse: [] }
    }).catch(() => {});
    return;
  }

  const result = automationControl.open();
  await message.reply({
    content: result.changed
      ? '▶️ Chat Revival and automatic game invitations are now active again.'
      : 'ℹ️ Chat Revival and automatic game invitations are already active.',
    allowedMentions: { parse: [] }
  }).catch(() => {});
}

client.on(Events.GuildMemberAdd, async member => {
  try { await inviteLogger.onMemberAdd(member); } catch (error) { console.error('[InviteLogger] Join handler failed:', error); }
  if (!member.user.bot || config.allowBotTargets) {
    await db.setMemberActive(member.guild.id, member.id, true).catch(error => console.error('Member add sync failed:', error));
  }
});

client.on(Events.GuildMemberRemove, async member => {
  try { await inviteLogger.onMemberRemove(member); } catch (error) { console.error('[InviteLogger] Departure handler failed:', error); }
  await db.setMemberActive(member.guild.id, member.id, false).catch(error => console.error('Member remove sync failed:', error));
  await boosterPerks.onMemberRemove(member).catch(error => console.error('Booster perk member cleanup failed:', error));
});

client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
  await boosterPerks.onMemberUpdate(oldMember, newMember).catch(error => console.error('Booster perk boost-session update failed:', error));
});

client.on(Events.MessageDelete, async message => {
  // Chat Revival is intentionally disabled; do not trigger message deletion/revival logic.
  try { await noamAI.handleMessageDelete(message); } catch (error) { console.error('[NoamAI] Message deletion cleanup failed:', error); }
  try { await museFeedback.handleMessageDelete(message); } catch (error) { console.error('[MuseFeedback] Message deletion cleanup failed:', error); }
  try { await gameAdvice.handleMessageDelete(message); } catch (error) { console.error('[GameAdvice] Message deletion cleanup failed:', error); }
});

client.on(Events.MessageUpdate, async (oldMessage, newMessage) => {
  try { await museFeedback.handleMessageUpdate(oldMessage, newMessage); } catch (error) { console.error('[MuseFeedback] Message update handling failed:', error); }
  try { await noamAI.handleMessageUpdate(oldMessage, newMessage); } catch (error) { console.error('[NoamAI] Message update handling failed:', error); }
  try { await gameAdvice.handleMessageUpdate(oldMessage, newMessage); } catch (error) { console.error('[GameAdvice] Message update handling failed:', error); }
});

client.on(Events.MessageCreate, async message => {
  try { await creatorProgram.handleMessage(message); } catch (error) { console.error('[CreatorFeed] Greed message handler failed:', error); }
  try { await noamAI.handleMessage(message); } catch (error) { console.error('[NoamAI] Message handler failed:', error); }
  try { await museFeedback.handleMessage(message); } catch (error) { console.error('[MuseFeedback] Message handler failed:', error); }
  try { await gameAdvice.handleMessage(message); } catch (error) { console.error('[GameAdvice] Message handler failed:', error); }
  try { await boosterPerks.handleMessageCreate(message); } catch (error) { console.error('Booster perk reply command failed:', error); }
  try { await handlePrefixMute(message); } catch (error) { console.error('Prefix mute command failed:', error); }
  try { await snowballSystem.handlePrefixMessage(message); } catch (error) { console.error('[Snowball] Prefix command failed:', error); }
  try { await require('./santa-gift').handlePrefixMessage(message); } catch (error) { console.error('Santa gift prefix command failed:', error); }
  try { await gamePanel.handleStopMessage(message); } catch (error) { console.error('Game Panel !stop command failed:', error); }
  try { await staffRanking.handlePrefixMessage(message); } catch (error) { console.error('Staff ranking prefix command failed:', error); }
  try { await staffRanking.handleDiagnosticsMessage(message); } catch (error) { console.error('Staff ranking diagnostics command failed:', error); }
  try { if (await nr3Broadcast.handlePrefixMessage(message)) return; } catch (error) { console.error('[NR3 Broadcast] Prefix command failed:', error); }
  if (message.guild && !message.author.bot && !message.webhookId) {
    const raw = message.content.trim();
    if (/^!send_news$/i.test(raw)) { if (!hasPermission(message.author.id, message.member?.permissions, PermissionFlagsBits.ManageGuild, message.member)) return message.reply('❌ You need Manage Server permission to send manual news.'); try { await newsSystem.sendLatest(client, message); } catch (error) { console.error('Manual news command failed:', error); await message.reply('❌ I could not fetch or post a news story right now.'); } }
    else if (/^!send_qotd$/i.test(raw)) { try { await qotdSystem.sendPanel(message); } catch (error) { console.error('QOTD panel command failed:', error); await message.reply('❌ I could not post the QOTD submission panel.'); } }
    else if (/^!set_qotd_channel\s+/i.test(raw)) { try { await qotdSystem.setChannel(message, raw.split(/\s+/)[1]); } catch (error) { console.error('QOTD channel setup failed:', error); await message.reply('❌ I could not update the QOTD channel.'); } }
    else if (/^!sendvchub$/i.test(raw)) {
      if (!hasPermission(message.author.id, message.member?.permissions, PermissionFlagsBits.ManageGuild, message.member)) {
        await message.reply({ content: '❌ You need Manage Server permission to send the VoiceHub panel.', allowedMentions: { parse: [] } });
      } else {
        try {
          await voiceHub.sendPanel(client);
          await message.reply({ content: '✅ VoiceHub control panel sent.', allowedMentions: { parse: [] } });
        } catch (error) {
          console.error('[VoiceHub] Manual panel send failed:', {
            message: error?.message,
            code: error?.code,
            status: error?.status,
            channelId: config.voiceHubTriggerChannelId,
            channelType: error?.rawError?.channel_type,
          }, error);
          const detail = String(error?.message || 'Unknown error').slice(0, 700);
          const code = error?.code ? ` (code: ${error.code})` : '';
          await message.reply({
            content: `❌ VoiceHub panel send failed${code}: ${detail}`,
            allowedMentions: { parse: [] }
          });
        }
      }
    }
    else if (/^!reveal$/i.test(raw)) { try { await mysteryGenSystem.revealCommand(message); } catch (error) { console.error('MysteryGen reveal command failed:', error); await message.reply('I could not reveal the current MysteryGen item.').catch(() => {}); } }
  }
  try { await handlePrefixRoleCommands(message); } catch (error) { console.error('Hoster Manager role command failed:', error); }
  // Automation controls remain inactive while Chat Revival and game invitations are paused.
  // Chat Revival is intentionally disabled; no revival prompts should be sent.
  try { await staffAnalytics.onMessage(message); } catch (error) { console.error('Staff activity tracking failed:', error); }
  try { await wordkillSystem.onMessage(message); } catch (error) { console.error('WordKill message error:', error); }
  try { await politicalTriviaSystem.onMessage(message); } catch (error) { console.error('Political Trivia message error:', error); }
  try { await geographyTriviaSystem.onMessage(message); } catch (error) { console.error('Geography Trivia message error:', error); }
  try { await guessPoliticianSystem.onMessage(message); } catch (error) { console.error('Guess The Politician message error:', error); }
  try { await flagRushSystem.onMessage(message); } catch (error) { console.error('FlagRush message error:', error); }
  try { await capHuntSystem.onMessage(message); } catch (error) { console.error('CapHunt message error:', error); }
  try { await mysteryGenSystem.onMessage(message); } catch (error) { console.error('MysteryGen message error:', error); }
  try { await eventSystem.onMessage(message); } catch (error) { console.error('Event stick error:', error); }
  try { await annihilateSystem.onMessage(message); } catch (error) { console.error('Annihilate message error:', error); }
});


client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  try { await voiceHub.onVoiceStateUpdate(oldState, newState); } catch (error) { console.error('VoiceHub voice-state handler failed:', error); }
});

client.on(Events.GuildBanAdd, async ban => {
  try { const logs = await ban.guild.fetchAuditLogs({ type: require('discord.js').AuditLogEvent.MemberBanAdd, limit: 5 }); for (const entry of logs.entries.values()) { if (entry.target?.id === ban.user.id && Date.now() - entry.createdTimestamp < 15000) await staffAnalytics.recordAudit(ban.guild, entry); } } catch (error) { console.error('Ban audit capture failed:', error); }
});

client.on(Events.MessageReactionAdd, async (reaction, user) => {
  try { await gameRotationSystem.onReactionAdd(reaction, user); } catch (error) { console.error('Automatic game reaction error:', error); }
});

client.on(Events.InteractionCreate, async interaction => {
  try {
    if (await museFeedback.handleInteraction(interaction)) return;
    if (await gameAdvice.handleInteraction(interaction)) return;
    if (await voiceHub.handleInteraction(interaction)) return;
    if (interaction.isButton() && interaction.customId.startsWith('santa_gift:')) return await require('./santa-gift').handleButton(interaction);
    if (interaction.isButton() && interaction.customId.startsWith('mysterygen:')) return await mysteryGenSystem.onButton(interaction);
    if (interaction.isButton() && interaction.customId.startsWith('qotd:')) return await qotdSystem.onButton(interaction);
    if (interaction.isModalSubmit() && interaction.customId.startsWith('qotd:')) return await qotdSystem.onModal(interaction);
    await handleInteraction(interaction);
  } catch (error) {
    console.error('Interaction error:', error);
    const payload = { content: '❌ Something went wrong while processing that command.', ephemeral: true };
    if (interaction.replied || interaction.deferred) await interaction.followUp(payload).catch(() => {});
    else await interaction.reply(payload).catch(() => {});
  }
});

process.on('unhandledRejection', error => console.error('Unhandled rejection:', error));
process.on('uncaughtException', error => console.error('Uncaught exception:', error));

client.login(config.token);
