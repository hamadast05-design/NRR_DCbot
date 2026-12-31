'use strict';
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const VERIFIED_ROLE_ID = '1422995711359848602';
function isWithinWindow(timestamp) {
 const n=Number(timestamp); return Number.isFinite(n)&&n>=Date.UTC(2026,0,1)&&n<Date.UTC(2027,0,1);
}
function isPublicTextChannel(channel,guild) {
 return Boolean(channel&&guild&&channel.guildId===guild.id&&
  [ChannelType.GuildText,ChannelType.GuildAnnouncement].includes(channel.type)&&
  channel.permissionsFor(VERIFIED_ROLE_ID)?.has(PermissionFlagsBits.ViewChannel));
}
function serializeMessage(message) {
 if(!message?.id||!message.guild||!message.channel||!message.author||message.author.bot||message.webhookId||!isWithinWindow(message.createdTimestamp)) return null;
 const content=String(message.content||'').slice(0,4000), attachmentCount=Number(message.attachments?.size||0);
 if(!content.trim()&&!attachmentCount) return null;
 return {message_id:String(message.id),guild_id:String(message.guildId||message.guild.id),
  channel_id:String(message.channelId||message.channel.id),channel_name:String(message.channel.name||'unknown').slice(0,100),
  author_id:String(message.author.id),author_name:String(message.member?.displayName||message.author.globalName||message.author.username||'Unknown').slice(0,100),
  content,reply_to_message_id:message.reference?.messageId?String(message.reference.messageId):null,
  attachment_count:attachmentCount,message_url:String(message.url||''),
  created_at:new Date(Number(message.createdTimestamp)).toISOString(),
  edited_at:message.editedTimestamp?new Date(message.editedTimestamp).toISOString():null};
}
const CSV_COLUMNS=['message_id','created_at','channel_id','channel_name','author_id','author_name','content','reply_to_message_id','attachment_count','message_url'];
function csvCell(v){const value=v==null?'':String(v);const needsQuotes=value.includes(',')||value.includes('"')||value.includes(String.fromCharCode(13))||value.includes(String.fromCharCode(10));return needsQuotes?'"'+value.replace(/"/g,'""')+'"':value;}
function toCsv(rows){return [CSV_COLUMNS.join(','),...rows.map(r=>CSV_COLUMNS.map(k=>csvCell(r[k])).join(','))].join(String.fromCharCode(13,10));}
module.exports={isWithinWindow,isPublicTextChannel,serializeMessage,toCsv,csvCell};
