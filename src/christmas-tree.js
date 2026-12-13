const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const db = require('./db');
const { config } = require('./config');
const treeManifest = require('../assets/christmas-tree/manifest.json');

const COOLDOWN_MS = 12 * 60 * 60 * 1000;
const WATERINGS_PER_LEVEL = 5;
const TREE_TIME_ZONE = treeManifest.schedule.timezone;
const BUTTON_ID = 'christmas_tree:water';

const command = new SlashCommandBuilder().setName('water_tree').setDescription('Water the community Christmas tree.');

function getRiyadhDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TREE_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date);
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

function buildComponents() {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(BUTTON_ID).setLabel('Water Tree').setEmoji('💧').setStyle(ButtonStyle.Success)
  )];
}

function buildEmbed(state, userId, topWaterer, leveledUp = false) {
  const progress = Number(state.progress);
  const progressBar = `\`${'▰'.repeat(progress)}${'▱'.repeat(WATERINGS_PER_LEVEL - progress)}  ${progress}/${WATERINGS_PER_LEVEL}\``;
  const currentStage = getCurrentTreeStage();
  const description = `<@${userId}> has watered the Christmas Tree!\n-# Every 5 waterings grows the tree by 1 level.`;
  const embed = new EmbedBuilder()
    .setColor(0x7CC6FE)
    .setTitle('◈ Christmas Tree Growth')
    .setDescription(description)
    .addFields(
      { name: '✦ Tree Level', value: `**Level ${state.tree_level}**`, inline: true },
      { name: '◈ Total Waterings', value: `**${state.total_waterings}**`, inline: true },
      { name: '▸ Growth Progress', value: progressBar, inline: false },
      { name: '✦ Top Caretaker', value: topWaterer ? `<@${topWaterer.user_id}> • **${topWaterer.watering_count}** waterings` : 'No waterings yet', inline: false },
    )
    .setImage(currentStage.url)
    .setFooter({ text: leveledUp ? `Stage ${currentStage.stage} • The tree grew a level!` : `Stage ${currentStage.stage}` })
    .setTimestamp();
  return embed;
}

async function buildTreePayload(state, userId, leveledUp = false) {
  const topWaterer = await db.getChristmasTreeTopWaterer(config.guildId);
  return { embeds: [buildEmbed(state, userId, topWaterer, leveledUp)], components: buildComponents(), allowedMentions: { parse: [] } };
}

async function waterForUser(guildId, userId) {
  const result = await db.waterChristmasTree({ guildId, userId, cooldownMs: COOLDOWN_MS });
  if (!result.ok && result.reason === 'cooldown') return result;
  return { ...result, topWaterer: await db.getChristmasTreeTopWaterer(guildId) };
}

async function handleCommand(interaction) {
  if (!interaction.inGuild() || interaction.guildId !== config.guildId) return interaction.reply({ content: 'This command is only available in the NRR server.', ephemeral: true });
  try {
    const result = await waterForUser(interaction.guildId, interaction.user.id);
    if (!result.ok && result.reason === 'cooldown') return interaction.reply({ content: `⏳ You have already watered the tree recently. You can water it again in **${formatRemaining(result.remainingMs)}**.`, ephemeral: true });
    return interaction.reply({
      embeds: [buildEmbed(result.state, interaction.user.id, result.topWaterer, result.leveledUp)],
      components: buildComponents(),
      allowedMentions: { parse: [] },
    });
  } catch (error) {
    console.error('[ChristmasTree] Water command failed:', error);
    return interaction.reply({ content: 'I could not water the Christmas tree right now. Please try again shortly.', ephemeral: true }).catch(() => {});
  }
}

async function handleButton(interaction) {
  if (!interaction.inGuild() || interaction.guildId !== config.guildId) return interaction.reply({ content: 'This button only works inside NRR.', ephemeral: true });
  try {
    const result = await waterForUser(interaction.guildId, interaction.user.id);
    if (!result.ok && result.reason === 'cooldown') return interaction.reply({ content: `⏳ You can water the tree again in **${formatRemaining(result.remainingMs)}**.`, ephemeral: true });
    await interaction.update({
      embeds: [buildEmbed(result.state, interaction.user.id, result.topWaterer, result.leveledUp)],
      components: buildComponents(),
      allowedMentions: { parse: [] },
    });
    return interaction.followUp({ content: result.leveledUp ? '🌟 Your watering helped the tree grow a level!' : '💧 Your watering has been counted!', ephemeral: true });
  } catch (error) {
    console.error('[ChristmasTree] Water button failed:', error);
    return interaction.reply({ content: 'I could not water the Christmas tree right now. Please try again shortly.', ephemeral: true }).catch(() => {});
  }
}

module.exports = { command, handleCommand, handleButton, getCurrentTreeStage };
