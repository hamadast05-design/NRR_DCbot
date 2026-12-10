const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const db = require('./db');
const { config } = require('./config');
const treeManifest = require('../assets/christmas-tree/manifest.json');

const COOLDOWN_MS = 12 * 60 * 60 * 1000;
const WATERINGS_PER_LEVEL = 5;
const TREE_TIME_ZONE = treeManifest.schedule.timezone;

const command = new SlashCommandBuilder()
  .setName('water_tree')
  .setDescription('Water the community Christmas tree.');

function getRiyadhDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TREE_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
}

function getCurrentTreeStage(date = new Date()) {
  const today = getRiyadhDateParts(date);
  const todayKey = today.year * 10000 + today.month * 100 + today.day;
  const eligibleStages = treeManifest.stages.filter(stage => {
    const [year, month, day] = stage.availableFrom.split('-').map(Number);
    return todayKey >= year * 10000 + month * 100 + day;
  });
  return eligibleStages.at(-1) || treeManifest.stages[0];
}

function formatRemaining(ms) {
  const totalMinutes = Math.ceil(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours ? `${hours}h ${minutes}m` : `${Math.max(1, minutes)}m`;
}

function buildEmbed(state, userId, leveledUp = false) {
  const progress = Number(state.progress);
  const filled = '🟩'.repeat(progress);
  const empty = '⬜'.repeat(WATERINGS_PER_LEVEL - progress);
  const progressBar = `${filled}${empty} **${progress}/${WATERINGS_PER_LEVEL}**`;
  const currentStage = getCurrentTreeStage();
  return new EmbedBuilder()
    .setColor(0x2ecc71)
    .setDescription(`🎄 <@${userId}> has watered the Christmas Tree!`)
    .addFields(
      { name: '🌲 Tree Level', value: `**Level ${state.tree_level}**`, inline: true },
      { name: '💧 Progress to Next Level', value: progressBar, inline: false },
      { name: '🚿 Total Waterings', value: `**${state.total_waterings}**`, inline: true },
      { name: '🌿 Last Watered By', value: state.last_watered_by ? `<@${state.last_watered_by}>` : 'Nobody yet', inline: true },
    )
    .setImage(currentStage.url)
    .setFooter({ text: leveledUp ? 'The Christmas tree grew to the next level!' : `Stage ${currentStage.stage} • Every 5 waterings grows the tree by 1 level.` })
    .setTimestamp();
}

async function handleCommand(interaction) {
  if (!interaction.inGuild() || interaction.guildId !== config.guildId) {
    return interaction.reply({ content: 'This command is only available in the NRR server.', ephemeral: true });
  }

  try {
    const result = await db.waterChristmasTree({
      guildId: interaction.guildId,
      userId: interaction.user.id,
      cooldownMs: COOLDOWN_MS,
    });

    if (!result.ok && result.reason === 'cooldown') {
      return interaction.reply({
        content: `⏳ You have already watered the tree recently. You can water it again in **${formatRemaining(result.remainingMs)}**.`,
        ephemeral: true,
      });
    }

    return interaction.reply({
      embeds: [buildEmbed(result.state, interaction.user.id, result.leveledUp)],
      allowedMentions: { parse: [], users: [] },
    });
  } catch (error) {
    console.error('[ChristmasTree] Water command failed:', error);
    return interaction.reply({
      content: 'I could not water the Christmas tree right now. Please try again shortly.',
      ephemeral: true,
    }).catch(() => {});
  }
}

module.exports = { command, handleCommand, getCurrentTreeStage };
