// Deadlines live on the server: closing a browser never cancels a scheduled retry.
export function createAcceptanceRetries({db,transaction,fail,audit,botConfig}){
 db.exec(`CREATE TABLE IF NOT EXISTS acceptance_retries(id INTEGER PRIMARY KEY,plan_id INTEGER NOT NULL,round INTEGER NOT NULL,due_at INTEGER NOT NULL,state TEXT NOT NULL,candidate TEXT NOT NULL);`);
 if(!db.prepare('PRAGMA table_info(acceptance_retries)').all().some(c=>c.name==='max_attempts'))db.exec('ALTER TABLE acceptance_retries ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3');
 const job=id=>db.prepare('SELECT * FROM acceptance_retries WHERE id=?').get(id);
 function closeAlerts(id){
  const rows=db.prepare("SELECT id,user_id FROM acceptance_alerts WHERE ack_at IS NULL AND json_extract(payload,'$.id')=? AND json_extract(payload,'$.acceptanceError')=1").all(id);
  db.prepare("UPDATE acceptance_alerts SET ack_at=? WHERE ack_at IS NULL AND json_extract(payload,'$.id')=? AND json_extract(payload,'$.acceptanceError')=1").run(new Date().toISOString(),id);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fcm_outbox'").get())for(const row of rows)db.prepare("INSERT OR IGNORE INTO fcm_outbox(device_id,event_key,kind,created_at) SELECT id,?,'alert_ack',? FROM mobile_devices WHERE user_id=? AND push_token IS NOT NULL AND push_enabled=1 AND revoked_at IS NULL AND expires_at>?").run('retry-close:'+row.id,Date.now(),row.user_id,Date.now());
 }
 function pause(planId,now){db.prepare("UPDATE requests SET status='paused',version=version+1,updated_at=? WHERE id=? AND status='waiting'").run(new Date(now).toISOString(),planId);}
 function acceptanceFailed(candidate,planId,now=Date.now(),retryDelay=30000){
  const old=job(candidate.id);if(old&&['cancelled','exhausted','success'].includes(old.state))return old;
  const maxAttempts=old?.max_attempts??botConfig().acceptanceMaxAttempts??5;
  const round=(old?.round||0)+1,state=round>=maxAttempts?'exhausted':'waiting',due=now+Math.max(30000,retryDelay);
  closeAlerts(candidate.id);
  db.prepare('INSERT INTO acceptance_retries(id,plan_id,round,due_at,state,candidate,max_attempts) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET round=excluded.round,due_at=excluded.due_at,state=excluded.state,candidate=excluded.candidate').run(candidate.id,planId,round,due,state,JSON.stringify(candidate),maxAttempts);
  if(state==='exhausted')pause(planId,now);
  return job(candidate.id);
 }
 function acceptanceSucceeded(id){closeAlerts(id);db.prepare("UPDATE acceptance_retries SET state='success' WHERE id=?").run(id);}
 function acceptanceRetryAction(alertId,action,actor){
  if(!actor?.id)fail(401,'Войдите в аккаунт.');if(!['cancel','retry'].includes(action))fail(400,'Неизвестное действие.');
  return transaction(()=>{
   const alert=db.prepare('SELECT payload FROM acceptance_alerts WHERE id=? AND user_id=?').get(alertId,actor.id);if(!alert)fail(404,'Уведомление не найдено.');
   const p=JSON.parse(alert.payload),current=job(p.id);if(!p.acceptanceError||!current)fail(409,'Повтор для этого уведомления недоступен.');
   // Followers see the incident, but only its author or a manager may control the plan.
   const plan=db.prepare('SELECT created_by FROM requests WHERE id=?').get(current.plan_id);
   if(plan?.created_by!==actor.id&&!['admin','super_admin'].includes(actor.role))fail(403,'Остановить или повторить принятие может автор заявки или менеджер.');
   if(p.retryRound!==current.round||current.state!=='waiting')return {ok:true,stale:true};
   if(action==='cancel'){db.prepare("UPDATE acceptance_retries SET state='cancelled' WHERE id=? AND state='waiting'").run(p.id);pause(current.plan_id,Date.now());closeAlerts(p.id);}
   else {const limited=db.prepare("SELECT retry_at,response FROM acceptance_attempts WHERE id=? AND state='uncertain'").get(p.id);if(limited&&JSON.parse(limited.response||'{}').httpStatus===429&&limited.retry_at>Date.now())return {ok:true,waiting:true};db.prepare("UPDATE acceptance_retries SET due_at=0 WHERE id=? AND state='waiting'").run(p.id);closeAlerts(p.id);db.prepare("UPDATE acceptance_attempts SET retry_at=0 WHERE id=? AND state='failed'").run(p.id);}
   audit(actor.id,action==='cancel'?'acceptance_cancelled':'acceptance_retry_requested',current.plan_id,'Заявка WB №'+p.id);return {ok:true};
  });
 }
 return {closeAcceptanceRetryAlerts:closeAlerts,acceptanceFailed,acceptanceSucceeded,acceptanceRetryAction,acceptanceRetryJob:job,
  scheduledAcceptanceRetries:()=>db.prepare("SELECT r.* FROM acceptance_retries r JOIN requests p ON p.id=r.plan_id WHERE r.state='waiting' AND p.status='waiting' AND p.observe_only=0").all().map(r=>({...r,candidate:JSON.parse(r.candidate)})),
  decorateAcceptanceAlert:(entry)=>{const p=entry.payload,current=p.acceptanceError?job(p.id):null;return current?{...entry,payload:{...p,retryMaxAttempts:current.max_attempts,manualRequired:current.state==='exhausted',retryAt:current.state==='waiting'?current.due_at:null,retryState:current.state}}:entry;}};
}
