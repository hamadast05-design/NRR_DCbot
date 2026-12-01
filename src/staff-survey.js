const {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags,
  ContainerBuilder, TextDisplayBuilder, SeparatorBuilder, SeparatorSpacingSize,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
  EmbedBuilder,
} = require('discord.js');
const db = require('./db');
const { config } = require('./config');

const STAFF_ROLE_ID = '1524356504575148132';
const SURVEY_KEY = 'staff-quests-reform-2026-12';
const text = value => new TextDisplayBuilder().setContent(value);
const isStaff = interaction => Boolean(interaction.member?.roles?.cache?.has(STAFF_ROLE_ID));
const isAdmin = interaction => Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild));
const inStaffServer = interaction => Boolean(interaction.inGuild() && config.staffGuildId && interaction.guildId === config.staffGuildId);
const noMentions = { parse: [] };

const commands = [
  new SlashCommandBuilder()
    .setName('staff_survey_post')
    .setDescription('Publish the Staff Quests feedback survey in a staff channel.')
    .addChannelOption(option => option.setName('channel').setDescription('Staff channel for the survey panel.')
      .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder()
    .setName('staff_survey_results')
    .setDescription('View the Staff Quests feedback survey results (administrators only).')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
];

async function migrate() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_feedback_survey_responses (
      id BIGSERIAL PRIMARY KEY,
      survey_key TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
      practicality TEXT NOT NULL,
      clarity TEXT NOT NULL,
      keep_change_remove TEXT NOT NULL,
      rewards_and_proposal TEXT NOT NULL,
      submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (survey_key, guild_id, user_id)
    )
  `);
}

function panel() {
  const container = new ContainerBuilder().setAccentColor(0x5865f2);
  container.addTextDisplayComponents(
    text('# ◈ Staff Quests Feedback Survey'),
    text('We are reviewing Staff Quests after receiving feedback. We want honest, specific opinions — including criticism. You do not need to support the current system, and there are no preferred answers. Staff administrators can review the responses, but respondent identities are not shown in the results view.')
  );
  container.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
  container.addTextDisplayComponents(
    text('**WHAT WE WANT TO UNDERSTAND**'),
    text('• What works and deserves to stay?\n• What feels frustrating, unclear, repetitive, or unfair?\n• Are the expectations realistic alongside normal staff duties?\n• What should change, be removed, or replace the current approach?')
  );
  container.addActionRowComponents(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('staffsurvey:open').setLabel('Submit Feedback').setStyle(ButtonStyle.Primary)
  ));
  container.addTextDisplayComponents(text('-# One response per staff member. Submit again later to update your answers.'));
  return { components: [container], flags: MessageFlags.IsComponentsV2, allowedMentions: noMentions };
}

function makeModal() {
  const modal = new ModalBuilder().setCustomId('staffsurvey:submit').setTitle('Staff Quests Feedback');
  const fields = [
    ['rating', 'Overall experience (1–5)', '1 = very poor, 5 = very positive.', TextInputStyle.Short, true],
    ['practicality', 'Daily workload and frequency', 'Are quests realistic alongside normal duties? What about the daily number/frequency? (Optional)', TextInputStyle.Paragraph, false],
    ['clarity', 'Requirements and evidence', 'Are instructions clear? Are expectations and evidence requirements reasonable? (Optional)', TextInputStyle.Paragraph, false],
    ['keep_change_remove', 'Quest content: keep / change / remove', 'Which parts or quest types are useful, repetitive, forced, unsuitable, or worth changing? (Optional)', TextInputStyle.Paragraph, false],
    ['rewards_and_proposal', 'Rewards and your proposal', 'What reward approach feels fair? Share a concrete change, alternative, or final comment. (Optional)', TextInputStyle.Paragraph, false],
  ];
  modal.addComponents(...fields.map(([id,label,placeholder,style,required]) =>
    new ActionRowBuilder().addComponents(new TextInputBuilder()
      .setCustomId(id).setLabel(label).setPlaceholder(placeholder)
      .setStyle(style).setMinLength(1).setMaxLength(1000).setRequired(required))
  ));
  return modal;
}

async function post(interaction) {
  if (!inStaffServer(interaction)) return interaction.reply({ content: 'Use this command in the Staff Server.', ephemeral: true });
  if (!isAdmin(interaction)) return interaction.reply({ content: 'Only staff administrators can publish the survey.', ephemeral: true });
  const channel = interaction.options.getChannel('channel', true);
  if (!channel?.isTextBased() || !channel.send) return interaction.reply({ content: 'Choose a text channel.', ephemeral: true });
  await channel.send(panel());
  return interaction.reply({ content: 'The Staff Quests feedback survey has been posted in ' + channel.toString() + '.', ephemeral: true, allowedMentions: noMentions });
}

async function submit(interaction) {
  if (!inStaffServer(interaction) || !isStaff(interaction)) return interaction.reply({ content: 'This survey is available to Staff Server staff members only.', ephemeral: true });
  const ratingText = interaction.fields.getTextInputValue('rating').trim();
  if (!/^[1-5]$/.test(ratingText)) return interaction.reply({ content: 'Please enter a rating from 1 to 5.', ephemeral: true });
  const answers = [
    interaction.fields.getTextInputValue('practicality').trim(),
    interaction.fields.getTextInputValue('clarity').trim(),
    interaction.fields.getTextInputValue('keep_change_remove').trim(),
    interaction.fields.getTextInputValue('rewards_and_proposal').trim(),
  ];
  await db.query(`
    INSERT INTO staff_feedback_survey_responses
      (survey_key, guild_id, user_id, rating, practicality, clarity, keep_change_remove, rewards_and_proposal, submitted_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
    ON CONFLICT (survey_key, guild_id, user_id) DO UPDATE SET
      rating=EXCLUDED.rating, practicality=EXCLUDED.practicality, clarity=EXCLUDED.clarity,
      keep_change_remove=EXCLUDED.keep_change_remove, rewards_and_proposal=EXCLUDED.rewards_and_proposal,
      submitted_at=NOW()
  `, [SURVEY_KEY, interaction.guildId, interaction.user.id, Number(ratingText), ...answers]);
  return interaction.reply({ content: 'Thank you. Your feedback has been saved privately. Submit again if you want to update it.', ephemeral: true, allowedMentions: noMentions });
}

async function results(interaction) {
  if (!inStaffServer(interaction) || !isAdmin(interaction)) return interaction.reply({ content: 'Only staff administrators can view survey results in the Staff Server.', ephemeral: true });
  const data = await db.query(`
    SELECT COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE rating=1)::int AS r1,
      COUNT(*) FILTER (WHERE rating=2)::int AS r2,
      COUNT(*) FILTER (WHERE rating=3)::int AS r3,
      COUNT(*) FILTER (WHERE rating=4)::int AS r4,
      COUNT(*) FILTER (WHERE rating=5)::int AS r5,
      ROUND(AVG(rating)::numeric,2) AS average
    FROM staff_feedback_survey_responses WHERE survey_key=$1 AND guild_id=$2
  `, [SURVEY_KEY, interaction.guildId]);
  const summary = data.rows[0];
  const responses = await db.query(`
    SELECT practicality, clarity, keep_change_remove, rewards_and_proposal
    FROM staff_feedback_survey_responses
    WHERE survey_key=$1 AND guild_id=$2 ORDER BY submitted_at DESC LIMIT 5
  `, [SURVEY_KEY, interaction.guildId]);
  const embed = new EmbedBuilder().setColor(0x5865f2).setTitle('Staff Quests • Survey Results')
    .setDescription('**Responses:** ' + summary.total + '\n**Average rating:** ' + (summary.average ?? '—') + '/5\n**Ratings:** 1: ' + summary.r1 + ' · 2: ' + summary.r2 + ' · 3: ' + summary.r3 + ' · 4: ' + summary.r4 + ' · 5: ' + summary.r5)
    .setFooter({ text: 'Written feedback is shown without respondent identities. Latest 5 responses.' });
  for (let i=0;i<responses.rows.length;i++) {
    const row=responses.rows[i];
    const value = '**Workload:** ' + row.practicality + '\n**Clarity:** ' + row.clarity + '\n**Keep/change/remove:** ' + row.keep_change_remove + '\n**Rewards/proposal:** ' + row.rewards_and_proposal;
    embed.addFields({ name: 'Anonymous response ' + (i+1), value: value.slice(0,600), inline: false });
  }
  return interaction.reply({ embeds: [embed], ephemeral: true, allowedMentions: noMentions });
}

async function handle(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'staff_survey_post') return post(interaction);
  if (interaction.isChatInputCommand() && interaction.commandName === 'staff_survey_results') return results(interaction);
  if (interaction.isButton() && interaction.customId === 'staffsurvey:open') {
    if (!inStaffServer(interaction) || !isStaff(interaction)) return interaction.reply({ content: 'This survey is available to Staff Server staff members only.', ephemeral: true });
    return interaction.showModal(makeModal());
  }
  if (interaction.isModalSubmit() && interaction.customId === 'staffsurvey:submit') return submit(interaction);
  return false;
}

module.exports = { commands, migrate, handle };
