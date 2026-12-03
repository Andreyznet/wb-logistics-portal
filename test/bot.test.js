import {createBotStore} from '../src/bot-store.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, businessDate } from '../src/store.js';
import { BotWorker, withinSchedule, previewCurl } from '../src/bot.js';

const testToken=`header.${Buffer.from(JSON.stringify({exp:Math.floor(Date.now()/1000)+864000})).toString('base64url')}.test-signature`;
function init(file=':memory:'){
  const store=openStore(file);
  const admin=store.userCount()?store.users()[0]:store.addUser({username:'admin',name:'Admin',password:'password-test-123'},null,true);
  return{store,admin};
}
function config(store,admin,extra={}){
  const current=store.getBotSettings(admin);
  return store.saveBotSettings({...current,token:testToken,...extra,...(extra.intervalSeconds!==undefined&&!('requestsPerMinute' in extra)?{requestsPerMinute:60/extra.intervalSeconds}:{})},admin);
}
function addPlan(store,admin){
  store.importDirectory({transport:{drivers:[{id:1,name:'Driver'}],vehicles:[{id:2,name:'Vehicle'}],trailers:[]}},admin.id);
  store.saveRequest({routeId:61373,serviceDate:businessDate(),driverId:1,vehicleId:2,trailerId:null,priority:1,observeOnly:true},admin);
}
test('default settings, validation and admin-only access protect bot configuration',()=>{
  const{store,admin}=init();try{
    const initial=store.getBotSettings(admin);assert.equal(initial.intervalSeconds,60);assert.equal(initial.enabled,false);assert.equal(initial.hasToken,false);
    assert.throws(()=>store.getBotSettings({role:'logist'}),/администратору/);
    for(const extra of [{supplierId:79025981410},{requestsPerMinute:0},{requestsPerMinute:61},{requestsPerMinute:1.5},{days:[1,1]},{scheduleEnabled:true,days:[]},{scheduleEnabled:true,startTime:'08:00',endTime:'08:00'}])assert.throws(()=>config(store,admin,extra));
    assert.throws(()=>store.saveBotSettings({...initial,enabled:true},admin),/токен/);
    const saved=config(store,admin,{enabled:true,intervalSeconds:3});assert.equal(saved.intervalSeconds,3);assert.equal(saved.hasToken,true);assert.equal(saved.revision,1);
    assert.equal(JSON.stringify(saved).includes(testToken),false);assert.equal(JSON.stringify(store.activity()).includes(testToken),false);
    assert.throws(()=>store.saveBotSettings({...initial,token:testToken},admin),/другим администратором/);
  }finally{store.close();}
});
test('token is encrypted at rest, survives restart, blank preserves it and explicit removal clears it',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'wb-bot-'));const file=join(folder,'portal.sqlite');let{store,admin}=init(file);
  try{
    config(store,admin);const raw=store.db.prepare("SELECT value FROM settings WHERE key='bot_token'").get().value;assert.equal(raw.includes(testToken),false);
    assert.equal((await readFile(join(folder,'bot-secret.key'))).length,32);
    store.close();({store,admin}=init(file));assert.equal(store.botConfig().token,testToken);
    config(store,admin,{token:''});assert.equal(store.botConfig().token,testToken);
    config(store,admin,{token:'',clearToken:true,enabled:false});assert.equal(store.getBotSettings(admin).hasToken,false);
  }finally{store.close();await rm(folder,{recursive:true,force:true});}
});
test('weekly schedule uses local timezone, start inclusive/end exclusive, and previous weekday overnight',()=>{
  const c={scheduleEnabled:true,timeZone:'Asia/Yekaterinburg',days:[5],startTime:'22:00',endTime:'06:00'};
  assert.equal(withinSchedule(c,new Date('2026-11-20T17:00:00Z')),true);
  assert.equal(withinSchedule(c,new Date('2026-11-21T00:59:00Z')),true);
  assert.equal(withinSchedule(c,new Date('2026-11-21T01:00:00Z')),false);
  assert.equal(withinSchedule(c,new Date('2026-11-21T18:00:00Z')),false);
  const day={...c,startTime:'08:00',endTime:'20:00'};
  assert.equal(withinSchedule(day,new Date('2026-11-20T03:00:00Z')),true);
  assert.equal(withinSchedule(day,new Date('2026-11-20T15:00:00Z')),false);
  assert.equal(withinSchedule({...c,scheduleEnabled:false},new Date('2026-11-21T18:00:00Z')),true);
});
test('worker is read-only, matches routes regardless of WB date, and deduplicates observations',async()=>{
  const{store,admin}=init();let now=new Date();const calls=[];const date=businessDate();
  const base={transport_request_id:100,route_id:61373,supplier_id:null,car_dt:`${date}T12:00:00+05:00`};
  const fetchImpl=async(url,options)=>{calls.push(url);assert.equal(options.method,'GET');assert.equal(options.headers.Authorization,`Bearer ${testToken}`);assert.equal(options.redirect,'manual');
    if(url.endsWith('TO_DELIVERY'))return Response.json({data:[base,{...base,transport_request_id:101,route_id:66091},{...base,transport_request_id:102,car_dt:'2020-01-01T12:00:00+05:00'}]});
    return Response.json({data:{...base,transport_request_id:Number(url.split('/').pop()),request_status:'created',is_closed:false,cubature_value:90,price_per_km:100}});
  };
  try{
    addPlan(store,admin);const worker=new BotWorker(store,{fetchImpl,clock:()=>now});
    await worker.tick();assert.equal(calls.length,0);
    config(store,admin,{enabled:true});await worker.tick();assert.equal(calls.length,2);assert.equal(store.getBotStatus(admin).events.length,1);assert.equal(store.getBotStatus(admin).events[0].payload.id,100);
    const snapshot=store.getBotStatus(admin);const savedResponse=store.getBotSnapshot(snapshot.events[0].payload.snapshotId,admin);assert.equal(savedResponse.response.data.length,3);assert.equal(savedResponse.response.data[1].route_id,66091);assert.equal(savedResponse.method,'GET');assert.ok(snapshot.logs.some(e=>e.kind==='request_started'));assert.ok(snapshot.logs.some(e=>e.payload.httpStatus===200));
    assert.ok(snapshot.events[0].payload.curl.includes('"vehicle":2,"driver":1'));assert.ok(snapshot.events[0].payload.curl.includes('$env:WB_TOKEN'));assert.equal(JSON.stringify(snapshot).includes(testToken),false);
    await worker.tick();assert.equal(calls.length,2);
    now=new Date(now.getTime()+61000);await worker.tick();assert.equal(calls.length,2);assert.equal(store.getBotStatus(admin).events.length,1);
    config(store,admin,{enabled:false,token:''});worker.changed();await worker.tick();assert.equal(calls.length,2);
  }finally{store.close();}
});
test('no plans and outside schedule make no requests; denied token disables the bot',async()=>{
  const{store,admin}=init();let calls=0;const worker=new BotWorker(store,{fetchImpl:async()=>{calls++;return new Response('',{status:401});}});
  try{
    config(store,admin,{enabled:true});await worker.tick();assert.equal(calls,0);assert.equal(store.getBotStatus(admin).runtime.state,'no_plans');
    addPlan(store,admin);config(store,admin,{enabled:false});config(store,admin,{enabled:true,scheduleEnabled:true,days:[1],startTime:'01:00',endTime:'02:00'});
    assert.equal(store.getBotSettings(admin).scheduleEnabled,false);
    config(store,admin,{enabled:true,scheduleEnabled:false});await worker.tick();assert.equal(calls,1);assert.equal(store.getBotSettings(admin).enabled,false);
  }finally{store.close();}
});
test('disabling during an in-flight request aborts it and prevents late candidate records',async()=>{
  const{store,admin}=init();let finish;let abortedSignal;
  try{
    addPlan(store,admin);config(store,admin,{enabled:true});
    const worker=new BotWorker(store,{fetchImpl:(url,options)=>{abortedSignal=options.signal;return new Promise(resolve=>{finish=resolve;});}});
    const pending=worker.tick();await new Promise(resolve=>setImmediate(resolve));
    config(store,admin,{enabled:false});worker.changed();await worker.tick();assert.equal(abortedSignal.aborted,true);
    finish(Response.json({data:[]}));await pending;assert.equal(store.getBotStatus(admin).events.length,0);
  }finally{store.close();}
});

test('rate limits respect Retry-After and a malformed snapshot cannot erase recorded candidates',async()=>{
  const{store,admin}=init();let now=new Date();let calls=0,mode='good';const date=businessDate();
  const row={transport_request_id:100,route_id:61373,car_dt:`${date}T12:00:00+05:00`,supplier_id:null};
  const worker=new BotWorker(store,{clock:()=>now,fetchImpl:async url=>{
    calls++;
    if(mode==='rate')return new Response('',{status:429,headers:{'Retry-After':'180'}});
    if(mode==='broken')return Response.json({error:'unexpected'});
    return Response.json({data:url.endsWith('TO_DELIVERY')?[row]:{...row,request_status:'created',is_closed:false}});
  }});
  try{
    addPlan(store,admin);config(store,admin,{enabled:true});await worker.tick();
    assert.equal(store.getBotStatus(admin).events.length,1);
    addPlan(store,admin);now=new Date(now.getTime()+61000);mode='broken';await worker.tick();
    assert.equal(store.db.prepare('SELECT active FROM bot_observations WHERE id=100').get().active,1);
    now=new Date(now.getTime()+61000);mode='rate';await worker.tick();const before=calls;
    assert.ok(Date.parse(store.getBotStatus(admin).runtime.nextPollAt)>=now.getTime()+180000);
    now=new Date(now.getTime()+61000);await worker.tick();assert.equal(calls,before);
    assert.equal(store.getBotSettings(admin).enabled,true);
  }finally{store.close();}
});



test('preview uses validated IDs, never embeds credentials and refuses unconfirmed trailer payload',()=>{
  assert.ok(previewCurl(123,{driver_id:4,vehicle_id:5,trailer_id:null}).includes('/123/take-by-supplier'));
  assert.equal(previewCurl(123,{driver_id:4,vehicle_id:5,trailer_id:6}),null);
  assert.throws(()=>previewCurl('123;other',{driver_id:4,vehicle_id:5}));
});

test('assigned and non-created cards never become candidates or curl previews',async()=>{
 const {store,admin}=init();const date=businessDate();const base={route_id:61373,car_dt:date+'T12:00:00+05:00'};const calls=[];
 try{addPlan(store,admin);config(store,admin,{enabled:true});const worker=new BotWorker(store,{fetchImpl:async(url,options)=>{calls.push(url);assert.equal(options.method,'GET');return Response.json({data:url.endsWith('TO_DELIVERY')?[{...base,transport_request_id:100,supplier_id:5},{...base,transport_request_id:101,supplier_id:null}]:{...base,transport_request_id:101,supplier_id:null,request_status:'cancelled',is_closed:false}});}});await worker.tick();const status=store.getBotStatus(admin);assert.equal(calls.length,2);assert.equal(status.runtime.candidates,0);assert.equal(status.events.length,0);assert.equal(status.logs.some(e=>e.kind==='curl_preview'),false);}finally{store.close();}
});

test('saved off state immediately overrides old waiting runtime',()=>{
 const {store,admin}=init();try{config(store,admin,{enabled:true});store.setBotRuntime({state:'waiting',nextPollAt:new Date(Date.now()+60000).toISOString()});config(store,admin,{enabled:false});const status=store.getBotStatus(admin);assert.equal(status.runtime.state,'stopped');assert.equal(status.runtime.nextPollAt,null);config(store,admin,{enabled:true});assert.equal(store.getBotStatus(admin).runtime.state,'starting');}finally{store.close();}
});

test('full response snapshots persist, share one copy per event batch and require admin',async()=>{
 const folder=await mkdtemp(join(tmpdir(),'wb-snapshot-'));const file=join(folder,'portal.sqlite');let {store,admin}=init(file);
 try{const candidates=[{id:10,routeId:61373},{id:11,routeId:65522}];const response={data:[{transport_request_id:10,extra:{arbitrary:'unchanged'}}],meta:{count:1}};const input={receivedAt:new Date().toISOString(),response};assert.equal(store.recordBotCandidates(candidates,input),2);const events=store.getBotStatus(admin).events;const id=events[0].payload.snapshotId;assert.equal(id,events[1].payload.snapshotId);assert.deepEqual(store.getBotSnapshot(id,admin),input);assert.throws(()=>store.getBotSnapshot(id,{role:'logist'}));assert.equal(store.recordBotCandidates(candidates,input),0);assert.equal(store.db.prepare('SELECT count(*) AS n FROM bot_snapshots').get().n,1);store.close();({store,admin}=init(file));assert.deepEqual(store.getBotSnapshot(id,admin),input);}finally{store.close();await rm(folder,{recursive:true,force:true});}
});

test('observation starts on chosen date, accepts WB dates across midnight and stops after finding',async()=>{
 const {store,admin}=init();const date=businessDate();let now=new Date(date+'T12:00:00+05:00');let calls=0;
 try{addPlan(store,admin);config(store,admin,{enabled:true});const worker=new BotWorker(store,{clock:()=>now,fetchImpl:async url=>{calls++;const row={transport_request_id:636001,route_id:61373,supplier_id:null,car_dt:date+'T22:05:40+03:00'};return Response.json({data:url.endsWith('TO_DELIVERY')?[row]:{...row,request_status:'created',is_closed:false}});}});
 now=new Date(now.getTime()-86400000);await worker.tick();assert.equal(calls,0);
 now=new Date(now.getTime()+86400000);await worker.tick();assert.equal(calls,2);assert.equal(store.getBotStatus(admin).runtime.candidates,1);
 now=new Date(now.getTime()+86400000);await worker.tick();assert.equal(calls,2);assert.equal(store.requests()[0].status,'found');
 }finally{store.close();}
});

test('acceptance outcomes distinguish verified assignment from HTTP success and retain WB explanation',()=>{
 const {store,admin}=init();try{
 const expected={driverId:12,vehicleId:34};
 const failed=store.recordAcceptanceResult({id:900,routeId:61373,httpStatus:409,response:{success:false,error:{message:'Выбранный маршрут нельзя взять в работу.'}},expected});assert.equal(failed.kind,'acceptance_error');assert.equal(failed.payload.message,'Выбранный маршрут нельзя взять в работу.');
 assert.equal(store.recordAcceptanceResult({id:900,httpStatus:200,response:{success:true},expected}).kind,'acceptance_error');
 const success=store.recordAcceptanceResult({id:900,routeId:61373,httpStatus:200,response:{data:{transport_request_id:900,supplier_id:55,driver_id:12,vehicle_id:34}},expected});assert.equal(success.kind,'acceptance_success');assert.equal(store.getBotStatus(admin).outcomes.length,1);assert.equal(store.getBotStatus(admin).outcomes[0].kind,'acceptance_success');assert.ok(store.getBotStatus(admin).logs.some(e=>e.kind==='acceptance_error'));
 }finally{store.close();}
});

test('successful assignment alerts only plan owner once and remains until their acknowledgement',()=>{
 const {store,admin}=init();try{addPlan(store,admin);const plan=store.requests()[0];const other=store.addUser({username:'other',name:'Other',password:'password-12345'},admin);const expected={planId:plan.id,driverId:plan.driver_id,vehicleId:plan.vehicle_id};const data={id:777,routeId:plan.route_id,httpStatus:200,expected,response:{data:{transport_request_id:777,route_id:plan.route_id,supplier_id:10,driver_id:plan.driver_id,vehicle_id:plan.vehicle_id}}};
 store.recordAcceptanceResult({...data,httpStatus:409,response:{error:{message:'Conflict'}}});assert.equal(store.userAlerts(admin)[0].payload.acceptanceError,true);store.acknowledgeAlert(store.userAlerts(admin)[0].id,admin);
 store.recordAcceptanceResult(data);store.recordAcceptanceResult(data);assert.equal(store.userAlerts(admin).length,1);assert.equal(store.userAlerts(other).length,0);const alert=store.userAlerts(admin)[0];assert.equal(alert.payload.planId,plan.id);assert.throws(()=>store.acknowledgeAlert(alert.id,other));assert.equal(store.userAlerts(admin).length,1);store.acknowledgeAlert(alert.id,admin);assert.equal(store.userAlerts(admin).length,0);store.recordAcceptanceResult(data);assert.equal(store.userAlerts(admin).length,0);
 }finally{store.close();}
});

test('test alerts use same owner inbox without recording acceptance or changing plans',()=>{
 const {store,admin}=init();try{addPlan(store,admin);const plan=store.requests()[0];const logist=store.addUser({username:'tester',name:'Tester',password:'password-12345'},admin);assert.throws(()=>store.createTestAlert(plan.id,logist));
 const before=JSON.stringify(store.requests());store.createTestAlert(plan.id,admin);const alerts=store.userAlerts(admin);assert.equal(alerts.length,1);assert.equal(alerts[0].payload.test,true);assert.equal(alerts[0].payload.planId,plan.id);assert.equal(store.getBotStatus(admin).outcomes.length,0);assert.equal(JSON.stringify(store.requests()),before);store.acknowledgeAlert(alerts[0].id,admin);assert.equal(store.userAlerts(admin).length,0);store.createTestAlert(null,admin);assert.equal(store.userAlerts(admin)[0].payload.test,true);
 }finally{store.close();}
});

test('legacy phone in company ID is removed before WB requests and cannot be saved again',()=>{
 const store=openStore(':memory:');try{const admin=store.addUser({username:'migration',name:'Admin',password:'testing-password-123'},null,true);
 const bad={...store.getBotSettings(admin),supplierId:79025981410,enabled:true,acceptanceEnabled:true};store.db.prepare("INSERT INTO settings(key,value) VALUES('bot_config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(bad));
 // Recreate the bot store against the same database, as on process restart.
 const migrated=createBotStore({db:store.db,file:':memory:',timeZone:store.timeZone,audit:()=>{},transaction:fn=>fn(),fail:(status,message)=>{throw new Error(message);}});
 assert.equal(migrated.botConfig().supplierId,0);assert.equal(migrated.botConfig().enabled,false);assert.equal(migrated.botConfig().acceptanceEnabled,true);
 assert.throws(()=>migrated.saveBotSettings({...migrated.getBotSettings(admin),supplierId:79025981410},admin),/телефона/);
 }finally{store.close();}
});

test('aggression accepts 1–60 checks per minute, stores fractional intervals and locks running configuration',()=>{
 const {store,admin}=init();try{
 for(const rate of [1,4,7,60]){const saved=store.saveBotSettings({...store.getBotSettings(admin),requestsPerMinute:rate,token:testToken},admin);assert.equal(saved.requestsPerMinute,rate);assert.equal(store.botConfig().intervalSeconds,60/rate);}
 for(const rate of [0,61,1.5,'4'])assert.throws(()=>store.saveBotSettings({...store.getBotSettings(admin),requestsPerMinute:rate},admin),/Агрессивность/);
 const current=store.getBotSettings(admin);store.saveBotSettings({...current,enabled:true,token:''},admin);
 for(const changed of [{requestsPerMinute:4},{supplierId:10095401},{acceptanceEnabled:true,supplierId:10095401},{token:'replacement-token-test'},{clearToken:true}])assert.throws(()=>store.saveBotSettings({...store.getBotSettings(admin),...changed,enabled:false},admin),/Сначала выключите/);
 const stopped=store.saveBotSettings({...store.getBotSettings(admin),enabled:false,token:''},admin);assert.equal(stopped.enabled,false);
 const saved=store.saveBotSettings({...stopped,requestsPerMinute:4,supplierId:10095401,acceptanceEnabled:true,token:'replacement-token-test'},admin);assert.equal(saved.intervalSeconds,15);assert.equal(store.botConfig().token,'replacement-token-test');assert.equal(saved.supplierId,10095401);assert.equal(saved.acceptanceEnabled,true);
 }finally{store.close();}
});

test('legacy interval can always be stopped without changing running settings',()=>{
 const {store,admin}=init();try{config(store,admin,{enabled:true});const value=store.botConfig();delete value.token;delete value.requestsPerMinute;value.intervalSeconds=17;store.db.prepare("UPDATE settings SET value=? WHERE key='bot_config'").run(JSON.stringify(value));const stopped=store.saveBotSettings({...store.getBotSettings(admin),enabled:false,token:''},admin);assert.equal(stopped.enabled,false);assert.equal(stopped.intervalSeconds,17);}finally{store.close();}
});

test('one forbidden detail does not stop list monitoring or authorize acceptance; retries are cooled down',async()=>{
 const {store,admin}=init();let now=new Date(),blockedCalls=0;const base={route_id:61373,supplier_id:null,car_dt:businessDate()+'T12:00:00+05:00'};
 try{addPlan(store,admin);config(store,admin,{enabled:true});const worker=new BotWorker(store,{clock:()=>now,fetchImpl:async(url,options)=>{assert.equal(options.method,'GET');if(url.endsWith('TO_DELIVERY'))return Response.json({data:[{...base,transport_request_id:100},{...base,transport_request_id:101}]});if(url.endsWith('/100')){blockedCalls++;return Response.json({error:{message:'Forbidden '+testToken}},{status:403});}return Response.json({data:{...base,transport_request_id:101,request_status:'created',is_closed:false}});}});
 await worker.tick();let status=store.getBotStatus(admin);assert.equal(store.botConfig().enabled,true);assert.equal(status.runtime.candidates,1);assert.equal(status.runtime.deniedCards,1);assert.match(status.runtime.warning,/мониторинг остальных/);assert.equal(status.events[0].payload.id,101);assert.equal(status.events.some(e=>e.payload.id===100),false);const denied=status.logs.find(e=>e.kind==='card_access_denied');assert.equal(denied.payload.httpStatus,403);assert.equal(JSON.stringify(status).includes(testToken),false);
 addPlan(store,admin);now=new Date(now.getTime()+61000);await worker.tick();assert.equal(blockedCalls,1);addPlan(store,admin);now=new Date(now.getTime()+300000);await worker.tick();assert.equal(blockedCalls,2);
 }finally{store.close();}
});
test('forbidden list and unauthorized detail still stop monitoring with specific explanations',async()=>{
 for(const code of [401,403]){const {store,admin}=init();try{addPlan(store,admin);config(store,admin,{enabled:true});const worker=new BotWorker(store,{fetchImpl:async()=>Response.json({error:{message:'Access denied'}},{status:code})});await worker.tick();assert.equal(store.botConfig().enabled,false);assert.match(store.getBotStatus(admin).runtime.error,new RegExp('HTTP '+code));}finally{store.close();}}
 const {store,admin}=init();try{addPlan(store,admin);config(store,admin,{enabled:true});const worker=new BotWorker(store,{fetchImpl:async url=>url.endsWith('TO_DELIVERY')?Response.json({data:[{transport_request_id:100,route_id:61373,supplier_id:null}]}):Response.json({error:{message:'Unauthorized'}},{status:401})});await worker.tick();assert.equal(store.botConfig().enabled,false);assert.match(store.getBotStatus(admin).runtime.error,/401/);}finally{store.close();}
});

test('list network failures retry 20 seconds after failure without escalating to minute-long pauses',async()=>{
 const {store,admin}=init();let now=new Date(),calls=0,broken=true;
 try{addPlan(store,admin);config(store,admin,{enabled:true,requestsPerMinute:12});
 const worker=new BotWorker(store,{clock:()=>now,fetchImpl:async()=>{calls++;if(broken)throw new Error('simulated connection failure');return Response.json({data:[]});}});
 await worker.tick();assert.equal(calls,1);assert.equal(Date.parse(store.getBotStatus(admin).runtime.nextPollAt),now.getTime()+20000);
 now=new Date(now.getTime()+19999);await worker.tick();assert.equal(calls,1);
 now=new Date(now.getTime()+1);await worker.tick();assert.equal(calls,2);assert.equal(Date.parse(store.getBotStatus(admin).runtime.nextPollAt),now.getTime()+20000);
 broken=false;now=new Date(now.getTime()+20000);await worker.tick();assert.equal(calls,3);assert.equal(worker.failures,0);
 }finally{store.close();}
});
