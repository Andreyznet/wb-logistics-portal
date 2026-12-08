import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync} from 'node:zlib';
export function createResponseArchive({db,transaction,fail}){
 db.exec(`CREATE TABLE IF NOT EXISTS wb_response_bodies(hash TEXT PRIMARY KEY,body BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS wb_responses(id INTEGER PRIMARY KEY,request_id TEXT NOT NULL,created_at TEXT NOT NULL,method TEXT NOT NULL,url TEXT NOT NULL,http_status INTEGER NOT NULL,content_type TEXT NOT NULL,body_hash TEXT NOT NULL REFERENCES wb_response_bodies(hash));
 CREATE INDEX IF NOT EXISTS wb_responses_time ON wb_responses(created_at,id);`);
 if(!db.prepare('PRAGMA table_info(wb_response_bodies)').all().some(column=>column.name==='body_ok'))db.exec('ALTER TABLE wb_response_bodies ADD COLUMN body_ok INTEGER');
 db.exec(`CREATE INDEX IF NOT EXISTS wb_responses_body_hash ON wb_responses(body_hash);
 CREATE INDEX IF NOT EXISTS wb_bodies_health ON wb_response_bodies(body_ok,hash);`);
 const bodyIsHealthy=payload=>payload.format==='json'&&!payload.bodyError&&payload.response!=null&&!payload.response.error&&payload.response.success!==false;
 let cleanupTimer=null,closed=false;
 const requireAdmin=actor=>{if(actor?.role!=='super_admin')fail(403,'Ответы WB доступны только администратору.');};
 function recordWbResponse(input,token=''){
  const scrub=v=>typeof v==='string'?(token?v.replaceAll(token,'[скрыто]'):v).replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,'[скрыто]'):Array.isArray(v)?v.map(scrub):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,value])=>[k,/^(authorization|access_token|refresh_token|token)$/i.test(k)?'[скрыто]':scrub(value)])):v;
  let payload;try{payload={format:'json',response:scrub(JSON.parse(input.text))};}catch{payload={format:'text',rawText:scrub(input.text??''),...(input.bodyError?{bodyError:input.bodyError}:{})};}
  if(input.bodyError)payload.bodyError=input.bodyError;
  const text=JSON.stringify(payload),hash=createHash('sha256').update(text).digest('hex'),compressed=gzipSync(text);
  return transaction(()=>{db.prepare('INSERT INTO wb_response_bodies(hash,body,body_ok) VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET body_ok=excluded.body_ok WHERE body_ok IS NULL').run(hash,compressed,Number(bodyIsHealthy(payload)));return Number(db.prepare('INSERT INTO wb_responses(request_id,created_at,method,url,http_status,content_type,body_hash) VALUES(?,?,?,?,?,?,?)').run(input.requestId,input.at,input.method,scrub(input.url),input.httpStatus,input.contentType||'',hash).lastInsertRowid);});
 }
 function decode(row){return {id:row.id,requestId:row.request_id,receivedAt:row.created_at,method:row.method,url:row.url,httpStatus:row.http_status,contentType:row.content_type,...JSON.parse(gunzipSync(row.body).toString('utf8'))};}
 function getWbResponse(id,actor){requireAdmin(actor);const row=db.prepare('SELECT r.*,b.body FROM wb_responses r JOIN wb_response_bodies b ON b.hash=r.body_hash WHERE r.id=?').get(id);if(!row)fail(404,'Ответ WB не найден или срок хранения истёк.');return decode(row);}
 function wbResponseExport(input,actor){
  requireAdmin(actor);const clauses=['r.id<=?'],args=[db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM wb_responses').get().id];
  for(const [key,op]of [['from','>='],['to','<=']])if(input[key]){if(typeof input[key]!=='string'||!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d\d:\d\d)$/.test(input[key])||!Number.isFinite(Date.parse(input[key])))fail(400,'Некорректная дата архива.');clauses.push('r.created_at'+op+'?');args.push(new Date(input[key]).toISOString());}
  if(input.from&&input.to&&Date.parse(input.from)>Date.parse(input.to))fail(400,'Начало периода позже окончания.');
  return function*(){let after=0;while(true){const rows=db.prepare('SELECT r.*,b.body FROM wb_responses r JOIN wb_response_bodies b ON b.hash=r.body_hash WHERE '+clauses.join(' AND ')+' AND r.id>? ORDER BY r.id LIMIT 100').all(...args,after);if(!rows.length)return;for(const row of rows){after=row.id;yield decode(row);}}};
 }
 function cleanupWbResponses(now){
  if(closed)return;
  if(cleanupTimer){clearTimeout(cleanupTimer);cleanupTimer=null;}
  // Migrate old compressed bodies gradually; never unpack the entire archive at startup.
  const legacy=db.prepare('SELECT hash,body FROM wb_response_bodies WHERE body_ok IS NULL LIMIT 8').all();
  const cutoff7=new Date(now-7*86400000).toISOString(),cutoff30=new Date(now-30*86400000).toISOString();
  let removed=0;
  db.exec('SAVEPOINT response_archive_cleanup');
  try{
   for(const row of legacy){let healthy=false;try{healthy=bodyIsHealthy(JSON.parse(gunzipSync(row.body).toString('utf8')));}catch{}db.prepare('UPDATE wb_response_bodies SET body_ok=? WHERE hash=?').run(Number(healthy),row.hash);}
   const expired=db.prepare(`SELECT id,body_hash FROM wb_responses r WHERE created_at<? AND (created_at<? OR
    (http_status BETWEEN 200 AND 299 AND EXISTS
     (SELECT 1 FROM wb_response_bodies b WHERE b.hash=r.body_hash AND b.body_ok=1)))
    ORDER BY created_at,id LIMIT 500`).all(cutoff7,cutoff30);
   removed=expired.length;
   const remove=db.prepare('DELETE FROM wb_responses WHERE id=?');
   for(const row of expired)remove.run(row.id);
   const removeBody=db.prepare('DELETE FROM wb_response_bodies WHERE hash=? AND NOT EXISTS(SELECT 1 FROM wb_responses WHERE body_hash=?)');
   for(const hash of new Set(expired.map(row=>row.body_hash)))removeBody.run(hash,hash);
   db.exec('RELEASE response_archive_cleanup');
  }catch(error){db.exec('ROLLBACK TO response_archive_cleanup; RELEASE response_archive_cleanup');throw error;}
  if(legacy.length===8||removed===500){
   cleanupTimer=setTimeout(()=>{cleanupTimer=null;try{cleanupWbResponses(now);}catch(error){console.error(JSON.stringify({type:'response_cleanup_failed',code:error.code||null,message:'Не удалось очистить архив ответов WB.'}));}},100);
   cleanupTimer.unref?.();
  }
 }
 function closeResponseArchive(){closed=true;if(cleanupTimer)clearTimeout(cleanupTimer);cleanupTimer=null;}
 return {recordWbResponse,getWbResponse,wbResponseExport,cleanupWbResponses,closeResponseArchive};
}
