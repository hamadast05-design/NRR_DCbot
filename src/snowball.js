const {
  SlashCommandBuilder,
  ContainerBuilder,
  TextDisplayBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
} = require('discord.js');
const { config } = require('./config');

const COLOR = 0x74C0FC;
const STREAKS = new Map();
const PHRASES = [
  (a, b) => `Boom! <@${a}> just snowballed <@${b}>!`,
  (a, b) => `<@${a}> just headshotted <@${b}> with a snowball!`,
  (a, b) => `BULLSEYE! <@${b}> got snowballed by <@${a}>!`,
  (a, b) => `<@${b}> slipped and got pelted by <@${a}>’s snowball!`,
  (a, b) => `AMBUSH! <@${a}> popped out from behind a snowbank and blasted <@${b}>!`,
  (a, b) => `<@${a}> caught <@${b}> off guard with a packed snowball!`,
  (a, b) => `<@${b}> took a snowball straight to the face from <@${a}>!`,
  (a, b) => `<@${a}> just nailed <@${b}> with a snowball 💀`,
];

const command = new SlashCommandBuilder()
  .setName('snowball')
  .setDescription('Throw a snowball at another member.')
  .addUserOption(option => option.setName('user').setDescription('Who are you snowballing?').setRequired(true));

function getStreakMessage(guildId, userId, now = Date.now()) {
  const key = `${guildId}:${userId}`;
  const recent = (STREAKS.get(key) || []).filter(time => now - time <= 35000);
  recent.push(now);
  STREAKS.set(key, recent);
  const within = seconds => recent.filter(time => now - time <= seconds * 1000).length;
  if (within(35) >= 5) return `UNSTOPPABLE! <@${userId}> is a walking avalanche <:aaaquemiedo:1128733194569662464>`;
  if (within(30) >= 4) return `QUADRA KILL! someone call a snowplow on <@${userId}> ✌️`;
  if (within(20) >= 3) return `TRIPLE KILL! <@${userId}> is turning the yard into a blizzard!`;
  if (within(15) >= 2) return `❄️ DOUBLE KILL! <@${userId}> is on a snow throwing rampage!`;
  return null;
}

function buildComponents(attackerId, targetId) {
  const container = new ContainerBuilder()
    .setAccentColor(COLOR)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(`**${getStreakMessageForDisplay(attackerId, targetId)}**`))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large))
    .addActionRowComponents(new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`snowball:throw:${attackerId}:${targetId}`)
        .setLabel('Throw Back ❄️')
        .setStyle(ButtonStyle.Secondary)
    ));
  return container;
}

function getStreakMessageForDisplay(attackerId, targetId) {
  return STREAKS_DISPLAY || '';
}

let STREAKS_DISPLAY = '';

function buildPayload(attackerId, targetId, guildId) {
  const streak = getStreakMessage(guildId, attackerId);
  const description = streak || PHRASES[Math.floor(Math.random() * PHRASES.length)](attackerId, targetId);
  STREAKS_DISPLAY = description;
  return {
    components: [buildComponents(attackerId, targetId)],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  };
}

function validateTarget(attacker, target) {
  if (!target || target.bot) return 'You can only snowball another server member.';
  if (attacker.id === target.id) return 'You cannot snowball yourself. Find a worthy opponent! ❄️';
  return null;
}

async function sendSnowball(destination, guildId, attacker, target) {
  const invalid = validateTarget(attacker, target);
  if (invalid) {
    if (destination.reply) return destination.reply({ content: invalid, ephemeral: true });
    return destination.reply(invalid).catch(() => {});
  }
  const payload = buildPayload(attacker.id, target.id, guildId);
  if (destination.isChatInputCommand?.()) return destination.reply(payload);
  return destination.channel.send(payload);
}

async function handleCommand(interaction) {
  if (!interaction.inGuild() || interaction.guildId !== config.guildId) return interaction.reply({ content: 'Snowball fights are only available in the NRR server.', ephemeral: true });
  const target = interaction.options.getUser('user', true);
  return sendSnowball(interaction, interaction.guildId, interaction.user, target);
}

async function handlePrefixMessage(message) {
  if (!message.guild || message.author.bot || message.webhookId || !/^!snowball\b/i.test(message.content.trim())) return false;
  const match = message.content.trim().match(/^!snowball\s+<@!?(\d+)>\s*$/i);
  if (!match) {
    await message.reply('Usage: `!snowball @user`').catch(() => {});
    return true;
  }
  if (message.guild.id !== config.guildId) return true;
  const targetMember = await message.guild.members.fetch(match[1]).catch(() => null);
  const target = targetMember?.user;
  if (!targetMember || !target) {
    await message.reply('I could not find that member.').catch(() => {});
    return true;
  }
  const invalid = validateTarget(message.author, target);
  if (invalid) {
    await message.reply(invalid).catch(() => {});
    return true;
  }
  await sendSnowball({ channel: message.channel }, message.guild.id, message.author, target);
  return true;
}

async function handleButton(interaction) {
  const [, action, attackerId, targetId] = interaction.customId.split(':');
  if (action !== 'throw' || interaction.user.id !== targetId) {
    return interaction.reply({ content: 'Only the member who was snowballed can throw this one back.', ephemeral: true });
  }
  const attacker = interaction.user;
  const target = await interaction.client.users.fetch(attackerId).catch(() => null);
  if (!target) return interaction.reply({ content: 'Your opponent is no longer available.', ephemeral: true });
  const payload = buildPayload(attacker.id, target.id, interaction.guildId);
  return interaction.update(payload);
}

module.exports = { command, handleCommand, handlePrefixMessage, handleButton };
