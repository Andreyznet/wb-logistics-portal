import test from 'node:test';
import assert from 'node:assert/strict';
import {openStore} from '../src/store.js';
import {parseRoutecarPage} from '../src/directory-api.js';
import {parseRemainders,routeOffices,createRemainders,REMAINDERS_URL} from '../src/remainders.js';
const payload={data:[{src_office_id:507,route_legs:[{dst_office_id:300862,contents:[{container_count:0,shk_count:0}]}]},{src_office_id:50181287,total_container_count:627,dt:'2026-11-27T20:39:22Z',route_legs:[{dst_office_id:300862,contents:[{container_count:32,shk_count:4333}]},{dst_office_id:218616,contents:[{container_count:27,shk_count:5331},{container_count:4,shk_count:732}]},{dst_office_id:123,contents:[{container_count:0,shk_count:0}]}]}]};
test('remainders match source and destination, sum transit contents, preserve zero and reject invalid counts',()=>{
 const data=parseRemainders(payload);assert.equal(data['50181287:300862'].containers,32);assert.equal(data['50181287:300862'].shk,4333);assert.equal(data['50181287:218616'].containers,31);assert.equal(data['50181287:218616'].shk,6063);assert.equal(data['50181287:123'].containers,0);assert.equal(data['50181287:999'],undefined);
 const invalid=structuredClone(payload);invalid.data[0].route_legs[0].contents[0].container_count=null;assert.throws(()=>parseRemainders(invalid));
 const duplicate=structuredClone(payload);duplicate.data.push(payload.data[1]);assert.equal(parseRemainders(duplicate)['50181287:300862'],null);
});
test('route metadata survives catalog caching; old two-office labels work without WB calls',()=>{
 const store=openStore(':memory:');try{const rows=parseRoutecarPage({data:{routecars:[{routecar_id:'65522',routecar_name:'Маршрут',src_office_id:50181287,dst_office_ids:[300862]}]},meta:{has_next:false}}).rows;store.cacheCatalogRows('route',rows);const saved=JSON.parse(store.db.prepare("SELECT payload FROM catalog WHERE kind='route'").get().payload);assert.deepEqual(routeOffices(saved),[50181287,300862]);assert.deepEqual(routeOffices({name:'СЦ Новосибирск 4 (50181287), СЦ Абакан 2 (300862)'}),[50181287,300862]);assert.equal(routeOffices({name:'Неизвестный маршрут'}),null);assert.equal(routeOffices({src_office_id:1,dst_office_ids:[2,3],name:'А (1), Б (2)'}),null);}finally{store.close();}
});
test('manual shared report cache coalesces, persists across services, expires and retains data after HTTP errors',async()=>{
 const store=openStore(':memory:');try{const admin=store.addUser({username:'admin',name:'Admin',password:'testing-password-123'},null,true);store.saveBotSettings({...store.getBotSettings(admin),supplierId:10095401,token:'test-token-value'},admin);store.cacheCatalogRows('route',[{id:65522,name:'А (50181287), Б (300862)'},{id:1,name:'А (50181287), Б (999)'}]);let time=1000000,calls=0,status=200;
 const fetchImpl=async(url,options)=>{calls++;assert.equal(url,REMAINDERS_URL);assert.equal(options.method,'GET');assert.equal(options.headers.Authorization,'Bearer test-token-value');return new Response(JSON.stringify(payload),{status,headers:{'content-type':'application/json'}});};
 const service=createRemainders(store,{fetchImpl,clock:()=>time});assert.equal(service.snapshot().data[65522],null);assert.equal(calls,0);const [a,b]=await Promise.all([service.refresh(),service.refresh()]);assert.deepEqual(a,b);assert.equal(a.data[65522].containers,32);assert.equal(a.data[1],null);assert.equal(calls,1);await service.refresh();assert.equal(calls,1);
 const second=createRemainders(store,{fetchImpl,clock:()=>time});await second.refresh();assert.equal(calls,1);time+=900001;assert.equal(service.snapshot().stale,true);status=503;await assert.rejects(()=>service.refresh(),/HTTP 503/);assert.equal(service.snapshot().data[65522].containers,32);await assert.rejects(()=>service.refresh(),/30 секунд/);assert.equal(calls,2);
 store.saveBotSettings({...store.getBotSettings(admin),token:'different-token-value'},admin);assert.equal(service.snapshot().data[65522],null);
 }finally{store.close();}
});

test('HTTP stock endpoints require request access and use one shared WB fetch for all roles',async()=>{
 const {createPortal}=await import('../src/server.js');const store=openStore(':memory:');const admin=store.addUser({username:'admin',name:'Admin',password:'testing-password-123'},null,true);store.saveBotSettings({...store.getBotSettings(admin),token:'test-token-value'},admin);store.cacheCatalogRows('route',[{id:65522,name:'А (50181287), Б (300862)'}]);const users=[admin,store.addUser({username:'manager',name:'Manager',password:'testing-password-123',role:'admin'},admin),store.addUser({username:'logist',name:'Logist',password:'testing-password-123',role:'logist'},admin)];let calls=0;const server=createPortal({store,directoryFetch:async()=>{calls++;return new Response(JSON.stringify(payload),{headers:{'content-type':'application/json'}});}});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
 try{assert.equal((await fetch(origin+'/api/requests/remainders')).status,401);for(const user of users){const headers={Cookie:'portal_session='+store.createSession(user.id),Origin:origin,'Content-Type':'application/json'};assert.equal((await fetch(origin+'/api/requests/remainders',{headers})).status,200);const res=await fetch(origin+'/api/requests/remainders/refresh',{method:'POST',headers,body:'{}'});assert.equal(res.status,user===admin?200:429);if(user!==admin)continue;const result=await res.json();assert.equal(result.data[65522].containers,32);assert.equal(JSON.stringify(result).includes('test-token-value'),false);}assert.equal(calls,1);
 store.db.prepare("INSERT INTO settings(key,value) VALUES('role_permissions',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({logist:{requests:false}}));const headers={Cookie:'portal_session='+store.createSession(users[2].id)};assert.equal((await fetch(origin+'/api/requests/remainders',{headers})).status,403);
 }finally{await new Promise(resolve=>server.close(resolve));store.close();}
});

test('automatic refresh runs once per 15 minutes only with active plans; errors back off and manual refresh postpones schedule',async()=>{
 const store=openStore(':memory:');let service;try{const admin=store.addUser({username:'admin',name:'Admin',password:'testing-password-123'},null,true);store.saveBotSettings({...store.getBotSettings(admin),token:'test-token-value'},admin);store.cacheCatalogRows('route',[{id:65522,name:'А (50181287), Б (300862)'}]);let time=1000000,calls=0,status=200;
 service=createRemainders(store,{clock:()=>time,fetchImpl:async()=>{calls++;return new Response(JSON.stringify(payload),{status,headers:{'content-type':'application/json'}});}});service.start();await service.autoRefresh();assert.equal(calls,0);assert.equal(service.snapshot().nextRefreshAt,null);
 store.db.prepare("INSERT INTO requests(route_id,service_date,driver_id,vehicle_id,driver_label,vehicle_label,status,created_by,created_at,updated_at) VALUES(65522,'2026-11-28',1,2,'Driver','Truck','waiting',?,?,?)").run(admin.id,'2026-11-28','2026-11-28');await service.autoRefresh();assert.equal(calls,1);assert.equal(service.snapshot().nextRefreshAt,time+900000);time+=899999;await service.autoRefresh();assert.equal(calls,1);time++;status=503;await service.autoRefresh();assert.equal(calls,2);assert.equal(service.snapshot().nextRefreshAt,time+900000);time+=60000;await service.autoRefresh();assert.equal(calls,2);assert.equal(service.snapshot().fetchedAt,1000000);
 status=200;await service.refresh();assert.equal(calls,3);assert.equal(service.snapshot().nextRefreshAt,time+900000);store.db.prepare("UPDATE requests SET status='paused'").run();time+=900000;await service.autoRefresh();assert.equal(calls,3);assert.equal(service.snapshot().nextRefreshAt,null);service.stop();assert.equal(service.snapshot().nextRefreshAt,null);
 }finally{service?.stop();store.close();}
});

test('forced refresh bypasses fresh cache but coalesces and limits requests to one per 30 seconds',async()=>{
 const store=openStore(':memory:');try{const admin=store.addUser({username:'admin',name:'Admin',password:'testing-password-123'},null,true);store.saveBotSettings({...store.getBotSettings(admin),token:'test-token-value'},admin);let time=1000000,calls=0;
 const service=createRemainders(store,{clock:()=>time,fetchImpl:async()=>{calls++;return new Response(JSON.stringify(payload),{headers:{'content-type':'application/json'}});}});
 await service.refresh();await assert.rejects(()=>service.refresh({force:true}),/30 секунд/);assert.equal(calls,1);time+=30000;await Promise.all([service.refresh({force:true}),service.refresh({force:true})]);assert.equal(calls,2);assert.equal(service.snapshot().fetchedAt,time);await service.refresh();assert.equal(calls,2);
 }finally{store.close();}
});

test('remainder interval defaults to 15, validates 1–60, persists for managers and preserves old clients',()=>{
 const store=openStore(':memory:');try{const root=store.addUser({username:'root',name:'Admin',password:'testing-password-123'},null,true),manager=store.addUser({username:'manager',name:'Manager',password:'testing-password-123',role:'admin'},root);assert.equal(store.getBotSettings(root).remaindersIntervalMinutes,15);
 for(const invalid of [0,61,1.5,'5',null])assert.throws(()=>store.saveBotSettings({...store.getBotSettings(manager),remaindersIntervalMinutes:invalid},manager),/от 1 до 60/);
 for(const minutes of [1,60,15]){store.saveBotSettings({...store.getBotSettings(manager),remaindersIntervalMinutes:minutes},manager);assert.equal(store.botConfig().remaindersIntervalMinutes,minutes);}
 store.saveBotSettings({...store.getBotSettings(manager),remaindersIntervalMinutes:7},manager);const legacy={...store.getBotSettings(manager)};delete legacy.remaindersIntervalMinutes;store.saveBotSettings(legacy,manager);assert.equal(store.botConfig().remaindersIntervalMinutes,7);
 }finally{store.close();}
});
test('automatic interval changes apply without restart; one-minute refresh bypasses five-minute cache',async()=>{
 const store=openStore(':memory:');try{const admin=store.addUser({username:'root',name:'Admin',password:'testing-password-123'},null,true);store.saveBotSettings({...store.getBotSettings(admin),token:'test-token-value',remaindersIntervalMinutes:1},admin);
 store.cacheCatalogRows('route',[{id:65522,name:'А (50181287), Б (300862)'}]);
 store.db.prepare("INSERT INTO requests(route_id,service_date,driver_id,vehicle_id,driver_label,vehicle_label,status,created_by,created_at,updated_at) VALUES(65522,'2026-11-28',1,2,'Driver','Truck','waiting',?,?,?)").run(admin.id,'2026-11-28','2026-11-28');let time=1000000,calls=0;const service=createRemainders(store,{clock:()=>time,fetchImpl:async()=>{calls++;return new Response(JSON.stringify(payload),{headers:{'content-type':'application/json'}});}});
 await service.autoRefresh();assert.equal(calls,1);time+=59999;await service.autoRefresh();assert.equal(calls,1);time++;await service.autoRefresh();assert.equal(calls,2);assert.equal(service.snapshot().autoRefreshMinutes,1);
 store.saveBotSettings({...store.getBotSettings(admin),remaindersIntervalMinutes:60},admin);time+=60000;await service.autoRefresh();assert.equal(calls,2);assert.equal(service.snapshot().autoRefreshMinutes,60);time+=59*60000;await service.autoRefresh();assert.equal(calls,3);
 }finally{store.close();}
});

test('successful acceptance freezes containers per plan; future reports and duplicate success cannot replace snapshot',async()=>{
 const {createHash}=await import('node:crypto');const store=openStore(':memory:');try{const admin=store.addUser({username:'root',name:'Admin',password:'testing-password-123'},null,true);store.saveBotSettings({...store.getBotSettings(admin),token:'test-token-value',supplierId:10},admin);store.cacheCatalogRows('driver',[{id:1,name:'Driver'}]);store.cacheCatalogRows('vehicle',[{id:2,name:'Truck'}]);store.cacheCatalogRows('route',[{id:65522,name:'А (50181287), Б (300862)'}]);const plan=store.saveRequest({routeId:65522,serviceDate:'2099-11-28',driverId:1,vehicleId:2,priority:1},admin);
 const write=containers=>store.db.prepare("INSERT INTO settings(key,value) VALUES('remainders_cache',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({scope:createHash('sha256').update('test-token-value:10').digest('hex'),fetchedAt:Date.now()-1000,data:{'50181287:300862':{containers}}}));
 const result={id:100,routeId:65522,httpStatus:200,response:{data:{transport_request_id:100,route_id:65522,supplier_id:10,driver_id:1,vehicle_id:2}},expected:{planId:plan.id,driverId:1,vehicleId:2,supplierId:10,routeId:65522}};
 write(32);store.recordAcceptanceResult(result);const frozen=store.requests()[0].accepted_remainders;assert.equal(frozen.containers,32);write(99);store.recordAcceptanceResult(result);assert.deepEqual(store.requests()[0].accepted_remainders,frozen);
 store.db.prepare('UPDATE requests SET accepted_remainders=NULL WHERE id=?').run(plan.id);store.recordAcceptanceResult(result);assert.equal(store.requests()[0].accepted_remainders,null,'legacy successful records must not be backfilled with current stock');
 }finally{store.close();}
});
test('stock snapshot distinguishes zero from unavailable and rejects another company cache',async()=>{
 const {captureRemainders}=await import('../src/remainder-snapshot.js');const {createHash}=await import('node:crypto');const store=openStore(':memory:');try{store.cacheCatalogRows('route',[{id:65522,name:'А (1), Б (2)'}]);const config={token:'secret',supplierId:10},scope=createHash('sha256').update('secret:10').digest('hex');assert.equal(captureRemainders(store.db,config,65522,2000).containers,null);store.db.prepare("INSERT INTO settings(key,value) VALUES('remainders_cache',?)").run(JSON.stringify({scope,fetchedAt:1000,data:{'1:2':{containers:0}}}));assert.equal(captureRemainders(store.db,config,65522,2000).containers,0);assert.equal(captureRemainders(store.db,{...config,supplierId:20},65522,2000).containers,null);}finally{store.close();}
});

test('new plan reuses fresh configured cache, refreshes expired data and tolerates WB failures',async()=>{
 const store=openStore(':memory:');try{
 const admin=store.addUser({username:'admin',name:'Admin',password:'testing-password-123'},null,true);
 let time=1000000,calls=0,status=200;
 const service=createRemainders(store,{clock:()=>time,fetchImpl:async()=>{calls++;return new Response(JSON.stringify(payload),{status,headers:{'content-type':'application/json'}});}});
 await service.refreshForNewPlan();assert.equal(calls,0);
 store.saveBotSettings({...store.getBotSettings(admin),token:'test-token-value',remaindersIntervalMinutes:1},admin);
 await Promise.all([service.refreshForNewPlan(),service.refreshForNewPlan()]);assert.equal(calls,1);
 time+=59999;await service.refreshForNewPlan();assert.equal(calls,1);
 time++;await service.refreshForNewPlan();assert.equal(calls,2);
 time+=60000;status=503;const saved=await service.refreshForNewPlan();assert.equal(calls,3);assert.equal(saved.stale,true);assert.equal(saved.fetchedAt,time-60000);
 await service.refreshForNewPlan();assert.equal(calls,3);
 }finally{store.close();}
});

function routeFixture(){
 const store=openStore(':memory:');const admin=store.addUser({username:'root',name:'Root',password:'testing-password-123'},null,true);
 store.saveBotSettings({...store.getBotSettings(admin),token:'test-token-value'},admin);
 store.cacheCatalogRows('route',[{id:65522,name:'А (50181287), Б (300862)'},{id:65523,name:'А (50181287), В (218616)'}]);
 for(const id of [65522,65523])store.db.prepare("INSERT INTO requests(route_id,service_date,driver_id,vehicle_id,driver_label,vehicle_label,status,created_by,created_at,updated_at) VALUES(?,'2026-11-28',1,2,'Driver','Truck','waiting',?,?,?)").run(id,admin.id,'2026-11-28','2026-11-28');
 let time=1000000,calls=0,count=32;
 const service=createRemainders(store,{clock:()=>time,fetchImpl:async()=>{calls++;const body=structuredClone(payload);body.data[1].route_legs[0].contents[0].container_count=count;return new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});}});
 return {store,service,advance:ms=>time+=ms,count:value=>count=value,get time(){return time;},get calls(){return calls;}};
}
test('directions keep independent values, timestamps and automatic deadlines across service restarts',async()=>{
 const f=routeFixture();try{
 await f.service.refresh({force:true,routeId:65522});const first=f.time;
 assert.equal(f.service.snapshot().data[65522].containers,32);assert.equal(f.service.snapshot().data[65523],null);
 f.advance(300000);await f.service.refresh({force:true,routeId:65523});const second=f.time;
 assert.equal(f.service.snapshot().routeMeta[65522].fetchedAt,first);assert.equal(f.service.snapshot().routeMeta[65523].fetchedAt,second);
 f.count(99);f.advance(600000);await f.service.autoRefresh();let state=f.service.snapshot();
 assert.equal(f.calls,3);assert.equal(state.data[65522].containers,99);assert.equal(state.routeMeta[65523].fetchedAt,second);
 f.advance(300000);await f.service.autoRefresh();state=f.service.snapshot();assert.equal(f.calls,4);assert.equal(state.routeMeta[65522].fetchedAt,first+900000);assert.equal(state.routeMeta[65523].fetchedAt,second+900000);
 const restored=createRemainders(f.store,{clock:()=>f.time,fetchImpl:async()=>{throw new Error('No request expected');}});assert.deepEqual(restored.snapshot().routeMeta,state.routeMeta);
 }finally{f.store.close();}
});
test('simultaneous directions share one network request and paused routes are excluded from automatic updates',async()=>{
 const f=routeFixture();try{
 await Promise.all([f.service.refresh({force:true,routeId:65522}),f.service.refresh({force:true,routeId:65523})]);assert.equal(f.calls,1);
 f.advance(900000);await f.service.autoRefresh();assert.equal(f.calls,2);const at=f.time;
 f.store.db.prepare("UPDATE requests SET status='paused' WHERE route_id=65523").run();f.advance(900000);await f.service.autoRefresh();assert.equal(f.calls,3);assert.equal(f.service.snapshot().routeMeta[65523].fetchedAt,at);assert.equal(f.service.snapshot().routeMeta[65522].fetchedAt,f.time);
 }finally{f.store.close();}
});
test('creating a plan refreshes only its direction and reuses a just-received report for another direction',async()=>{
 const f=routeFixture();try{
 await f.service.refreshForNewPlan(65522);const at=f.time;assert.equal(f.calls,1);
 f.advance(1000);await f.service.refreshForNewPlan(65523);assert.equal(f.calls,1);assert.equal(f.service.snapshot().routeMeta[65523].fetchedAt,at);
 f.advance(900000);await f.service.refreshForNewPlan(65523);assert.equal(f.calls,2);assert.equal(f.service.snapshot().routeMeta[65522].fetchedAt,at);
 await assert.rejects(()=>f.service.refresh({force:true,routeId:'invalid'}),/маршрут/);assert.equal(f.calls,2);
 const {captureRemainders}=await import('../src/remainder-snapshot.js');assert.equal(captureRemainders(f.store.db,f.store.botConfig(),65522,f.time).fetchedAt,at);
 }finally{f.store.close();}
});

test('stock network failures retry after 20 seconds; rate limiting still honors Retry-After',async()=>{
 const f=routeFixture();try{
 let now=1000000,calls=0,mode='network';
 const service=createRemainders(f.store,{clock:()=>now,fetchImpl:async()=>{calls++;if(mode==='network')throw new Error('simulated outage');if(mode==='rate')return new Response('',{status:429,headers:{'Retry-After':'180'}});return Response.json(payload);}});
 await service.autoRefresh();assert.equal(calls,1);
 now+=19999;await service.autoRefresh();assert.equal(calls,1);
 now++;await service.autoRefresh();assert.equal(calls,2);
 now+=20000;mode='rate';await service.autoRefresh();assert.equal(calls,3);
 now+=20000;await service.autoRefresh();assert.equal(calls,3);
 now+=160000;mode='ok';await service.autoRefresh();assert.equal(calls,4);assert.equal(service.snapshot().data[65522].containers,32);
 }finally{f.store.close();}
});
