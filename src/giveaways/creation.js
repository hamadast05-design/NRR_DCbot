const {
  PermissionFlagsBits, MessageFlags, ContainerBuilder, TextDisplayBuilder,
  SeparatorBuilder, SeparatorSpacingSize, ActionRowBuilder, ButtonBuilder,
  ButtonStyle, ChannelSelectMenuBuilder, ChannelType, RoleSelectMenuBuilder, SectionBuilder,
  MediaGalleryBuilder, MediaGalleryItemBuilder,
  ModalBuilder, TextInputBuilder, TextInputStyle, FileUploadBuilder, LabelBuilder, AttachmentBuilder,
} = require('discord.js');
const db = require('./database');
const engine = require('./engine');
const emojis = require('./emojis');

const PREFIX = 'nrr_giveaway:create:';
const drafts = new Map();
const keyFor = i => i.guildId + ':' + i.user.id;
const emoji = key => ({ id: emojis[key].id, name: emojis[key].name });

function getDraft(i) {
  const key = keyFor(i);
  if (!drafts.has(key)) drafts.set(key, {
    prize: '', duration: '24h', winnerCount: 1, entryMode: 'weighted',
    channelId: null, requiredRoles: [], requiredBoosts: 0,
    dailyMessages: 0, extraEntries: 1, winnerRoleIds: [], imageBuffer: null, imageFilename: null,
    color: '#3c3c3d', announcementTemplate: null, winnerDmTemplate: null,
    page: 'basics',
  });
  return drafts.get(key);
}
function rowButton(id, label, icon, style = ButtonStyle.Secondary) {
  return new ButtonBuilder().setCustomId(PREFIX + id).setLabel(label).setEmoji(emoji(icon)).setStyle(style);
}
function createPanel(d) {
  const panel = new ContainerBuilder().setAccentColor(0x3c3c3d);
  panel.addTextDisplayComponents(new TextDisplayBuilder().setContent('## ✨ Create Giveaway'));
  panel.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    'Configure everything before publishing. Your giveaway will not appear publicly until you press **Publish Giveaway**.'
  ));
  panel.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));
  panel.addActionRowComponents(new ActionRowBuilder().addComponents(
    rowButton('page:basics', 'Basics', 'gift', d.page === 'basics' ? ButtonStyle.Primary : ButtonStyle.Secondary),
    rowButton('page:eligibility', 'Eligibility', 'eligibility', d.page === 'eligibility' ? ButtonStyle.Primary : ButtonStyle.Secondary),
    rowButton('page:rewards', 'Rewards', 'trophy', d.page === 'rewards' ? ButtonStyle.Primary : ButtonStyle.Secondary),
    rowButton('page:appearance', 'Appearance', 'palette', d.page === 'appearance' ? ButtonStyle.Primary : ButtonStyle.Secondary),
  ));
  panel.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small));
  const line = (label, value, id, icon = 'edit') => {
    panel.addSectionComponents(new SectionBuilder()
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('**' + label + '**  ·  ' + value))
      .setButtonAccessory(new ButtonBuilder().setCustomId(PREFIX + id).setEmoji(emoji(icon)).setStyle(ButtonStyle.Secondary)));
  };
  if (d.page === 'basics') {
    line('Prize', d.prize || 'Not set', 'text:prize', 'gift');
    line('Duration', d.duration, 'text:duration', 'clock');
    line('Winner count', String(d.winnerCount), 'text:winners', 'trophy');
    line('Entry mode', d.entryMode, 'text:mode', 'ticket');
    panel.addTextDisplayComponents(new TextDisplayBuilder().setContent('**Announcement channel**  ·  ' + (d.channelId ? '<#' + d.channelId + '>' : 'Not selected')));
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
      new ChannelSelectMenuBuilder().setCustomId(PREFIX + 'channel').setPlaceholder('Select announcement channel')
        .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setMinValues(1).setMaxValues(1)
    ));
  } else if (d.page === 'eligibility') {
    panel.addTextDisplayComponents(new TextDisplayBuilder().setContent('**Required roles**  ·  ' + (d.requiredRoles.length ? d.requiredRoles.map(x => '<@&' + x + '>').join(', ') : 'None')));
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
      new RoleSelectMenuBuilder().setCustomId(PREFIX + 'required_roles').setPlaceholder('Select required roles')
        .setMinValues(0).setMaxValues(10)
    ));
    line('Minimum server boosts', String(d.requiredBoosts), 'text:boosts', 'eligibility');
    line('Daily NRR Main Server messages / 24h', String(d.dailyMessages), 'text:daily', 'message');
    line('Extra entries (weighted mode)', String(d.extraEntries), 'text:extra', 'sliders');
  } else if (d.page === 'rewards') {
    panel.addTextDisplayComponents(new TextDisplayBuilder().setContent('**Winner roles**  ·  ' + (d.winnerRoleIds.length ? d.winnerRoleIds.map(x => '<@&' + x + '>').join(', ') : 'None')));
    panel.addActionRowComponents(new ActionRowBuilder().addComponents(
      new RoleSelectMenuBuilder().setCustomId(PREFIX + 'winner_roles').setPlaceholder('Select winner reward roles')
        .setMinValues(0).setMaxValues(10)
    ));
    line('Giveaway announcement message', d.announcementTemplate ? 'Custom message set' : 'Default message', 'text:announcement', 'message');
    line('Winner DM message', d.winnerDmTemplate ? 'Custom message set' : 'Default message', 'text:winnerdm', 'message');
  } else {
    line('Prize image', d.imageBuffer ? 'Image uploaded' : d.imageUrl ? 'Backup URL set' : 'No image uploaded', 'image', 'palette');
    line('Accent color', d.color, 'text:color', 'palette');
  }
  panel.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));
  panel.addTextDisplayComponents(new TextDisplayBuilder().setContent(
    '**Ready to publish?** ' + (d.prize && d.channelId ? 'Required basics are set.' : 'Set a prize and announcement channel first.') +
    '\n-# Duration: ' + d.duration + ' · Winners: ' + d.winnerCount + ' · Mode: ' + d.entryMode
  ));
  panel.addActionRowComponents(new ActionRowBuilder().addComponents(
    rowButton('publish', 'Publish Giveaway', 'gift', ButtonStyle.Success).setDisabled(!d.prize || !d.channelId),
    rowButton('cancel', 'Cancel', 'back', ButtonStyle.Secondary),
  ));
  panel.addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));
  panel.addTextDisplayComponents(new TextDisplayBuilder().setContent('-# NR:R Community · Giveaway Setup'));
  return panel;
}
async function start(i) { getDraft(i); return i.update({ components: [createPanel(getDraft(i))], flags: MessageFlags.IsComponentsV2 }); }
async function render(i) {
  const d = getDraft(i);
  return i.update({ components: [createPanel(d)], flags: MessageFlags.IsComponentsV2 });
}
async function openTextModal(i, field) {
  const d = getDraft(i);
  const config = {
    prize: ['Prize', 'short', 100, d.prize, true],
    duration: ['Duration (e.g. 30m, 6h, 2d)', 'short', 20, d.duration, true],
    winners: ['Number of winners (1–100)', 'short', 3, String(d.winnerCount), true],
    mode: ['Entry mode: weighted or unique', 'short', 10, d.entryMode, true],
    boosts: ['Minimum server boost count', 'short', 3, String(d.requiredBoosts), true],
    daily: ['Required messages in NRR Main Server / 24h', 'short', 6, String(d.dailyMessages), true],
    extra: ['Extra weighted entries (1–10000)', 'short', 5, String(d.extraEntries), true],
    announcement: ['Announcement text (placeholders supported)', 'paragraph', 1000, d.announcementTemplate || '', false],
    winnerdm: ['Winner DM text', 'paragraph', 1000, d.winnerDmTemplate || '', false],
    color: ['Accent color (#RRGGBB)', 'short', 7, d.color, true],
  }[field];
  if (!config) return i.reply({ content: '❌ Unknown setting.', ephemeral: true });
  const modal = new ModalBuilder().setCustomId(PREFIX + 'submit:' + field).setTitle(('Set ' + config[0]).slice(0,45));
  const input = new TextInputBuilder().setCustomId('value').setLabel(config[0].slice(0,45))
    .setStyle(config[1] === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
    .setMaxLength(config[2]).setRequired(config[4]);
  if (config[3]) input.setValue(String(config[3]).slice(0,config[2]));
  modal.addComponents(new ActionRowBuilder().addComponents(input));
  return i.showModal(modal);
}
async function openImageModal(i) {
  const modal = new ModalBuilder().setCustomId(PREFIX + 'submit:image').setTitle('Upload giveaway image');
  modal.addLabelComponents(new LabelBuilder()
    .setLabel('Prize image')
    .setDescription('Upload an image. If the upload fails, the backup URL below will be used.')
    .setFileUploadComponent(new FileUploadBuilder().setCustomId('image').setMinValues(0).setMaxValues(1).setRequired(false))
  );
  modal.addComponents(new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId('backup_url').setLabel('Backup image URL (optional)')
      .setStyle(TextInputStyle.Short).setPlaceholder('https://example.com/image.png')
      .setMaxLength(1000).setRequired(false)
  ));
  return i.showModal(modal);
}
async function publish(i) {
  const d = getDraft(i);
  const channel = await i.guild.channels.fetch(d.channelId).catch(() => null);
  if (!channel?.isTextBased() || !channel.permissionsFor(i.guild.members.me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
    return i.reply({ content: '❌ I cannot publish in that channel. Select another channel or check my permissions.', ephemeral: true });
  }
  let endsAt;
  try { endsAt = engine.parseDuration(d.duration); }
  catch (e) { return i.reply({ content: '❌ ' + e.message, ephemeral: true }); }
  await i.deferUpdate();
  let giveaway;
  let message;
  try {
    giveaway = await db.createGiveaway({
      guildId: i.guildId, channelId: channel.id, hostId: i.user.id,
      prize: d.prize, winnerCount: d.winnerCount, endsAt, entryMode: d.entryMode,
      createdBy: i.user.id,
      settings: {
        requiredRoles: d.requiredRoles, requiredBoosts: d.requiredBoosts,
        dailyMessages: d.dailyMessages, extraEntries: d.extraEntries,
        winnerRoleIds: d.winnerRoleIds, imageUrl: d.imageUrl || null, color: d.color,
        announcementTemplate: d.announcementTemplate, winnerDmTemplate: d.winnerDmTemplate,
      },
    });
    const publicPanel = new ContainerBuilder().setAccentColor(/^#[0-9a-fA-F]{6}$/.test(d.color || '') ? parseInt(d.color.slice(1), 16) : 0x3c3c3d)
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('## 🎉 GIVEAWAY'))
      .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent((d.announcementTemplate || '**Prize**\n# {prize}\n\n**Host:** {host}\n**Winners:** {winners}\n**Ends:** {ends}\n\nClick below to enter!')
        .replaceAll('{prize}', giveaway.prize).replaceAll('{host}', '<@' + giveaway.host_id + '>')
        .replaceAll('{winners}', String(giveaway.winner_count))
        .replaceAll('{ends}', '<t:' + Math.floor(new Date(giveaway.ends_at).getTime() / 1000) + ':R>')))
      .addActionRowComponents(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('nrr_giveaway:enter:' + giveaway.id).setLabel('Enter Giveaway').setEmoji(emoji('ticket')).setStyle(ButtonStyle.Success)
      ))
      .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('-# NR:R Giveaways'));
    const components = [publicPanel];
    const files = [];
    if (d.imageBuffer && d.imageFilename) {
      components.unshift(new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL('attachment://' + d.imageFilename).setDescription('Giveaway prize image')
      ));
      files.push(new AttachmentBuilder(d.imageBuffer, { name: d.imageFilename }));
    } else if (typeof d.imageUrl === 'string' && /^https:\/\//i.test(d.imageUrl)) {
      components.unshift(new MediaGalleryBuilder().addItems(
        new MediaGalleryItemBuilder().setURL(d.imageUrl).setDescription('Giveaway prize image')
      ));
    }
    message = await channel.send({ components, files, flags: MessageFlags.IsComponentsV2, allowedMentions: { parse: [] } });
    await db.setGiveawayMessage(giveaway.id, message.id);
    if (d.imageBuffer) {
      const hosted = message.attachments.find(file => file.name === d.imageFilename);
      if (!hosted?.url) throw new Error('Discord did not return the uploaded image attachment.');
      const saved = await db.updateGiveaway(giveaway.id, i.guildId, {
        settings: { ...(giveaway.settings || {}), imageUrl: hosted.url },
      });
      if (!saved) throw new Error('The uploaded image URL could not be saved.');
    }
    await db.recordAudit(giveaway.id, i.guildId, i.user.id, 'created', { prize: d.prize, channelId: channel.id });
    drafts.delete(keyFor(i));
    const panel = new ContainerBuilder().setAccentColor(0x3c3c3d)
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('## ✅ Giveaway Published'))
      .addTextDisplayComponents(new TextDisplayBuilder().setContent('Giveaway **#' + giveaway.id + '** is now live in <#' + channel.id + '>.'))
      .addActionRowComponents(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('nrr_giveaway:detail:' + giveaway.id).setLabel('Manage Giveaway').setEmoji(emoji('edit')).setStyle(ButtonStyle.Primary)
      ));
    return i.editReply({ components: [panel], flags: MessageFlags.IsComponentsV2 });
  } catch (error) {
    console.error('[Giveaways] Creation wizard publish failed:', error);
    if (message) await message.delete().catch(() => {});
    if (giveaway) await db.cancelGiveaway(giveaway.id, i.guildId, i.user.id).catch(() => {});
    return i.editReply({ content: '❌ The giveaway could not be published. Check the bot logs for the exact error.', components: [] });
  }
}
async function handleInteraction(i) {
  if (!i.customId?.startsWith(PREFIX)) return false;
  if (!i.inGuild?.() || !i.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    if (i.isRepliable()) await i.reply({ content: '❌ Only server administrators can manage giveaways.', ephemeral: true }).catch(() => {});
    return true;
  }
  if (i.isButton()) {
    const action = i.customId.slice(PREFIX.length);
    if (action === 'start') return start(i);
    if (action.startsWith('page:')) { getDraft(i).page = action.slice(5); return render(i); }
    if (action.startsWith('text:')) return openTextModal(i, action.slice(5));
    if (action === 'image') return openImageModal(i);
    if (action === 'publish') return publish(i);
    if (action === 'cancel') { drafts.delete(keyFor(i)); return i.update({ content: 'Giveaway setup cancelled.', components: [], flags: MessageFlags.Ephemeral }); }
  }
  if (i.isChannelSelectMenu() && i.customId === PREFIX + 'channel') {
    getDraft(i).channelId = i.values[0]; getDraft(i).page = 'basics'; return render(i);
  }
  if (i.isRoleSelectMenu() && i.customId === PREFIX + 'required_roles') {
    getDraft(i).requiredRoles = i.values; getDraft(i).page = 'eligibility'; return render(i);
  }
  if (i.isRoleSelectMenu() && i.customId === PREFIX + 'winner_roles') {
    getDraft(i).winnerRoleIds = i.values; getDraft(i).page = 'rewards'; return render(i);
  }
  if (i.isModalSubmit() && i.customId.startsWith(PREFIX + 'submit:')) {
    const field = i.customId.slice((PREFIX + 'submit:').length);
    const d = getDraft(i);
    if (field === 'image') {
      const attachment = i.fields.getUploadedFiles('image')?.first();
      const backupUrl = i.fields.getTextInputValue('backup_url').trim();
      let validBackupUrl = null;
      if (backupUrl) {
        try { const url = new URL(backupUrl); if (url.protocol !== 'https:') throw new Error(); validBackupUrl = url.toString(); }
        catch { return i.reply({ content: '❌ The backup image URL must be a valid HTTPS URL.', ephemeral: true }); }
      }
      if (!attachment?.url && !validBackupUrl) return i.reply({ content: '❌ Upload an image or provide a backup image URL.', ephemeral: true });
      await i.deferUpdate();
      try {
        d.imageBuffer = null;
        d.imageFilename = null;
        d.imageUrl = validBackupUrl;
        if (attachment?.url) {
          try {
            const response = await fetch(attachment.url);
            if (!response.ok) throw new Error('Discord upload could not be downloaded (' + response.status + ').');
            const contentType = response.headers.get('content-type') || attachment.contentType || '';
            if (!contentType.startsWith('image/')) throw new Error('The uploaded file is not an image.');
            const buffer = Buffer.from(await response.arrayBuffer());
            if (!buffer.length || buffer.length > 20 * 1024 * 1024) throw new Error('The image must be smaller than 20 MB.');
            d.imageBuffer = buffer;
            d.imageFilename = String(attachment.name || 'giveaway-image.png').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 90);
            d.imageUrl = null;
          } catch (uploadError) {
            if (!validBackupUrl) throw uploadError;
            console.warn('[Giveaways] Creation image upload failed; using optional backup URL:', uploadError.message);
          }
        }
        d.page = 'appearance';
        return i.editReply({ components: [createPanel(d)], flags: MessageFlags.IsComponentsV2 });
      } catch (error) {
        console.error('[Giveaways] Creation image upload failed:', error);
        return i.editReply({ content: '❌ Image upload failed: ' + (error.message || 'Unknown error'), components: [] });
      }
    } else {
      const value = i.fields.getTextInputValue('value').trim();
      if (field === 'prize') { if (!value) return i.reply({ content: '❌ Prize is required.', ephemeral: true }); d.prize = value; d.page = 'basics'; }
      else if (field === 'duration') { try { engine.parseDuration(value); d.duration = value; } catch (e) { return i.reply({ content: '❌ ' + e.message, ephemeral: true }); } d.page = 'basics'; }
      else if (field === 'winners') { const n = Number(value); if (!Number.isInteger(n) || n < 1 || n > 100) return i.reply({ content: '❌ Enter a whole number from 1 to 100.', ephemeral: true }); d.winnerCount = n; d.page = 'basics'; }
      else if (field === 'mode') { if (!['weighted','unique'].includes(value.toLowerCase())) return i.reply({ content: '❌ Choose weighted or unique.', ephemeral: true }); d.entryMode = value.toLowerCase(); d.page = 'basics'; }
      else if (field === 'boosts' || field === 'daily' || field === 'extra') { const n = Number(value); const min = field === 'extra' ? 1 : 0; const max = field === 'daily' ? 100000 : field === 'extra' ? 10000 : 100; if (!Number.isInteger(n) || n < min || n > max) return i.reply({ content: '❌ Enter a whole number in the allowed range.', ephemeral: true }); if (field === 'boosts') d.requiredBoosts = n; if (field === 'daily') d.dailyMessages = n; if (field === 'extra') d.extraEntries = n; d.page = 'eligibility'; }
      else if (field === 'announcement') { d.announcementTemplate = value || null; d.page = 'rewards'; }
      else if (field === 'winnerdm') { d.winnerDmTemplate = value || null; d.page = 'rewards'; }
      else if (field === 'color') { if (!/^#[0-9a-fA-F]{6}$/.test(value)) return i.reply({ content: '❌ Use a hex color such as #5865F2.', ephemeral: true }); d.color = value; d.page = 'appearance'; }
    }
    return i.update({ components: [createPanel(d)], flags: MessageFlags.IsComponentsV2 });
  }
  return false;
}
module.exports = { handleInteraction, createPanel };
