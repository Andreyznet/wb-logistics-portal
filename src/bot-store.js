import {createTestAlerts} from './test-alerts.js';
import {createAcceptanceRetries} from './acceptance-retries.js';
import {captureRemainders} from './remainder-snapshot.js';
import {createResponseArchive} from './response-archive.js';
import {monitoringDue} from './monitoring-time.js';
import { randomBytes, createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import {createBotHistory} from './bot-history.js';
import {catalogEndpoint,apiIncident} from './api-monitor.js';
import { createAcceptanceStore } from './acceptance-store.js';
import { join, dirname } from 'node:path';

const configuredSupplierId=()=>{const value=Number(process.env.SUPPLIER_ID||0);return Number.isSafeInteger(value)&&value>=0&&!/^[78]\d{10}$/.test(String(value))?value:0;};
const defaults = () => ({ revision:0, enabled:false, acceptanceEnabled:true,supplierId:configuredSupplierId(),intervalSeconds:60,remaindersIntervalMinutes:15,acceptanceMaxAttempts:5, scheduleEnabled:false, days:[1,2,3,4,5], startTime:'08:00', endTime:'20:00', updatedAt:null });
export function tokenExpiry(token) {
  try { const data=JSON.parse(Buffer.from(token.split('.')[1],'base64url').toString('utf8'));return Number.isFinite(data.exp)&&Number.isFinite(new Date(data.exp*1000).getTime()) ? new Date(data.exp*1000).toISOString() : null; } catch { return null; }
}
export function createBotStore({ db, file, timeZone, audit, transaction, fail }) {
  let key;
  if (file === ':memory:') key=randomBytes(32);
  else {
    const keyFile=join(dirname(file),'bot-secret.key');
    try {key=readFileSync(keyFile);}
    catch(error){if(error.code!=='ENOENT')throw error;try{writeFileSync(keyFile,randomBytes(32),{flag:'wx',mode:0o600});}catch(e){if(e.code!=='EEXIST')throw e;}key=readFileSync(keyFile);}
    if(key.length!==32)throw new Error('Invalid bot encryption key file');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS bot_observations(id INTEGER PRIMARY KEY,fingerprint TEXT NOT NULL,active INTEGER NOT NULL,payload TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS acceptance_alerts(id INTEGER PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id),request_id INTEGER NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,ack_at TEXT,UNIQUE(user_id,request_id)); CREATE TABLE IF NOT EXISTS bot_acceptance_results(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS bot_snapshots(id INTEGER PRIMARY KEY,payload TEXT NOT NULL); CREATE TABLE IF NOT EXISTS bot_logs(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS bot_events(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);`);
  const responseArchive=createResponseArchive({db,transaction,fail});
  const history=createBotHistory(db,fail,responseArchive.cleanupWbResponses);
  const read=(name,fallback)=>{const r=db.prepare('SELECT value FROM settings WHERE key=?').get(name);return r?JSON.parse(r.value):fallback;};
  const write=(name,value)=>db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name,JSON.stringify(value));
  if(!read('per_plan_acceptance_v1',false))transaction(()=>{
    const old=read('bot_config',null);
    if(old){const wasPreview=old.acceptanceEnabled!==true;write('bot_config',{...old,acceptanceEnabled:true,...(wasPreview?{enabled:false,revision:(old.revision||0)+1}:{})});if(wasPreview){write('bot_runtime',{state:'stopped',nextPollAt:null,warning:'Режим принятия перенесён в заявки. Проверьте галочки «Не брать в работу» и включите бота.'});audit(null,'bot_stopped',null,'После перехода на режимы заявок бот остановлен для проверки планов.');}}
    write('per_plan_acceptance_v1',true);
  });
  // Discard legacy phone values once, before any API consumer can use them as a supplier ID.
  const legacy=read('bot_config',null);
  if(legacy&&/^[78]\d{10}$/.test(String(legacy.supplierId))){write('bot_config',{...legacy,supplierId:0,enabled:false,acceptanceEnabled:true,revision:(legacy.revision||0)+1});audit(null,'bot_settings_updated',null,'Удалён номер телефона из ID компании. Укажите supplier_id WB.');}
  function encrypt(value){const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return{iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:data.toString('base64')};}
  function decrypt(value){if(!value)return '';const cipher=createDecipheriv('aes-256-gcm',key,Buffer.from(value.iv,'base64'));cipher.setAuthTag(Buffer.from(value.tag,'base64'));return Buffer.concat([cipher.update(Buffer.from(value.data,'base64')),cipher.final()]).toString('utf8');}
  const requireAdmin=actor=>{if(!['admin','super_admin'].includes(actor?.role))fail(403,'Настройки бота доступны только менеджеру или администратору.');};
  function getBotSettings(actor){requireAdmin(actor);const config={...defaults(),...read('bot_config',{})};const secret=read('bot_token',null);return {...config,acceptanceEnabled:true,requestsPerMinute:config.requestsPerMinute??Math.min(60,Math.max(1,Math.round(60/config.intervalSeconds))),timeZone,hasToken:Boolean(secret),tokenExpiresAt:secret?tokenExpiry(decrypt(secret)):null};}
  function saveBotSettings(input,actor){
    requireAdmin(actor);
    if(typeof input.enabled!=='boolean'||typeof input.scheduleEnabled!=='boolean')fail(400,'Укажите состояние бота и расписания.');
    const rate=input.requestsPerMinute??60/input.intervalSeconds;
    if(!Number.isInteger(rate)||rate<1||rate>60)fail(400,'Агрессивность бота — целое число от 1 до 60 проверок в минуту.');
    let intervalSeconds=60/rate;
    if(input.acceptanceMaxAttempts!==undefined&&(!Number.isInteger(input.acceptanceMaxAttempts)||input.acceptanceMaxAttempts<1||input.acceptanceMaxAttempts>10))fail(400,'Всего попыток принятия — целое число от 1 до 10.');
    if(input.remaindersIntervalMinutes!==undefined&&(!Number.isInteger(input.remaindersIntervalMinutes)||input.remaindersIntervalMinutes<1||input.remaindersIntervalMinutes>60))fail(400,'Обновление остатков — целое число от 1 до 60 минут.');
    if(!Array.isArray(input.days)||input.days.some(day=>!Number.isInteger(day)||day<1||day>7)||input.days.length!==new Set(input.days).size||input.scheduleEnabled&&!input.days.length)fail(400,'Выберите дни работы бота.');
    if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.startTime)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.endTime)||input.scheduleEnabled&&input.startTime===input.endTime)fail(400,'Укажите корректное время начала и окончания. Для круглосуточной работы отключите расписание.');
    if(input.clearToken!==undefined&&typeof input.clearToken!=='boolean')fail(400,'Некорректная настройка токена.');
    let supplied='';
    if(input.token!==undefined){if(typeof input.token!=='string')fail(400,'Токен должен быть строкой.');supplied=input.token.trim().replace(/^Bearer\s+/i,'');if(supplied&&(supplied.length<10||supplied.length>16384||/\s/.test(supplied)))fail(400,'Проверьте токен: в нём не должно быть пробелов или переносов строк.');}
    if(supplied&&input.clearToken)fail(400,'Нельзя одновременно заменить и удалить токен.');
    return transaction(()=>{
      const current={...defaults(),...read('bot_config',{})};
      if(input.revision!==current.revision)fail(409,'Настройки изменены другим администратором. Обновите страницу.');
      const remaindersIntervalMinutes=input.remaindersIntervalMinutes??current.remaindersIntervalMinutes;
      const acceptanceMaxAttempts=input.acceptanceMaxAttempts??current.acceptanceMaxAttempts;
      const currentRate=current.requestsPerMinute??Math.min(60,Math.max(1,Math.round(60/current.intervalSeconds)));
      const frequencyChanged=input.requestsPerMinute===undefined?input.intervalSeconds!==current.intervalSeconds:rate!==currentRate;
      if(current.enabled&&!frequencyChanged)intervalSeconds=current.intervalSeconds;
      if(current.enabled&&((supplied&&supplied!==decrypt(read('bot_token',null)))||input.clearToken||frequencyChanged||remaindersIntervalMinutes!==current.remaindersIntervalMinutes||acceptanceMaxAttempts!==current.acceptanceMaxAttempts||(input.supplierId??current.supplierId)!==current.supplierId||input.scheduleEnabled||JSON.stringify(input.days)!==JSON.stringify(current.days)||input.startTime!==current.startTime||input.endTime!==current.endTime))fail(409,'Сначала выключите бота, чтобы изменить настройки.');
      const secret=input.clearToken?null:supplied?encrypt(supplied):read('bot_token',null);
      if(input.enabled&&!secret)fail(400,'Перед включением сохраните токен WB.');
      const exp=secret?tokenExpiry(decrypt(secret)):null;
      if(input.enabled&&exp&&Date.parse(exp)<=Date.now())fail(400,'Срок токена истёк. Введите новый токен.');
      const acceptanceEnabled=true,supplierId=input.supplierId??current.supplierId;
      if(typeof acceptanceEnabled!=='boolean'||!Number.isSafeInteger(supplierId)||supplierId<0||input.enabled&&supplierId===0&&db.prepare("SELECT id FROM requests WHERE status='waiting' AND observe_only=0 LIMIT 1").get())fail(400,'Для боевого режима укажите ID своего перевозчика (supplier_id).');
      if(/^[78]\d{10}$/.test(String(supplierId)))fail(400,'В ID компании введён номер телефона. Нужен supplier_id из ответа WB, а не логин.');
      write('bot_token',secret);
      write('bot_config',{revision:current.revision+1,enabled:input.enabled,acceptanceEnabled,supplierId,intervalSeconds,requestsPerMinute:rate,remaindersIntervalMinutes,acceptanceMaxAttempts,scheduleEnabled:false,days:input.days,startTime:input.startTime,endTime:input.endTime,updatedAt:new Date().toISOString()});
      if(current.enabled!==input.enabled)recordBotLog(input.enabled?'bot_enabled':'bot_disabled',{message:input.enabled?'Бот запущен.':'Бот остановлен.'});
      audit(actor.id,'bot_settings_updated',null,`Бот ${input.enabled?'включён':'выключен'}; опрос ${intervalSeconds} сек.; остатки каждые ${remaindersIntervalMinutes} мин.; принятие ${acceptanceEnabled?'боевое':'только cURL'}; ID компании ${supplierId}; расписание ${input.scheduleEnabled?'включено':'выключено'}${supplied?'; токен заменён':input.clearToken?'; токен удалён':''}`);
      setBotRuntime(input.enabled?{state:'starting',nextPollAt:null,error:null,warning:null}:{state:'stopped',nextPollAt:null,error:null,warning:null});
      return getBotSettings(actor);
    });
  }
  function botConfig(){return {...defaults(),...read('bot_config',{}),acceptanceEnabled:true,token:decrypt(read('bot_token',null)),timeZone};}
  function stopBot(reason){const config=read('bot_config',defaults());if(config.enabled){write('bot_config',{...config,enabled:false,revision:config.revision+1,updatedAt:new Date().toISOString()});audit(null,'bot_stopped',null,reason);recordBotLog('bot_disabled',{message:reason||'Бот остановлен.'});}}
  function setBotRuntime(runtime){const old=read('bot_runtime',{});const value={...old,...runtime};if(JSON.stringify(old)!==JSON.stringify(value))write('bot_runtime',value);return value;}
  function getBotStatus(actor,summary=false){history.cleanupBotHistory();requireAdmin(actor);activeApiIssues();if(actor.role!=='super_admin')return {runtime:read('bot_config',defaults()).enabled?read('bot_runtime',{state:'starting'}):{...read('bot_runtime',{}),state:'stopped',nextPollAt:null},events:[],logs:[],outcomes:[]};return {outcomes:(summary?[]:db.prepare('SELECT * FROM bot_acceptance_results').all()).map(r=>({...r,payload:JSON.parse(r.payload)})),serverVersion:'0.19.0',runtime:read('bot_config',defaults()).enabled?read('bot_runtime',{state:'starting'}):{...read('bot_runtime',{}),state:'stopped',nextPollAt:null},logs:(summary?[]:db.prepare('SELECT * FROM bot_logs ORDER BY id DESC LIMIT 100').all()).map(row=>({...row,payload:JSON.parse(row.payload)})),events:(summary?[]:db.prepare('SELECT id,kind,payload,created_at FROM bot_events ORDER BY id DESC LIMIT 1000').all()).map(row=>({...row,payload:JSON.parse(row.payload)}))};}
  function recordBotCandidates(candidates,snapshot=null){return transaction(()=>{
    const old=new Map(db.prepare('SELECT * FROM bot_observations').all().map(row=>[row.id,row]));
    db.exec('UPDATE bot_observations SET active=0');
    let events=0,snapshotId=null;
    for(const row of candidates){const payload=JSON.stringify(row),hash=createHash('sha256').update(payload).digest('hex'),previous=old.get(row.id);if(!previous||!previous.active||previous.fingerprint!==hash){if(snapshot&&!snapshotId)snapshotId=Number(db.prepare('INSERT INTO bot_snapshots(payload,created_at) VALUES(?,?)').run(JSON.stringify(snapshot),new Date().toISOString()).lastInsertRowid);const eventPayload={...row,...(snapshotId?{snapshotId}:{})};db.prepare('INSERT INTO bot_events(kind,payload,created_at) VALUES(?,?,?)').run(previous?.active?'candidate_updated':'candidate_found',JSON.stringify(eventPayload),new Date().toISOString());recordBotLog('curl_preview',eventPayload);if(snapshotId)recordBotLog('snapshot_saved',{id:row.id,routeId:row.routeId,snapshotId});events++;}db.prepare('INSERT INTO bot_observations VALUES(?,?,1,?) ON CONFLICT(id) DO UPDATE SET fingerprint=excluded.fingerprint,active=1,payload=excluded.payload').run(row.id,hash,payload);}
    history.cleanupBotHistory();return events;
  });}
  function activeApiIssues(now=Date.now()){
 const issues={...read('bot_runtime',{}).apiIssues};let changed=false;
 const config=botConfig();let monitoring=null;
 for(const [key,issue]of Object.entries(issues)){
  const card403=issue.httpStatus===403&&/^GET .*\/transport-requests\/(?:\d+|:id)$/.test(issue.endpoint||key);if(!card403)continue;
  if(monitoring===null)monitoring=config.enabled&&(db.prepare("SELECT * FROM requests r WHERE status='waiting' AND found_wb_id IS NULL AND NOT EXISTS(SELECT 1 FROM acceptance_attempts a WHERE a.plan_id=r.id AND a.state='success')").all().some(p=>monitoringDue(p,new Date(now),timeZone))||db.prepare("SELECT 1 FROM acceptance_attempts WHERE state IN ('pending','uncertain') LIMIT 1").get());
  if(!monitoring||now-Date.parse(issue.lastSeenAt||issue.firstSeenAt||0)>=300000){delete issues[key];changed=true;recordBotLog('api_issue_closed',{endpoint:issue.endpoint,httpStatus:issue.httpStatus,errorLogId:issue.logId||null,message:!monitoring?'Предупреждение о недоступной карточке снято: активного мониторинга нет.':'Предупреждение о недоступной карточке устарело и снято. История отказа сохранена.',reason:!monitoring?'monitoring_inactive':'expired'});}
 }
 if(changed)setBotRuntime({apiIssues:issues});
 return issues;
}
function isCurrentApiError(logId,payload){if(!payload?.endpoint)return true;return Object.values(activeApiIssues()).some(issue=>issue.endpoint===payload.endpoint&&issue.httpStatus===payload.httpStatus&&(!issue.logId||issue.logId===logId));}
function resolveAssignedCardIssues(rows){const issues={...read('bot_runtime',{}).apiIssues};let changed=false;for(const [key,issue]of Object.entries(issues)){const id=/^GET .*\/transport-requests\/(\d+)$/.exec(issue.endpoint||key)?.[1];if(issue.httpStatus===403&&id&&rows.some(r=>r.transport_request_id===Number(id)&&r.supplier_id!=null)){delete issues[key];changed=true;recordBotLog('api_issue_closed',{endpoint:issue.endpoint,httpStatus:403,errorLogId:issue.logId||null,message:'Предупреждение снято: заявка уже назначена перевозчику.',reason:'assigned'});}}if(changed)setBotRuntime({apiIssues:issues});}
function recordApiHealth({endpoint,method,httpStatus,message,url=null,requestId=null,responseId=null}){
    const card=/^GET .*\/transport-requests\/\d+$/.test(method+' '+(url||''));
    if(card&&httpStatus===403)endpoint=method+' '+url;
    const issues={...read('bot_runtime',{}).apiIssues},previous=issues[endpoint],at=new Date().toISOString();
    if(httpStatus===200&&card){const exact=method+' '+url;if(issues[exact]){recordBotLog('api_recovered',{endpoint:exact,method,httpStatus,message,failedSince:issues[exact].firstSeenAt,notify:apiIncident(issues[exact])});delete issues[exact];setBotRuntime({apiIssues:issues});}}

    if(httpStatus===200){
      if(!previous)return;
      delete issues[endpoint];
      recordBotLog('api_recovered',{endpoint,method,httpStatus,message,failedSince:previous.firstSeenAt,notify:apiIncident(previous)});
    }else{
      const ongoing=previous&&Date.parse(at)-Date.parse(previous.lastSeenAt)<120000;
      const count=ongoing?previous.count+1:1,firstSeenAt=ongoing?previous.firstSeenAt:at;
      const confirmed=!catalogEndpoint(endpoint)||[401,403].includes(httpStatus)||Boolean(previous&&apiIncident(previous))||(count>=3&&Date.parse(at)-Date.parse(firstSeenAt)>=30000);
      const logId=recordBotLog('api_error',{endpoint,method,httpStatus,message,url,requestId,responseId,count,notify:confirmed&&(!previous||!apiIncident(previous)||previous.httpStatus!==httpStatus)});
      issues[endpoint]={endpoint,method,httpStatus,message,url,requestId,responseId,logId,firstSeenAt,lastSeenAt:at,count,confirmed};
    }
    setBotRuntime({apiIssues:issues});
  }
  function recordBotLog(kind,payload){
    const at=new Date().toISOString();
    const inserted=db.prepare('INSERT INTO bot_logs(kind,payload,created_at) VALUES(?,?,?)').run(kind,JSON.stringify(payload),at);
    history.cleanupBotHistory();
    console.log(JSON.stringify({at,type:kind,...payload}));return Number(inserted.lastInsertRowid);
  }
  function getBotSnapshot(id,actor){if(actor?.role!=='super_admin')fail(403,'Ответы WB доступны только администратору.');const row=db.prepare('SELECT payload FROM bot_snapshots WHERE id=?').get(id);if(!row)fail(404,'Снимок ответа не найден.');return JSON.parse(row.payload);}
  function recordAcceptanceResult({id,routeId,httpStatus,response,expected,resultState=null,inTransaction=false,now=Date.now(),retryDelay=30000}){
    if(!Number.isSafeInteger(id)||id<=0)fail(400,'Некорректный ID заявки.');
    const card=response?.data;
    const success=httpStatus>=200&&httpStatus<300&&response?.success!==false&&card?.transport_request_id===id&&Number.isSafeInteger(card.supplier_id)&&card.supplier_id>0&&expected?.driverId===card.driver_id&&expected?.vehicleId===card.vehicle_id&&(expected.supplierId===undefined||expected.supplierId===card.supplier_id)&&(expected.routeId===undefined||expected.routeId===card.route_id);
    const message=success?'WB подтвердил назначение выбранного водителя и автомобиля.':String(response?.error?.message||response?.message||('Принятие не подтверждено. HTTP '+httpStatus)).slice(0,2000);
    const kind=success?'acceptance_success':'acceptance_error',payload={id,routeId,httpStatus,message},at=new Date().toISOString();
    const hadSuccess=db.prepare("SELECT 1 FROM bot_acceptance_results WHERE id=? AND kind='acceptance_success'").get(id);
    const persist=()=>{db.prepare('INSERT INTO bot_acceptance_results VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,payload=excluded.payload,created_at=excluded.created_at').run(id,kind,JSON.stringify(payload),at);recordBotLog(kind,payload);
      const observation=db.prepare('SELECT payload FROM bot_observations WHERE id=?').get(id);const candidate=observation?JSON.parse(observation.payload):{};
      const plan=db.prepare('SELECT * FROM requests WHERE id=?').get(expected?.planId||candidate.planId||0);
      if(plan&&(!success||plan.driver_id===card.driver_id&&plan.vehicle_id===card.vehicle_id&&plan.route_id===(card.route_id??routeId))){
        if(success&&!hadSuccess&&plan.accepted_remainders==null)db.prepare('UPDATE requests SET accepted_remainders=? WHERE id=? AND accepted_remainders IS NULL').run(JSON.stringify(captureRemainders(db,botConfig(),plan.route_id,Date.parse(at))),plan.id);
        const retry=success?(retries.acceptanceSucceeded(id),null):retries.acceptanceFailed({id,routeId:plan.route_id,carDt:card?.car_dt||candidate.carDt,routeName:card?.route_name||candidate.routeName||''},plan.id,now,retryDelay);
        const notice={id,...(retry?{retryRound:retry.round,retryMaxAttempts:retry.max_attempts,manualRequired:retry.state==='exhausted',retryAt:retry.state==='waiting'?retry.due_at:null,retryState:retry.state}:{}),...(success?{acceptedAt:at}:{}),planId:plan.id,routeId:plan.route_id,routeName:card?.route_name||candidate.routeName||'',carDt:card?.car_dt||candidate.carDt||null,driver:plan.driver_label,vehicle:plan.vehicle_label,trailer:plan.trailer_label||null,message,...(!success?{acceptanceError:true,uncertain:resultState==='uncertain'||httpStatus===429,httpStatus}:{} )};
        const key=success?id:-parseInt(createHash('sha256').update('acceptance-error:'+plan.id+':'+id+':'+(retry?.round||0)).digest('hex').slice(0,12),16);
        const recipients=db.prepare('SELECT id,name FROM users WHERE id=? OR id IN (SELECT user_id FROM request_watchers WHERE request_id=?)').all(plan.created_by,plan.id),author=recipients.find(u=>u.id===plan.created_by)?.name||'';
        for(const recipient of recipients)db.prepare('INSERT OR IGNORE INTO acceptance_alerts(user_id,request_id,payload,created_at) VALUES(?,?,?,?)').run(recipient.id,key,JSON.stringify({...notice,watching:recipient.id!==plan.created_by,author}),at);
      }
    };if(inTransaction)persist();else transaction(persist);return {kind,payload,created_at:at};
  }
  function notifyObservedCandidate(candidate,today,at=new Date()){return transaction(()=>{
    const plans=db.prepare("SELECT * FROM requests WHERE status='waiting' AND found_wb_id IS NULL AND observe_only=1 AND route_id=? AND service_date<=?").all(candidate.routeId,today).filter(plan=>monitoringDue(plan,at,botConfig().timeZone));
    let delivered=0;
    for(const plan of plans){
      db.prepare('UPDATE requests SET found_wb_id=?,version=version+1,updated_at=? WHERE id=? AND found_wb_id IS NULL').run(candidate.id,new Date(at).toISOString(),plan.id);
      audit(plan.created_by,'request_found',plan.id,'Найдена заявка WB №'+candidate.id+'; мониторинг завершён.');
      const notice={observed:true,id:candidate.id,planId:plan.id,routeId:plan.route_id,routeName:candidate.routeName||'',carDt:candidate.carDt,driver:plan.driver_label,vehicle:plan.vehicle_label,trailer:plan.trailer_label||null,message:'Найдена подходящая заявка. Режим «Не брать в работу»: запрос принятия не отправлялся.'};
      const key=-parseInt(createHash('sha256').update('observe:'+plan.id+':'+candidate.id).digest('hex').slice(0,12),16);
      const recipients=db.prepare('SELECT id,name FROM users WHERE id=? OR id IN (SELECT user_id FROM request_watchers WHERE request_id=?)').all(plan.created_by,plan.id),author=recipients.find(u=>u.id===plan.created_by)?.name||'';
      for(const recipient of recipients){const result=db.prepare('INSERT OR IGNORE INTO acceptance_alerts(user_id,request_id,payload,created_at) VALUES(?,?,?,?)').run(recipient.id,key,JSON.stringify({...notice,watching:recipient.id!==plan.created_by,author}),new Date().toISOString());delivered+=Number(result.changes);}
    }
    if(delivered)recordBotLog('observation_alert',{id:candidate.id,routeId:candidate.routeId,message:'Найдена заявка: уведомлены авторы и подписчики планов «Не брать в работу». PUT не отправлялся для этих планов.'});return delivered;
  });}
  function visibleAcceptanceAlert(entry,actor){const alert=retries.decorateAcceptanceAlert(entry);if(actor?.role==='logist'&&alert.payload.acceptanceError&&!alert.payload.test){const {httpStatus,...payload}=alert.payload;return {...alert,payload:{...payload,message:payload.manualRequired?'Бот не смог взять заявку автоматически. Возьмите её самостоятельно на сайте WB.':'Не удалось взять вашу заявку. Бот проверит её состояние перед повтором.'}};}return alert;}
  function userAlerts(actor){if(!actor?.id)fail(401,'Войдите в аккаунт.');return db.prepare('SELECT id,payload,created_at FROM acceptance_alerts WHERE user_id=? AND ack_at IS NULL ORDER BY id LIMIT 30').all(actor.id).map(r=>visibleAcceptanceAlert({...r,payload:JSON.parse(r.payload)},actor));}
  function acknowledgeAlert(id,actor){if(!actor?.id)fail(401,'Войдите в аккаунт.');const row=db.prepare('SELECT id FROM acceptance_alerts WHERE id=? AND user_id=?').get(id,actor.id);if(!row)fail(404,'Уведомление не найдено.');return transaction(()=>{const changed=db.prepare('UPDATE acceptance_alerts SET ack_at=? WHERE id=? AND ack_at IS NULL').run(new Date().toISOString(),id);
    if(changed.changes&&db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='fcm_outbox'").get())db.prepare("INSERT OR IGNORE INTO fcm_outbox(device_id,event_key,kind,created_at) SELECT id,?,'alert_ack',? FROM mobile_devices WHERE user_id=? AND push_token IS NOT NULL AND push_enabled=1 AND revoked_at IS NULL AND expires_at>?").run('ack:'+id,Date.now(),actor.id,Date.now());
    return {ok:true};});}
  function createTestAlert(planId,actor,recipientId=null,scenario='success'){
    requireAdmin(actor);let plan=null;
    if(planId!=null){if(!Number.isSafeInteger(planId)||planId<1)fail(400,'Выберите план.');plan=db.prepare('SELECT * FROM requests WHERE id=?').get(planId);if(!plan)fail(404,'План не найден.');}
    if(recipientId!==null&&(!Number.isSafeInteger(recipientId)||recipientId<1))fail(400,'Выберите сотрудника.');
    const userId=recipientId??plan?.created_by??actor.id,owner=db.prepare('SELECT name,blocked FROM users WHERE id=?').get(userId);
    if(!owner)fail(404,'Сотрудник не найден.');if(owner.blocked)fail(403,'Сотрудник заблокирован.');
    const payload={test:true,observed:Boolean(plan?.observe_only),id:'ТЕСТ',planId:plan?.id||'—',routeId:plan?.route_id||61373,routeName:'Проверка уведомления — заявка WB не принималась',carDt:new Date().toISOString(),driver:plan?.driver_label||'Тестовый водитель',vehicle:plan?.vehicle_label||'Тестовый автомобиль',trailer:plan?.trailer_label||null};
    const id=testAlerts.createTestScenario(payload,userId,scenario);
    audit(actor.id,'test_alert_created',plan?.id||null,'Тест '+scenario+' для '+owner.name);return {id,recipient:owner.name};
  }
  function deleteBotEvent(id,actor){
    if(actor?.role!=='super_admin')fail(403,'Удалять записи может только администратор.');
    return transaction(()=>{const event=db.prepare('SELECT payload FROM bot_events WHERE id=?').get(id);if(!event)fail(404,'Запись не найдена.');const payload=JSON.parse(event.payload);db.prepare('DELETE FROM bot_events WHERE id=?').run(id);db.prepare('UPDATE bot_observations SET active=0 WHERE id=?').run(payload.id);audit(actor.id,'bot_event_deleted',null,'Запись '+id+', заявка WB '+payload.id+'; история попыток сохранена.');return {ok:true,requestId:payload.id};});
  }
  const testAlerts=createTestAlerts({db,transaction,fail});
  const retries=createAcceptanceRetries({db,transaction,fail,audit,botConfig});
  const acceptanceStore=createAcceptanceStore({db,transaction,botConfig,recordAcceptanceResult,audit,fail});
  return {...testAlerts,...retries,...responseArchive,activeApiIssues,isCurrentApiError,resolveAssignedCardIssues,recordApiHealth,notifyObservedCandidate,...history,...acceptanceStore,deleteBotEvent,createTestAlert,visibleAcceptanceAlert,userAlerts,acknowledgeAlert,recordAcceptanceResult,getBotSnapshot,recordBotLog,getBotSettings,saveBotSettings,botConfig,stopBot,setBotRuntime,getBotStatus,recordBotCandidates};
}

