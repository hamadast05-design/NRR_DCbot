'use strict';
const db=require('../db');
async function migrate(){await db.query(
 'CREATE TABLE IF NOT EXISTS nrr_recap_2026_scan_lock (id SMALLINT PRIMARY KEY CHECK (id=1), token TEXT, lease_until TIMESTAMPTZ);'+
 'INSERT INTO nrr_recap_2026_scan_lock(id,token,lease_until) VALUES(1,NULL,NOW()) ON CONFLICT(id) DO NOTHING;'+
 'CREATE TABLE IF NOT EXISTS nrr_recap_2026_messages (message_id TEXT PRIMARY KEY,guild_id TEXT NOT NULL,channel_id TEXT NOT NULL,channel_name TEXT NOT NULL,author_id TEXT NOT NULL,author_name TEXT NOT NULL,content TEXT NOT NULL DEFAULT \'\',reply_to_message_id TEXT,attachment_count INTEGER NOT NULL DEFAULT 0,message_url TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL,edited_at TIMESTAMPTZ,collected_at TIMESTAMPTZ NOT NULL DEFAULT NOW());'+
 'CREATE INDEX IF NOT EXISTS idx_nrr_recap_2026_date ON nrr_recap_2026_messages(guild_id,created_at,message_id);'+
 'CREATE TABLE IF NOT EXISTS nrr_recap_2026_selected_channels (guild_id TEXT NOT NULL,channel_id TEXT NOT NULL,channel_name TEXT NOT NULL,selected_by TEXT NOT NULL,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),PRIMARY KEY(guild_id,channel_id));'+
 'CREATE TABLE IF NOT EXISTS nrr_recap_2026_progress (guild_id TEXT NOT NULL,channel_id TEXT NOT NULL,channel_name TEXT NOT NULL,status TEXT NOT NULL DEFAULT \'pending\',cursor_id TEXT,scanned_count BIGINT NOT NULL DEFAULT 0,stored_count BIGINT NOT NULL DEFAULT 0,started_by TEXT,last_error TEXT,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),completed_at TIMESTAMPTZ,PRIMARY KEY(guild_id,channel_id));'
);}
async function getSelected(g){const r=await db.query('SELECT channel_id,channel_name FROM nrr_recap_2026_selected_channels WHERE guild_id=$1 ORDER BY channel_name',[g]);return r.rows;}
async function saveSelected(g,channels,u){
 const uniqueChannels=[...new Map(channels.map(c=>[c.id,c])).values()];
 const payload=uniqueChannels.map(c=>({channel_id:c.id,channel_name:c.name}));
 await db.withTransaction(async client=>{
  await client.query('DELETE FROM nrr_recap_2026_selected_channels WHERE guild_id=$1',[g]);
  if(payload.length){
   await client.query('INSERT INTO nrr_recap_2026_selected_channels(guild_id,channel_id,channel_name,selected_by) SELECT $1,x.channel_id,x.channel_name,$3 FROM jsonb_to_recordset($2::jsonb) AS x(channel_id TEXT,channel_name TEXT)',[g,JSON.stringify(payload),u]);
  }
 });
}
async function acquireScanLease(token){const r=await db.query(`UPDATE nrr_recap_2026_scan_lock SET token=$1,lease_until=NOW()+INTERVAL '90 seconds' WHERE id=1 AND (token IS NULL OR lease_until < NOW()) RETURNING token`,[token]);return r.rowCount===1;}
async function renewScanLease(token){const r=await db.query(`UPDATE nrr_recap_2026_scan_lock SET lease_until=NOW()+INTERVAL '90 seconds' WHERE id=1 AND token=$1 RETURNING token`,[token]);return r.rowCount===1;}
async function releaseScanLease(token){await db.query('UPDATE nrr_recap_2026_scan_lock SET token=NULL,lease_until=NOW() WHERE id=1 AND token=$1',[token]);}
async function getChannelProgress(g,c){const r=await db.query('SELECT * FROM nrr_recap_2026_progress WHERE guild_id=$1 AND channel_id=$2',[g,c]);return r.rows[0]||null;}
async function setChannelStatus(g,c,n,s,u,e=null){await db.query('INSERT INTO nrr_recap_2026_progress(guild_id,channel_id,channel_name,status,started_by,last_error,updated_at,completed_at) VALUES($1,$2,$3,$4,$5,$6,NOW(),CASE WHEN $4=\'completed\' THEN NOW() ELSE NULL END) ON CONFLICT(guild_id,channel_id) DO UPDATE SET channel_name=EXCLUDED.channel_name,status=EXCLUDED.status,started_by=COALESCE(EXCLUDED.started_by,nrr_recap_2026_progress.started_by),last_error=EXCLUDED.last_error,updated_at=NOW(),completed_at=CASE WHEN EXCLUDED.status=\'completed\' THEN NOW() ELSE NULL END',[g,c,n,s,u,e]);}
async function storePage(g,c,n,rows,cursor,scanned,status,user){
 const sql='WITH incoming AS (SELECT * FROM jsonb_to_recordset($4::jsonb) AS x(message_id TEXT,guild_id TEXT,channel_id TEXT,channel_name TEXT,author_id TEXT,author_name TEXT,content TEXT,reply_to_message_id TEXT,attachment_count INTEGER,message_url TEXT,created_at TIMESTAMPTZ,edited_at TIMESTAMPTZ)), inserted AS (INSERT INTO nrr_recap_2026_messages(message_id,guild_id,channel_id,channel_name,author_id,author_name,content,reply_to_message_id,attachment_count,message_url,created_at,edited_at) SELECT message_id,guild_id,channel_id,channel_name,author_id,author_name,content,reply_to_message_id,attachment_count,message_url,created_at,edited_at FROM incoming ON CONFLICT(message_id) DO NOTHING RETURNING message_id) INSERT INTO nrr_recap_2026_progress(guild_id,channel_id,channel_name,cursor_id,scanned_count,stored_count,status,started_by,updated_at,completed_at) VALUES($1,$2,$3,$5,$6,(SELECT COUNT(*) FROM inserted),$7,$8,NOW(),CASE WHEN $7=\'completed\' THEN NOW() ELSE NULL END) ON CONFLICT(guild_id,channel_id) DO UPDATE SET channel_name=EXCLUDED.channel_name,cursor_id=EXCLUDED.cursor_id,scanned_count=nrr_recap_2026_progress.scanned_count+EXCLUDED.scanned_count,stored_count=nrr_recap_2026_progress.stored_count+EXCLUDED.stored_count,status=EXCLUDED.status,started_by=COALESCE(EXCLUDED.started_by,nrr_recap_2026_progress.started_by),last_error=NULL,updated_at=NOW(),completed_at=CASE WHEN EXCLUDED.status=\'completed\' THEN NOW() ELSE NULL END RETURNING stored_count';
 const r=await db.query(sql,[g,c,n,JSON.stringify(rows),cursor,scanned,status,user]);return Number(r.rows[0]?.stored_count||0);
}
async function getProgress(g){const r=await db.query('SELECT s.channel_id,s.channel_name,p.status,p.scanned_count,p.stored_count,p.last_error FROM nrr_recap_2026_selected_channels s LEFT JOIN nrr_recap_2026_progress p ON p.guild_id=s.guild_id AND p.channel_id=s.channel_id WHERE s.guild_id=$1 ORDER BY s.channel_name',[g]);return r.rows;}
async function countMessages(g,m,snapshotAt){
 const p=[g,snapshotAt];let where='';
 if(m){p.push(new Date(Date.UTC(2026,m-1,1)).toISOString(),new Date(Date.UTC(2026,m,1)).toISOString());where=' AND created_at >= $3 AND created_at < $4';}
 const r=await db.query('SELECT COUNT(*)::BIGINT AS count FROM nrr_recap_2026_messages WHERE guild_id=$1 AND collected_at <= $2'+where,p);
 return Number(r.rows[0]?.count||0);
}
async function getMessagesPage(g,m,cursor=null,limit=1000,snapshotAt=new Date().toISOString()){
 const p=[g,snapshotAt];let where='';
 if(m){p.push(new Date(Date.UTC(2026,m-1,1)).toISOString(),new Date(Date.UTC(2026,m,1)).toISOString());where+=' AND created_at >= $3 AND created_at < $4';}
 if(cursor){p.push(cursor.createdAt,cursor.messageId);where+=' AND (created_at,message_id) > (
async function deleteMessage(g,m){await db.query('DELETE FROM nrr_recap_2026_messages WHERE guild_id=$1 AND message_id=$2',[g,m]);}
async function updateMessage(x){await db.query('UPDATE nrr_recap_2026_messages SET channel_name=$4,author_name=$6,content=$7,reply_to_message_id=$8,attachment_count=$9,message_url=$10,edited_at=$11 WHERE message_id=$1 AND guild_id=$2 AND channel_id=$3 AND author_id=$5',[x.message_id,x.guild_id,x.channel_id,x.channel_name,x.author_id,x.author_name,x.content,x.reply_to_message_id,x.attachment_count,x.message_url,x.edited_at]);}
module.exports={migrate,acquireScanLease,renewScanLease,releaseScanLease,getSelected,saveSelected,getChannelProgress,setChannelStatus,storePage,getProgress,countMessages,getMessagesPage,deleteMessage,updateMessage};
+(p.length-1)+'::timestamptz,
async function deleteMessage(g,m){await db.query('DELETE FROM nrr_recap_2026_messages WHERE guild_id=$1 AND message_id=$2',[g,m]);}
async function updateMessage(x){await db.query('UPDATE nrr_recap_2026_messages SET channel_name=$4,author_name=$6,content=$7,reply_to_message_id=$8,attachment_count=$9,message_url=$10,edited_at=$11 WHERE message_id=$1 AND guild_id=$2 AND channel_id=$3 AND author_id=$5',[x.message_id,x.guild_id,x.channel_id,x.channel_name,x.author_id,x.author_name,x.content,x.reply_to_message_id,x.attachment_count,x.message_url,x.edited_at]);}
module.exports={migrate,acquireScanLease,renewScanLease,releaseScanLease,getSelected,saveSelected,getChannelProgress,setChannelStatus,storePage,getProgress,getMessages,deleteMessage,updateMessage};
+p.length+'::text)';}
 p.push(limit);
 const r=await db.query('SELECT message_id,guild_id,channel_id,channel_name,author_id,author_name,content,reply_to_message_id,attachment_count,message_url,created_at,edited_at FROM nrr_recap_2026_messages WHERE guild_id=$1 AND collected_at <= $2'+where+' ORDER BY created_at,message_id LIMIT 
async function deleteMessage(g,m){await db.query('DELETE FROM nrr_recap_2026_messages WHERE guild_id=$1 AND message_id=$2',[g,m]);}
async function updateMessage(x){await db.query('UPDATE nrr_recap_2026_messages SET channel_name=$4,author_name=$6,content=$7,reply_to_message_id=$8,attachment_count=$9,message_url=$10,edited_at=$11 WHERE message_id=$1 AND guild_id=$2 AND channel_id=$3 AND author_id=$5',[x.message_id,x.guild_id,x.channel_id,x.channel_name,x.author_id,x.author_name,x.content,x.reply_to_message_id,x.attachment_count,x.message_url,x.edited_at]);}
module.exports={migrate,acquireScanLease,renewScanLease,releaseScanLease,getSelected,saveSelected,getChannelProgress,setChannelStatus,storePage,getProgress,getMessages,deleteMessage,updateMessage};
+p.length,p);
 return r.rows;
}
async function deleteMessage(g,m){await db.query('DELETE FROM nrr_recap_2026_messages WHERE guild_id=$1 AND message_id=$2',[g,m]);}
async function updateMessage(x){await db.query('UPDATE nrr_recap_2026_messages SET channel_name=$4,author_name=$6,content=$7,reply_to_message_id=$8,attachment_count=$9,message_url=$10,edited_at=$11 WHERE message_id=$1 AND guild_id=$2 AND channel_id=$3 AND author_id=$5',[x.message_id,x.guild_id,x.channel_id,x.channel_name,x.author_id,x.author_name,x.content,x.reply_to_message_id,x.attachment_count,x.message_url,x.edited_at]);}
module.exports={migrate,acquireScanLease,renewScanLease,releaseScanLease,getSelected,saveSelected,getChannelProgress,setChannelStatus,storePage,getProgress,getMessages,deleteMessage,updateMessage};
