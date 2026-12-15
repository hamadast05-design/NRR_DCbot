const { SlashCommandBuilder, ContainerBuilder, TextDisplayBuilder, SeparatorBuilder, SeparatorSpacingSize, MessageFlags } = require('discord.js');
const db = require('./db');
const { config } = require('./config');
const TIME_ZONE = 'Asia/Riyadh';
const CHANNEL_ID = config.inviteLogChannelId;
const caches = new Map();
const queues = new Map();

const commands = [
  new SlashCommandBuilder().setName('invite-info').setDescription('View a member’s invitation statistics.')
    .addUserOption(o => o.setName('user').setDescription('Member to inspect.').setRequired(true)),
  new SlashCommandBuilder().setName('invite-leaderboard').setDescription('View the top NRR inviters.')
    .addStringOption(o => o.setName('period').setDescription('Ranking period.')
      .addChoices({name:'Last 7 days',value:'7d'},{name:'Last 30 days',value:'30d'},{name:'All time',value:'all'})),
  new SlashCommandBuilder().setName('invite-analytics').setDescription('View a concise overview of NRR invite activity.'),
];
function panel(title, lines) {
  const box = new ContainerBuilder().setAccentColor(0x3c3c3d)
    .addTextDisplayComponents(new TextDisplayBuilder().setContent(title))
    .addSeparatorComponents(new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Large));
  for (const line of lines) box.addTextDisplayComponents(new TextDisplayBuilder().setContent(line));
  return {components:[box],flags:MessageFlags.IsComponentsV2,allowedMentions:{parse:[]}};
}
function clean(s) { return String(s || '').replace(/[\r\n\t]/g,' ').slice(0,80); }
function snapshot(invites) {
  const map=new Map();
  for(const invite of invites.values()) map.set(invite.code,{uses:Number(invite.uses||0),inviterId:invite.inviter?.id||null});
  return map;
}
async function getVanity(guild) {
  if(!guild.features?.includes('VANITY_URL')) return null;
  try { const data=await guild.fetchVanityData(); return {code:data.code||guild.vanityURLCode||null,uses:Number(data.uses||0)}; }
  catch(error) { console.warn('[InviteLogger] Vanity lookup failed:',error.message); return null; }
}
async function refresh(guild) {
  const [invites,vanity]=await Promise.all([guild.invites.fetch(),getVanity(guild)]);
  caches.set(guild.id,{invites:snapshot(invites),vanityUses:vanity?.uses??null,ready:true});
}
function serialize(guildId,fn) {
  const prev=queues.get(guildId)||Promise.resolve();
  const next=prev.catch(()=>{}).then(fn); queues.set(guildId,next);
  return next.finally(()=>{if(queues.get(guildId)===next)queues.delete(guildId);});
}
async function findInvite(guild) {
  const before=caches.get(guild.id);
  if(!before?.ready) { await refresh(guild); return {type:'unknown',reason:'cache_not_ready'}; }
  const [invites,vanity]=await Promise.all([guild.invites.fetch(),getVanity(guild)]);
  const after=snapshot(invites), increased=[];
  for(const [code,item] of after) if(item.uses>(before.invites.get(code)?.uses||0)) increased.push({code,...item,increase:item.uses-(before.invites.get(code)?.uses||0)});
  const vanityChanged=Boolean(vanity&&before.vanityUses!==null&&vanity.uses>before.vanityUses);
  caches.set(guild.id,{invites:after,vanityUses:vanity?.uses??before.vanityUses,ready:true});
  if(increased.length===1&&increased[0].increase===1&&!vanityChanged) {
    const item=increased[0];
    return {type:'invite',inviterId:item.inviterId,code:item.code,url:'https://discord.gg/'+item.code,reason:item.inviterId?null:'invite_creator_unavailable'};
  }
  if(increased.length===0&&vanityChanged) {
    const code=vanity.code||guild.vanityURLCode||null;
    return {type:'vanity',code,url:code?'https://discord.gg/'+code:null};
  }
  return {type:'unknown',reason:increased.length>1||vanityChanged?'multiple_invites_changed':increased.length===1?'multiple_uses_since_snapshot':'no_usage_change_detected'};
}
async function logJoin(member,source) {
  const row=(await db.query('INSERT INTO nrr_invite_joins(guild_id,member_id,inviter_id,invite_code,invite_url,attribution) VALUES($1,$2,$3,$4,$5,$6) RETURNING joined_at',
    [member.guild.id,member.id,source.inviterId||null,source.code||null,source.url||null,source.type||'unknown'])).rows[0];
  const channel=await member.client.channels.fetch(CHANNEL_ID).catch(()=>null);
  if(!channel?.isTextBased()||!channel.send) return;
  const inviter=source.inviterId?'<@'+source.inviterId+'>':source.type==='vanity'?'Server vanity URL':'Unknown';
  const link=source.url?'['+clean(source.code)+']('+source.url+')':'Unavailable';
  const stamp=Math.floor(new Date(row.joined_at).getTime()/1000);
  const lines=['**Member:** <@'+member.id+'>','**Inviter:** '+inviter,'**Joined:** <t:'+stamp+':F> · <t:'+stamp+':R>','**Invite:** '+link,'**Attribution:** '+(source.type==='invite'?'Invite link':source.type==='vanity'?'Vanity URL':'Unknown')];
  if(source.reason) lines.push('_Note: '+clean(source.reason)+'._');
  await channel.send(panel('## 📥 NR:R Member Joined',lines)).catch(error=>console.error('[InviteLogger] Log send failed:',error));
}
async function onMemberAdd(member) {
  if(member.guild.id!==config.guildId||!CHANNEL_ID) return;
  return serialize(member.guild.id,async()=>{
    let source;
    try { source=await findInvite(member.guild); }
    catch(error) { console.error('[InviteLogger] Invite attribution failed:',error); source={type:'unknown',reason:'invite_fetch_failed'}; await refresh(member.guild).catch(()=>{}); }
    await logJoin(member,source);
  });
}
async function onMemberRemove(member) {
  if(member.guild.id!==config.guildId) return;
  await db.query('UPDATE nrr_invite_joins SET left_at=NOW() WHERE id=(SELECT id FROM nrr_invite_joins WHERE guild_id=$1 AND member_id=$2 AND left_at IS NULL ORDER BY joined_at DESC LIMIT 1)',[member.guild.id,member.id])
    .catch(error=>console.error('[InviteLogger] Departure tracking failed:',error));
}
async function migrate() {
  await db.query(
    "CREATE TABLE IF NOT EXISTS nrr_invite_joins(id BIGSERIAL PRIMARY KEY,guild_id TEXT NOT NULL,member_id TEXT NOT NULL,inviter_id TEXT,invite_code TEXT,invite_url TEXT,attribution TEXT NOT NULL DEFAULT 'unknown' CHECK(attribution IN ('invite','vanity','unknown')),joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),left_at TIMESTAMPTZ);"+
    'CREATE INDEX IF NOT EXISTS idx_nrr_invite_joined ON nrr_invite_joins(guild_id,joined_at DESC);'+
    'CREATE INDEX IF NOT EXISTS idx_nrr_invite_inviter ON nrr_invite_joins(guild_id,inviter_id,joined_at DESC);'+
    'CREATE INDEX IF NOT EXISTS idx_nrr_invite_member ON nrr_invite_joins(guild_id,member_id) WHERE left_at IS NULL;'+
    'CREATE TABLE IF NOT EXISTS nrr_invite_weekly_reports(week_key TEXT PRIMARY KEY,sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),channel_id TEXT NOT NULL,message_id TEXT)'
  );
}
async function inviteInfo(i) {
  const user=i.options.getUser('user',true); await i.deferReply();
  const r=await db.query('SELECT COUNT(*)::int total,COUNT(*) FILTER(WHERE left_at IS NULL)::int active,COUNT(*) FILTER(WHERE left_at IS NOT NULL)::int departed FROM nrr_invite_joins WHERE guild_id=$1 AND inviter_id=$2',[i.guildId,user.id]);
  const best=await db.query('SELECT invite_code,invite_url,COUNT(*)::int uses FROM nrr_invite_joins WHERE guild_id=$1 AND inviter_id=$2 AND invite_code IS NOT NULL GROUP BY invite_code,invite_url ORDER BY COUNT(*) DESC LIMIT 1',[i.guildId,user.id]);
  const row=r.rows[0],link=best.rows[0];
  return i.editReply(panel('## 🔎 Invite Profile',['**Inviter:** <@'+user.id+'>','**Total invites:** **'+row.total+'**','**Still in NRR:** **'+row.active+'**','**Departed:** **'+row.departed+'**','**Retention:** **'+(row.total?Math.round(row.active/row.total*100):0)+'%**','**Most-used link:** '+(link?'['+clean(link.invite_code)+']('+link.invite_url+') · '+link.uses+' joins':'No invite history')]));
}
async function inviteLeaderboard(i) {
  const p=i.options.getString('period')||'all';
  const condition=p==='7d'?"AND joined_at>=NOW()-INTERVAL '7 days'":p==='30d'?"AND joined_at>=NOW()-INTERVAL '30 days'":'';
  const r=await db.query('SELECT inviter_id,COUNT(*)::int total,COUNT(*) FILTER(WHERE left_at IS NULL)::int active,COUNT(*) FILTER(WHERE left_at IS NOT NULL)::int departed FROM nrr_invite_joins WHERE guild_id=$1 AND inviter_id IS NOT NULL '+condition+' GROUP BY inviter_id ORDER BY COUNT(*) DESC LIMIT 15',[i.guildId]);
  const title=p==='7d'?'Last 7 Days':p==='30d'?'Last 30 Days':'All Time';
  const lines=r.rows.length?r.rows.map((x,n)=>(['🥇','🥈','🥉'][n]||'**'+(n+1)+'.**')+' <@'+x.inviter_id+'> — **'+x.total+'** joins · '+x.active+' active · '+x.departed+' left'):['_No attributed invitations recorded for this period._'];
  return i.reply(panel('## 🏆 NR:R Invite Leaderboard · '+title,lines));
}
async function inviteAnalytics(i) {
  const r=await db.query("SELECT COUNT(*)::int joins,COUNT(*) FILTER(WHERE left_at IS NULL)::int active,COUNT(*) FILTER(WHERE left_at IS NOT NULL)::int departed,COUNT(*) FILTER(WHERE inviter_id IS NULL)::int unknown,COUNT(*) FILTER(WHERE joined_at>=NOW()-INTERVAL '7 days')::int joins7,COUNT(*) FILTER(WHERE left_at>=NOW()-INTERVAL '7 days')::int leaves7 FROM nrr_invite_joins WHERE guild_id=$1",[i.guildId]);
  const top=await db.query('SELECT inviter_id,COUNT(*)::int total FROM nrr_invite_joins WHERE guild_id=$1 AND inviter_id IS NOT NULL GROUP BY inviter_id ORDER BY COUNT(*) DESC LIMIT 1',[i.guildId]);
  const x=r.rows[0],net=x.joins7-x.leaves7;
  return i.reply(panel('## 📊 NR:R Invite Overview',['**Recorded joins:** **'+x.joins+'**','**Still in NRR:** **'+x.active+'**','**Departed:** **'+x.departed+'**','**Unattributed:** **'+x.unknown+'**','**Last 7 days:** **'+x.joins7+'** joins · **'+x.leaves7+'** departures · **'+(net>=0?'+':'')+net+'** net','**Top inviter:** '+(top.rows[0]?'<@'+top.rows[0].inviter_id+'> · **'+top.rows[0].total+'** joins':'No attributed invitations')]));
}
async function weeklyReport(client) {
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:TIME_ZONE,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).reduce((o,p)=>(o[p.type]=p.value,o),{});
  const key=parts.year+'-'+parts.month+'-'+parts.day;
  const sent=await db.query('SELECT 1 FROM nrr_invite_weekly_reports WHERE week_key=$1',[key]); if(sent.rowCount) return;
  const [stats,top,best]=await Promise.all([
    db.query("SELECT COUNT(*) FILTER(WHERE joined_at>=NOW()-INTERVAL '7 days')::int joins,COUNT(*) FILTER(WHERE left_at>=NOW()-INTERVAL '7 days')::int leaves,COUNT(*) FILTER(WHERE joined_at>=NOW()-INTERVAL '7 days' AND inviter_id IS NULL)::int unknown FROM nrr_invite_joins WHERE guild_id=$1",[config.guildId]),
    db.query("SELECT inviter_id,COUNT(*)::int total FROM nrr_invite_joins WHERE guild_id=$1 AND joined_at>=NOW()-INTERVAL '7 days' AND inviter_id IS NOT NULL GROUP BY inviter_id ORDER BY COUNT(*) DESC LIMIT 1",[config.guildId]),
    db.query("SELECT invite_code,invite_url,COUNT(*)::int total FROM nrr_invite_joins WHERE guild_id=$1 AND joined_at>=NOW()-INTERVAL '7 days' AND invite_code IS NOT NULL GROUP BY invite_code,invite_url ORDER BY COUNT(*) DESC LIMIT 1",[config.guildId])
  ]);
  const channel=await client.channels.fetch(CHANNEL_ID).catch(()=>null); if(!channel?.isTextBased()||!channel.send)return;
  const x=stats.rows[0],net=x.joins-x.leaves,t=top.rows[0],b=best.rows[0];
  const msg=await channel.send(panel('## 🌟 NR:R Weekly Growth Report',['**New members:** **'+x.joins+'**','**Departures:** **'+x.leaves+'**','**Net growth:** **'+(net>=0?'+':'')+net+'**','**Unattributed joins:** **'+x.unknown+'**','**Top inviter:** '+(t?'<@'+t.inviter_id+'> · **'+t.total+'** joins':'No attributed invitations'),'**Most-used invite:** '+(b?'['+clean(b.invite_code)+']('+b.invite_url+') · **'+b.total+'** joins':'No invite links recorded'),'_Reporting window: previous 7 days · Saudi Arabia time._']));
  await db.query('INSERT INTO nrr_invite_weekly_reports(week_key,channel_id,message_id) VALUES($1,$2,$3) ON CONFLICT(week_key) DO NOTHING',[key,channel.id,msg.id]);
}
function startScheduler(client) {
  const check=async()=>{const p=new Intl.DateTimeFormat('en-US',{timeZone:TIME_ZONE,weekday:'short',hour:'2-digit',hourCycle:'h23'}).formatToParts(new Date()).reduce((o,x)=>(o[x.type]=x.value,o),{});if(p.weekday==='Mon'&&Number(p.hour)>=12)await weeklyReport(client);};
  check().catch(e=>console.error('[InviteLogger] Weekly check failed:',e));
  setInterval(()=>check().catch(e=>console.error('[InviteLogger] Weekly scheduler failed:',e)),60000);
}
async function initialize(client) {
  if(!CHANNEL_ID){console.warn('[InviteLogger] Invite log channel not configured.');return;}
  const guild=client.guilds.cache.get(config.guildId)||await client.guilds.fetch(config.guildId).catch(()=>null);
  if(!guild){console.warn('[InviteLogger] NRR guild unavailable.');return;}
  try{await refresh(guild);console.log('[InviteLogger] Invite cache initialized.');}
  catch(e){console.error('[InviteLogger] Could not fetch invites; bot needs Manage Guild permission:',e);}
  startScheduler(client);
}
async function handleCommand(i) {
  if(!i.guild||i.guildId!==config.guildId)return i.reply({content:'This command is only available in NR:R.',ephemeral:true});
  if(i.commandName==='invite-info')return inviteInfo(i);
  if(i.commandName==='invite-leaderboard')return inviteLeaderboard(i);
  if(i.commandName==='invite-analytics')return inviteAnalytics(i);
  return false;
}
module.exports={commands,migrate,initialize,onMemberAdd,onMemberRemove,handleCommand};
