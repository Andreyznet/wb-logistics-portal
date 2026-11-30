import {createHash} from 'node:crypto';
// A separate simulator: it never touches requests, acceptance attempts or WB.
export function createTestAlerts({db,transaction,fail}){
 db.exec('CREATE TABLE IF NOT EXISTS test_alert_runs(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL,scenario TEXT NOT NULL,round INTEGER NOT NULL,due_at INTEGER NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL)');
 const get=id=>db.prepare('SELECT * FROM test_alert_runs WHERE id=?').get(id);
 function close(run){
  const rows=db.prepare("SELECT id FROM acceptance_alerts WHERE user_id=? AND ack_at IS NULL AND json_extract(payload,'$.testRunId')=?").all(run.user_id,run.id);
  db.prepare("UPDATE acceptance_alerts SET ack_at=? WHERE user_id=? AND ack_at IS NULL AND json_extract(payload,'$.testRunId')=?").run(new Date().toISOString(),run.user_id,run.id);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fcm_outbox'").get())for(const row of rows)db.prepare("INSERT OR IGNORE INTO fcm_outbox(device_id,event_key,kind,created_at) SELECT id,?,'alert_ack',? FROM mobile_devices WHERE user_id=? AND push_enabled=1 AND push_token IS NOT NULL AND revoked_at IS NULL AND expires_at>?").run('test-close:'+row.id,Date.now(),run.user_id,Date.now());
 }
 function emit(run,now){
  const error=run.state!=='success',payload={...JSON.parse(run.payload),test:true,testRunId:run.id,testScenario:run.scenario,testSuccess:!error,
   ...(error?{acceptanceError:true,httpStatus:503,retryRound:run.round,retryMaxAttempts:3,manualRequired:run.state==='exhausted',retryAt:run.state==='waiting'?run.due_at:null,retryState:run.state,message:'Тестовая ошибка HTTP 503. Это имитация: WB не вызывается, реальные заявки не изменяются.'}:{acceptedAt:new Date(now).toISOString()})};
  return Number(db.prepare('INSERT INTO acceptance_alerts(user_id,request_id,payload,created_at) VALUES(?,?,?,?)').run(run.user_id,-parseInt(createHash('sha256').update('test-run:'+run.id+':'+run.round).digest('hex').slice(0,12),16),JSON.stringify(payload),new Date(now).toISOString()).lastInsertRowid);
 }
 function createTestScenario(payload,userId,scenario='success',now=Date.now()){
  if(!['success','error_success','three_errors'].includes(scenario))fail(400,'Неизвестный тестовый сценарий.');
  return transaction(()=>{
   for(const previous of db.prepare("SELECT * FROM test_alert_runs WHERE user_id=? AND state='waiting'").all(userId)){close(previous);db.prepare("UPDATE test_alert_runs SET state='cancelled' WHERE id=?").run(previous.id);}
   const state=scenario==='success'?'success':'waiting',id=Number(db.prepare('INSERT INTO test_alert_runs(user_id,scenario,round,due_at,state,payload) VALUES(?,?,1,?,?,?)').run(userId,scenario,now+30000,state,JSON.stringify(payload)).lastInsertRowid);
   return emit(get(id),now);
  });
 }
 function advanceTestScenarios(now=Date.now()){
  if(!db.prepare("SELECT 1 FROM test_alert_runs WHERE state='waiting' AND due_at<=? LIMIT 1").get(now))return;
  return transaction(()=>{for(const run of db.prepare("SELECT * FROM test_alert_runs WHERE state='waiting' AND due_at<=?").all(now)){
   close(run);const round=run.round+1,state=run.scenario==='error_success'?'success':round>=3?'exhausted':'waiting';
   db.prepare('UPDATE test_alert_runs SET round=?,state=?,due_at=? WHERE id=?').run(round,state,now+30000,run.id);emit(get(run.id),now);
  }});
 }
 function testScenarioAction(alertId,action,actor){
  const row=db.prepare('SELECT payload FROM acceptance_alerts WHERE id=? AND user_id=?').get(alertId,actor?.id||0);if(!row)return null;
  const p=JSON.parse(row.payload);if(!p.testRunId)return null;
  if(!['cancel','retry'].includes(action))fail(400,'Неизвестное действие.');
  return transaction(()=>{const run=get(p.testRunId);if(!run||run.user_id!==actor.id)fail(404,'Тест не найден.');if(run.state!=='waiting'||p.retryRound!==run.round)return {ok:true,stale:true};
   if(action==='cancel'){close(run);db.prepare("UPDATE test_alert_runs SET state='cancelled' WHERE id=?").run(run.id);}
   else {close(run);db.prepare('UPDATE test_alert_runs SET due_at=0 WHERE id=?').run(run.id);}
   return {ok:true,test:true};
  });
 }
 return {createTestScenario,advanceTestScenarios,testScenarioAction};
}
