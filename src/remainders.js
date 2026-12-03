import {routeOffices} from './remainder-snapshot.js';
import {createHash} from 'node:crypto';
import {monitoredFetch} from './api-monitor.js';
import {fail,AppError} from './store.js';
export const REMAINDERS_URL='https://logistics.wb.ru/reports-service/api/v1/containers/src-offices';
const TTL=300000;
export const remainderIntervalMinutes=config=>Number.isInteger(config.remaindersIntervalMinutes)&&config.remaindersIntervalMinutes>=1&&config.remaindersIntervalMinutes<=60?config.remaindersIntervalMinutes:15;
const positive=v=>Number.isSafeInteger(Number(v))&&Number(v)>0;
export {routeOffices} from './remainder-snapshot.js';
export function parseRemainders(payload){
 if(!Array.isArray(payload?.data)||payload.error)throw new Error('Некорректный ответ отчёта остатков WB.');
 const result={};
 for(const source of payload.data){
  if(!positive(source.src_office_id)||!Array.isArray(source.route_legs))throw new Error('Некорректные данные склада WB.');
  for(const leg of source.route_legs){
   if(!positive(leg.dst_office_id))continue;
   if(!Array.isArray(leg.contents))throw new Error('Некорректное содержимое плеча WB.');
   let containers=0,shk=0;
   for(const item of leg.contents){
    for(const key of ['container_count','shk_count'])if(!/^[0-9]+$/.test(String(item[key]))||!Number.isSafeInteger(Number(item[key])))throw new Error('Некорректное количество в отчёте WB.');
    containers+=Number(item.container_count);shk+=Number(item.shk_count);
   }
   if(!Number.isSafeInteger(containers)||!Number.isSafeInteger(shk))throw new Error('Некорректная сумма остатков WB.');
   const key=source.src_office_id+':'+leg.dst_office_id;
   result[key]=Object.hasOwn(result,key)?null:{containers,shk,reportedAt:source.dt||null};
  }
 }
 return result;
}
export function createRemainders(store,{fetchImpl=fetch,clock=Date.now}={}){
 const request=monitoredFetch(store,fetchImpl);let pending=null,lastAttempt=0,lastNetworkFailureAt=0,blockedUntil=0,lastReport=null,autoRunning=false,timer=null;
 const scope=()=>{const c=store.botConfig();return createHash('sha256').update((c.token||'')+':'+c.supplierId).digest('hex');};
 const read=()=>{const row=store.db.prepare("SELECT value FROM settings WHERE key='remainders_cache'").get();if(!row)return null;const saved=JSON.parse(row.value);return saved.scope===scope()?saved:null;};
 const routes=()=>store.db.prepare("SELECT id,payload FROM catalog WHERE kind='route'").all().map(row=>({id:row.id,pair:routeOffices(JSON.parse(row.payload))}));
 const activeIds=()=>store.db.prepare("SELECT DISTINCT route_id FROM requests WHERE status='waiting' AND found_wb_id IS NULL").all().map(row=>row.route_id);
 const interval=()=>remainderIntervalMinutes(store.botConfig())*60000;
 const fetched=(saved,key)=>saved?.routeFetchedAt?saved.routeFetchedAt[key]??null:saved?.fetchedAt??null;
 const cooldown=()=>Math.max(blockedUntil,lastNetworkFailureAt?lastNetworkFailureAt+20000:lastAttempt?lastAttempt+30000:0);
 const due=(saved,key)=>Math.max(saved?.routeRetryAt?.[key]??Math.max((fetched(saved,key)||0)+interval(),(saved?.routeAttempts?.[key]||0)+interval()),cooldown());
 const activeRoutes=()=>{const ids=new Set(activeIds());return routes().filter(row=>ids.has(row.id)&&row.pair);};
 function snapshot(){
  const saved=read(),data={},routeMeta={},active=new Set(activeIds());let next=Infinity;
  for(const row of routes()){
   const key=row.pair?.join(':'),at=key?fetched(saved,key):null,stale=!at||clock()-at>=interval();
   data[row.id]=key?saved?.data[key]??null:null;
   const nextRefreshAt=autoRunning&&store.botConfig().token&&active.has(row.id)&&key?Math.max(clock(),due(saved,key)):null;
   routeMeta[row.id]={fetchedAt:at,stale,nextRefreshAt};if(nextRefreshAt)next=Math.min(next,nextRefreshAt);
  }
  return {data,routeMeta,fetchedAt:saved?.fetchedAt||null,stale:!saved?.fetchedAt||clock()-saved.fetchedAt>=interval(),autoRefreshMinutes:interval()/60000,nextRefreshAt:Number.isFinite(next)?next:null};
 }
 async function report(keys){
  const currentScope=scope();if(pending&&pending.scope===currentScope)return pending.promise;
  if(clock()<blockedUntil)fail(429,'WB ограничил частоту запросов остатков. Дождитесь следующей попытки.');
  if(clock()<cooldown()){
   // A just-downloaded report can initialise a different route without another WB call.
   const saved=read();if(keys&&lastReport?.scope===currentScope&&keys.every(key=>(fetched(saved,key)||0)<lastReport.at))return lastReport;
   fail(429,lastNetworkFailureAt?'Повторите обновление остатков через 20 секунд после ошибки.':'Повторите обновление остатков через 30 секунд.');
  }
  lastAttempt=clock();const item={scope:currentScope,promise:null};
  item.promise=(async()=>{
   const config=store.botConfig();if(!config.token)fail(409,'Сначала сохраните токен WB в настройках бота.');let response;
   try{response=await request(REMAINDERS_URL,{method:'GET',headers:{Accept:'application/json',Authorization:'Bearer '+config.token},signal:AbortSignal.timeout(20000),redirect:'manual'});}catch{lastNetworkFailureAt=clock();throw Object.assign(new AppError(502,'Не удалось загрузить остатки WB. Сохранённые данные оставлены.'),{retryDelay:20000});}
   if(response.status===429){const retry=response.headers.get('retry-after'),delay=Math.max(60000,/^\d+$/.test(retry||'')?Number(retry)*1000:(Date.parse(retry)-clock())||60000);blockedUntil=clock()+delay;throw Object.assign(new AppError(429,'WB ограничил частоту запросов остатков.'),{retryDelay:delay});}
   if(response.status!==200)fail(502,'WB вернул HTTP '+response.status+' при загрузке остатков. Сохранённые данные оставлены.');
   let data;try{data=parseRemainders(await response.json());}catch{fail(502,'WB вернул некорректный отчёт остатков.');}
   if(scope()!==currentScope)fail(409,'Настройки WB изменились. Повторите обновление.');
   lastNetworkFailureAt=0;lastReport={scope:currentScope,at:clock(),data};return lastReport;
  })();pending=item;try{return await item.promise;}finally{if(pending===item)pending=null;}
 }
 async function refresh({force=false,routeId=null,routeIds=null}={}){
  const selected=routeIds??(routeId==null?null:[routeId]),known=routes();
  if(selected&&(!Array.isArray(selected)||selected.some(id=>!Number.isSafeInteger(Number(id))||Number(id)<=0)))fail(400,'Некорректный маршрут.');
  const keys=selected?[...new Set(selected.map(id=>{const row=known.find(r=>r.id===Number(id));if(!row?.pair)fail(409,'Для обновления остатков нужны точки отправления и назначения маршрута.');return row.pair.join(':');}))]:null;
  const saved=read();
  if(!force&&saved&&(keys?keys.every(key=>fetched(saved,key)&&clock()-fetched(saved,key)<interval()):clock()-saved.fetchedAt<TTL))return snapshot();
  const result=await report(keys);if(result.scope!==scope())fail(409,'Настройки WB изменились. Повторите обновление.');
  const previous=read(),data=keys?{...previous?.data}: {...result.data};
  const routeFetchedAt=previous?.routeFetchedAt?{...previous.routeFetchedAt}:Object.fromEntries(Object.keys(previous?.data||{}).map(key=>[key,previous.fetchedAt]));
  const routeRetryAt={...previous?.routeRetryAt};
  for(const key of keys??[...new Set([...Object.keys(result.data),...known.filter(r=>r.pair).map(r=>r.pair.join(':'))])]){data[key]=result.data[key]??null;routeFetchedAt[key]=result.at;delete routeRetryAt[key];}
  store.db.prepare("INSERT INTO settings(key,value) VALUES('remainders_cache',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({scope:result.scope,fetchedAt:Math.max(previous?.fetchedAt||0,result.at),data,routeFetchedAt,routeRetryAt,routeAttempts:previous?.routeAttempts||{}}));return snapshot();
 }
 async function refreshForNewPlan(routeId=null){
  if(!store.botConfig().token)return snapshot();
  const state=snapshot(),fresh=routeId==null?!state.stale:state.routeMeta[routeId]&&!state.routeMeta[routeId].stale;
  if(fresh)return state;
  try{return await refresh({force:true,routeId});}catch{return snapshot();}
 }
 async function autoRefresh(){
  if(!store.botConfig().token)return;
  const saved=read(),selected=activeRoutes().filter(row=>clock()>=due(saved,row.pair.join(':')));if(!selected.length)return;
  const current=saved||{scope:scope(),data:{},routeFetchedAt:{},routeAttempts:{}};
  current.routeAttempts={...current.routeAttempts};for(const row of selected)current.routeAttempts[row.pair.join(':')]=clock();
  store.db.prepare("INSERT INTO settings(key,value) VALUES('remainders_cache',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(current));
  try{await refresh({force:true,routeIds:selected.map(row=>row.id)});}catch(error){if(error.retryDelay){const latest=read();if(latest){latest.routeRetryAt={...latest.routeRetryAt};for(const row of selected)latest.routeRetryAt[row.pair.join(':')]=clock()+error.retryDelay;store.db.prepare("UPDATE settings SET value=? WHERE key='remainders_cache'").run(JSON.stringify(latest));}}}
 }
 function schedule(){if(!autoRunning)return;const saved=read(),next=store.botConfig().token?Math.min(Infinity,...activeRoutes().map(row=>due(saved,row.pair.join(':')))):Infinity;const delay=Math.min(60000,Math.max(1000,next-clock()));timer=setTimeout(async()=>{try{await autoRefresh();}finally{schedule();}},delay);timer.unref?.();}
 function start(){if(autoRunning)return;autoRunning=true;schedule();}
 function stop(){autoRunning=false;clearTimeout(timer);timer=null;}
 return {snapshot,refresh,refreshForNewPlan,autoRefresh,start,stop};
}
