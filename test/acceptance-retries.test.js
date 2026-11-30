import test from 'node:test';
import assert from 'node:assert/strict';
import {openStore,businessDate} from '../src/store.js';
import {BotWorker} from '../src/bot.js';
function fixture(maxAttempts=3){
 const store=openStore(':memory:'),owner=store.addUser({username:'root',name:'Root',password:'testing-password-123'},null,true);
 store.importDirectory({transport:{drivers:[{id:1,name:'Driver'}],vehicles:[{id:2,name:'Truck'}],trailers:[]}},owner.id);
 store.saveRequest({routeId:65522,serviceDate:businessDate(),driverId:1,vehicleId:2,priority:1},owner);
 store.saveBotSettings({...store.getBotSettings(owner),enabled:true,token:'fake-token',supplierId:10,acceptanceMaxAttempts:maxAttempts,requestsPerMinute:1},owner);
 let now=new Date(),puts=0,cards=0,reply=403,onCard=null;
 const row={transport_request_id:100,route_id:65522,supplier_id:null,request_status:'created',is_closed:false,car_dt:businessDate()+'T12:00:00+05:00'};
 const worker=new BotWorker(store,{clock:()=>now,fetchImpl:async(url,options)=>{
  if(options.method==='PUT'){puts++;return reply===200?Response.json({data:{...row,supplier_id:10,driver_id:1,vehicle_id:2}}):Response.json({success:false,error:{message:'Test refusal'}},{status:reply});}
  if(url.endsWith('TO_DELIVERY'))return Response.json({data:[row]});cards++;if(onCard)await onCard();return Response.json({data:row});
 }});
 return {store,owner,worker,get puts(){return puts;},get cards(){return cards;},advance:ms=>now=new Date(now.getTime()+ms),reply:code=>reply=code,onCard:fn=>onCard=fn};
}
test('deadline bypasses normal 60-second polling; three failures pause only the plan and replace old alerts',async()=>{
 const f=fixture();try{await f.worker.tick();const first=f.store.userAlerts(f.owner)[0];assert.equal(first.payload.retryRound,1);f.advance(29999);await f.worker.tick();assert.equal(f.puts,1);f.advance(1);await f.worker.tick();assert.equal(f.puts,2);assert.equal(f.store.userAlerts(f.owner).length,1);assert.notEqual(f.store.userAlerts(f.owner)[0].id,first.id);
 f.advance(30000);await f.worker.tick();assert.equal(f.puts,3);assert.equal(f.store.requests()[0].status,'paused');assert.equal(f.store.botConfig().enabled,true);assert.equal(f.store.userAlerts(f.owner)[0].payload.retryState,'exhausted');f.advance(600000);await f.worker.tick();assert.equal(f.puts,3);
 }finally{f.store.close();}
});
test('manual retry is immediate, stale-device cancellation cannot cancel a later attempt, then cancellation is shared',async()=>{
 const f=fixture();try{await f.worker.tick();const old=f.store.userAlerts(f.owner)[0];f.store.acceptanceRetryAction(old.id,'retry',f.owner);assert.equal(f.store.userAlerts(f.owner).length,0);await f.worker.tick();assert.equal(f.puts,2);assert.equal(f.store.acceptanceRetryAction(old.id,'cancel',f.owner).stale,true);const next=f.store.userAlerts(f.owner)[0];f.store.acceptanceRetryAction(next.id,'cancel',f.owner);assert.equal(f.store.userAlerts(f.owner).length,0);assert.equal(f.store.requests()[0].status,'paused');f.advance(120000);await f.worker.tick();assert.equal(f.puts,2);
 }finally{f.store.close();}
});
test('cancellation during verification prevents the next PUT; followers cannot control someone else plan',async()=>{
 const f=fixture();try{await f.worker.tick();const alert=f.store.userAlerts(f.owner)[0],watcher=f.store.addUser({username:'watcher',name:'Watcher',role:'logist',password:'testing-password-123'},f.owner);assert.throws(()=>f.store.acceptanceRetryAction(alert.id,'cancel',watcher),/не найдено/);
 f.onCard(()=>f.store.acceptanceRetryAction(alert.id,'cancel',f.owner));f.advance(30000);await f.worker.tick();assert.equal(f.puts,1);assert.equal(f.store.requests()[0].status,'paused');
 }finally{f.store.close();}
});
test('uncertain PUT never repeats; each verification produces a new red alert, at most three rounds',async()=>{
 const f=fixture();try{f.reply(503);await f.worker.tick();assert.equal(f.store.pendingAcceptances()[0].state,'uncertain');for(let i=0;i<3;i++){f.advance(30000);await f.worker.tick();}assert.equal(f.puts,1);assert.equal(f.store.acceptanceRetryJob(100).state,'exhausted');assert.equal(f.store.requests()[0].status,'paused');assert.equal(f.store.userAlerts(f.owner)[0].payload.uncertain,true);
 }finally{f.store.close();}
});
test('successful retry replaces red alerts with one confirmed success',async()=>{
 const f=fixture();try{await f.worker.tick();f.reply(200);f.advance(30000);await f.worker.tick();assert.equal(f.puts,2);const alerts=f.store.userAlerts(f.owner);assert.equal(alerts.length,1);assert.equal(alerts[0].payload.acceptanceError,undefined);assert.ok(alerts[0].payload.acceptedAt);assert.equal(f.store.acceptanceRetryJob(100).state,'success');
 }finally{f.store.close();}
});

test('failure before PUT gets a red alert and can recover after the 30-second deadline',async()=>{
 const f=fixture();try{f.onCard(()=>{throw new Error('Disconnected');});await f.worker.tick();assert.equal(f.puts,0);assert.equal(f.store.userAlerts(f.owner)[0].payload.retryRound,1);f.onCard(null);f.reply(200);f.advance(30000);await f.worker.tick();assert.equal(f.puts,1);assert.equal(f.store.userAlerts(f.owner)[0].payload.acceptanceError,undefined);}finally{f.store.close();}
});
test('a rate-limited retry counts once, preserves uncertainty and respects the later deadline',async()=>{
 const f=fixture();try{await f.worker.tick();const first=f.store.userAlerts(f.owner)[0];f.store.acceptanceRetryAction(first.id,'retry',f.owner);f.reply(429);await f.worker.tick();assert.equal(f.puts,2);assert.equal(f.store.acceptanceRetryJob(100).round,2);assert.equal(f.store.pendingAcceptances()[0].state,'uncertain');const cards=f.cards;f.advance(30000);await f.worker.tick();assert.equal(f.cards,cards);assert.equal(f.puts,2);}finally{f.store.close();}
});

test('configured five-attempt policy ends with a manual-action notice after exactly five failures',async()=>{
 const f=fixture(5);try{for(let i=0;i<5;i++){await f.worker.tick();f.advance(30000);}assert.equal(f.puts,5);const p=f.store.userAlerts(f.owner)[0].payload;assert.equal(p.retryMaxAttempts,5);assert.equal(p.retryRound,5);assert.equal(p.manualRequired,true);assert.equal(f.store.requests()[0].status,'paused');f.advance(100000);await f.worker.tick();assert.equal(f.puts,5);}finally{f.store.close();}
});
test('one-attempt policy never schedules a second PUT',async()=>{
 const f=fixture(1);try{await f.worker.tick();assert.equal(f.store.userAlerts(f.owner)[0].payload.manualRequired,true);f.advance(30000);await f.worker.tick();assert.equal(f.puts,1);}finally{f.store.close();}
});

test('attempt setting defaults to five, validates its bounds, and cannot change while enabled',()=>{
 const store=openStore(':memory:');try{const owner=store.addUser({username:'root',name:'Root',password:'testing-password-123'},null,true);assert.equal(store.getBotSettings(owner).acceptanceMaxAttempts,5);for(const value of [0,11,1.5,'5'])assert.throws(()=>store.saveBotSettings({...store.getBotSettings(owner),acceptanceMaxAttempts:value},owner),/целое число/);store.saveBotSettings({...store.getBotSettings(owner),acceptanceMaxAttempts:7},owner);assert.equal(store.getBotSettings(owner).acceptanceMaxAttempts,7);store.saveBotSettings({...store.getBotSettings(owner),enabled:true,token:'fake-token',supplierId:10},owner);assert.throws(()=>store.saveBotSettings({...store.getBotSettings(owner),acceptanceMaxAttempts:4},owner),/Сначала выключите/);}finally{store.close();}
});
