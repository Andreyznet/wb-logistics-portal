import test from 'node:test';
import assert from 'node:assert/strict';
import {openStore} from '../src/store.js';
import {createPortal} from '../src/server.js';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const iso=days=>new Date(Date.now()-days*86400000).toISOString();
function setup(){const store=openStore(':memory:');const admin=store.addUser({username:'root',name:'Root',password:'testing-password-123'},null,true);return {store,admin};}
function log(store,id,at,payload={id:1920998,routeId:61373,httpStatus:200}){store.db.prepare('INSERT INTO bot_logs(id,kind,payload,created_at) VALUES(?,?,?,?)').run(id,'response_received',JSON.stringify(payload),at);}
test('history pages reach beyond old count limits and support date range, filtering, sorting and stable pages',()=>{
 const {store,admin}=setup();try{
 const at=iso(1);store.db.exec('BEGIN');for(let id=1;id<=2105;id++)log(store,id,at);store.db.exec('COMMIT');
 const first=store.botHistoryPage('logs',{size:100},admin);assert.equal(first.total,2105);assert.equal(first.last_page,22);assert.equal(first.data[0].id,2105);
 log(store,2106,iso(0));const last=store.botHistoryPage('logs',{page:22,size:100,maxId:first.maxId},admin);assert.equal(last.total,2105);assert.equal(last.data.at(-1).id,1);
 const range=store.botHistoryPage('logs',{from:at,to:at,q:'1920998',filters:JSON.stringify([{field:'http',value:'200'}]),sorters:JSON.stringify([{field:'id',dir:'asc'}])},admin);assert.equal(range.total,2105);assert.equal(range.data[0].id,1);
 assert.equal(store.botHistoryPage('logs',{q:'1920999'},admin).total,0);
 for(const input of [{page:0},{size:101},{from:'bad'},{from:iso(0),to:iso(1)},{sorters:'[{"field":"id; DROP TABLE users","dir":"asc"}]'},{filters:'null'}])assert.throws(()=>store.botHistoryPage('logs',input,admin));
 assert.throws(()=>store.botHistoryPage('logs',{}, {role:'admin'}),/только администратору/);
 }finally{store.close();}
});
test('retention uses 30/90 days, preserves snapshots after event deletion and protects acceptance state',()=>{
 const {store,admin}=setup();try{
 log(store,1,iso(31));log(store,2,iso(29));
 const insert=table=>{for(const [id,days]of [[1,91],[2,89]])store.db.prepare('INSERT INTO '+table+'(id,kind,payload,created_at) VALUES(?,?,?,?)').run(id,'acceptance_success',JSON.stringify({id,routeId:61373}),iso(days));};insert('bot_events');insert('bot_acceptance_results');
 for(const [id,days]of [[1,91],[2,89]])store.db.prepare('INSERT INTO bot_snapshots(id,payload,created_at) VALUES(?,?,?)').run(id,JSON.stringify({response:{data:[]}}),iso(days));
 store.db.prepare("INSERT INTO acceptance_attempts VALUES(10,1,1,2,'success',1,?,0,'{}','{}')").run(Date.now()-91*86400000);
 store.db.prepare("INSERT INTO acceptance_attempts VALUES(11,2,3,4,'uncertain',1,?,0,'{}','{}')").run(Date.now()-91*86400000);
 store.cleanupBotHistory(Date.now(),true);
 for(const table of ['bot_logs','bot_events','bot_snapshots','bot_acceptance_results'])assert.deepEqual(store.db.prepare('SELECT id FROM '+table).all().map(r=>r.id),[2]);
 const claims=store.db.prepare('SELECT * FROM acceptance_attempts ORDER BY id').all();assert.equal(claims[0].state,'success');assert.equal(claims[0].response,null);assert.equal(claims[1].response,'{}');
 store.deleteBotEvent(2,admin);store.cleanupBotHistory(Date.now(),true);assert.deepEqual(store.getBotSnapshot(2,admin),{response:{data:[]}});
 }finally{store.close();}
});
test('event page includes its acceptance result and endpoints enforce administrator access',async()=>{
 const {store,admin}=setup();const at=iso(0),payload={id:123,routeId:61373};store.db.prepare('INSERT INTO bot_events VALUES(1,?,?,?)').run('candidate_found',JSON.stringify(payload),at);store.db.prepare('INSERT INTO bot_acceptance_results VALUES(123,?,?,?)').run('acceptance_error',JSON.stringify({...payload,message:'Conflict'}),at);
 const server=createPortal({store});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
 try{
 assert.equal((await fetch(origin+'/api/bot/history/events')).status,401);
 const manager=store.addUser({username:'manager',name:'Manager',password:'testing-password-123',role:'admin'},admin);
 const logist=store.addUser({username:'logist',name:'Logist',password:'testing-password-123',role:'logist'},admin);
 store.db.prepare('UPDATE bot_events SET payload=? WHERE id=1').run(JSON.stringify({...payload,curl:'private-curl',snapshotId:99,previewNote:'private-diagnostic'}));
 for(const user of [manager,logist,admin]){
  const headers={Cookie:'portal_session='+store.createSession(user.id)};
  const response=await fetch(origin+'/api/bot/history/events',{headers});assert.equal(response.status,200);
  const body=await response.json();assert.equal(body.data[0].outcome.payload.message,'Conflict');
  const privileged=user.role==='super_admin';assert.equal(JSON.stringify(body).includes('private-curl'),privileged);assert.equal(JSON.stringify(body).includes('private-diagnostic'),privileged);
  assert.equal((await fetch(origin+'/api/bot/history/logs',{headers})).status,privileged?200:403);
  if(!privileged){
   assert.equal((await fetch(origin+'/api/bot/events/1/delete',{method:'POST',headers})).status,403);
   assert.equal((await fetch(origin+'/api/bot/snapshots/99',{headers})).status,403);
   assert.equal((await fetch(origin+'/api/bot/attempts/123',{headers})).status,403);
  }
 }
 const headers={Cookie:'portal_session='+store.createSession(admin.id)};const summary=await(await fetch(origin+'/api/bot/status?summary=1',{headers})).json();assert.deepEqual(summary.events,[]);
 }finally{await new Promise(resolve=>server.close(resolve));store.close();}
});
test('history controls convert portal time explicitly and map remote rows and filter labels',()=>{
 const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8'),block=source.slice(source.indexOf('const historyRanges='));const context=vm.createContext({URLSearchParams,Date,logNames:{poll_started:'Начало проверки'},icon:()=>'',monitorTime:v=>v,logSummary:()=>'',acceptanceMarkup:()=>'',state:{bot:{}},document:{}});vm.runInContext(block,context);
 const params=vm.runInContext("historyParams('logs',{page:1,filters:[{field:'event',value:'Начало проверки'}]})",context);assert.equal(JSON.parse(params.get('filters'))[0].value,'poll_started');
 assert.equal(new Date('2026-11-22T02:07:20+05:00').toISOString(),'2026-11-21T21:07:20.000Z');
 assert.match(vm.runInContext("historyControls('logs')",context),/datetime-local/);
 const vendorParams=vm.runInContext("historyParams('logs',{page:2,filter:[{field:'http',value:'403'}],sort:[{field:'time',dir:'asc'}]})",context);assert.equal(JSON.parse(vendorParams.get('sorters'))[0].field,'time');assert.equal(JSON.parse(vendorParams.get('filters'))[0].value,'403');
});

test('history export keeps damaged legacy payloads and reaches later pages',()=>{
 const {store,admin}=setup();try{
 const at=iso(0);store.db.exec('BEGIN');for(let id=1;id<=4200;id++)log(store,id,at);store.db.exec('COMMIT');
 store.db.prepare('UPDATE bot_logs SET payload=? WHERE id=150').run('{broken');
 const result=store.botHistoryPage('logs',{page:41,size:100},admin);
 assert.equal(result.data.length,100);assert.equal(result.data.find(r=>r.id===150).payload.rawPayload,'{broken');
 const sorted=store.botHistoryPage('logs',{sorters:JSON.stringify([{field:'http',dir:'asc'}])},admin);assert.equal(sorted.total,4200);
 assert.equal(store.botHistoryPage('logs',{filters:JSON.stringify([{field:'http',value:'200'}])},admin).total,4199);
 }finally{store.close();}
});


test('history export downloads all pages in one HTTP response and preserves filters, ordering and role redaction',async()=>{
 const {store,admin}=setup();const at=iso(0);for(let id=1;id<=1205;id++)log(store,id,at,{id,routeId:id%2?65522:61373,httpStatus:id%2?200:503});
 const snapshot=store.botHistoryExport('logs',{},admin);log(store,1206,at);assert.equal([...snapshot.rows()].length,1205,'new records must not move export boundary');
 const server=createPortal({store});let requests=0;server.on('request',()=>requests++);await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
 try{
 const headers={Cookie:'portal_session='+store.createSession(admin.id)},params=new URLSearchParams({from:at,to:at,filters:JSON.stringify([{field:'routes',value:'65522'}]),sorters:JSON.stringify([{field:'id',dir:'asc'}])});
 const response=await fetch(origin+'/portal-api/bot/history/logs/export?'+params,{headers});assert.equal(response.status,200);assert.match(response.headers.get('content-disposition'),/bot-logs.json/);const body=await response.json();assert.equal(requests,1);assert.equal(body.data.length,603);assert.equal(body.total,603);assert.equal(body.data[0].id,1);assert.equal(body.data.at(-1).id,1205);
 assert.equal((await fetch(origin+'/api/bot/history/logs/export')).status,401);
 const logist=store.addUser({username:'logist',name:'Logist',password:'testing-password-123',role:'logist'},admin),userHeaders={Cookie:'portal_session='+store.createSession(logist.id)};
 assert.equal((await fetch(origin+'/api/bot/history/logs/export',{headers:userHeaders})).status,403);
 store.db.prepare('INSERT INTO bot_events(kind,payload,created_at) VALUES(?,?,?)').run('candidate_found',JSON.stringify({id:100,routeId:65522,curl:'private-command',snapshotId:999}),at);
 const events=await(await fetch(origin+'/api/bot/history/events/export',{headers:userHeaders})).json();assert.equal(events.data.length,1);assert.equal(JSON.stringify(events).includes('private-command'),false);assert.equal(events.data[0].payload.snapshotId,undefined);
 assert.equal((await fetch(origin+'/api/bot/history/logs/export?from=bad',{headers})).status,400);
 }finally{await new Promise(r=>server.close(r));store.close();}
});

test('history download URL is one export request retaining table search, period and sort',()=>{
 const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8'),block=source.slice(source.indexOf('const historyRanges='));
 const context=vm.createContext({URLSearchParams,Date,logNames:{},document:{},state:{bot:{}}});vm.runInContext(block,context);
 vm.runInContext("historyTable=()=>({getFilters:()=>[{field:'http',value:'200'}],getSorters:()=>[{field:'time',dir:'asc'}]});historyRanges.logs={q:'65522',from:'2026-11-25T00:00:00Z'}",context);
 const url=vm.runInContext("historyExportUrl('logs')",context),parsed=new URL(url,'http://localhost');assert.equal(parsed.pathname,'/portal-api/bot/history/logs/export');assert.equal(parsed.searchParams.has('page'),false);assert.equal(parsed.searchParams.has('size'),false);assert.equal(parsed.searchParams.get('q'),'65522');assert.equal(JSON.parse(parsed.searchParams.get('sorters'))[0].dir,'asc');assert.equal(JSON.parse(parsed.searchParams.get('filters'))[0].value,'200');
});

test('incident journal retains failures and recovery, excludes routine polls and exports the same scope',()=>{
 const {store,admin}=setup();try{
 const insert=store.db.prepare('INSERT INTO bot_logs(kind,payload,created_at) VALUES(?,?,?)');
 for(const kind of ['poll_completed','request_failed','api_recovered','response_received','acceptance_error'])insert.run(kind,JSON.stringify({message:kind}),iso(0));
 const result=store.botHistoryPage('logs',{scope:'incidents'},admin);
 assert.equal(result.total,3);
 assert.deepEqual(new Set(result.data.map(row=>row.kind)),new Set(['request_failed','api_recovered','acceptance_error']));
 assert.equal([...store.botHistoryExport('logs',{scope:'incidents'},admin).rows()].length,3);
 assert.equal(store.botHistoryPage('logs',{scope:'incidents',filters:JSON.stringify([{field:'event',type:'=',value:'request_failed'}])},admin).total,1);
 assert.equal(store.botHistoryPage('logs',{},admin).total,5);
 }finally{store.close();}
});

test('history pagination counts use covering indexes and event outcome filters keep their join',()=>{
 const {store,admin}=setup();try{
 for(const table of ['bot_logs','bot_events']){
 const ordinary=store.db.prepare('EXPLAIN QUERY PLAN SELECT count(*) FROM '+table+' e WHERE e.id<=?').all(100).map(r=>r.detail).join(' ');
 assert.match(ordinary,new RegExp('COVERING INDEX '+table+'_id'));
 const filtered=store.db.prepare('EXPLAIN QUERY PLAN SELECT count(*) FROM '+table+' e WHERE e.id<=? AND e.kind=?').all(100,'request_failed').map(r=>r.detail).join(' ');
 assert.match(filtered,new RegExp('COVERING INDEX '+table+'_kind_id'));
 }
 const at=iso(0);store.db.prepare('INSERT INTO bot_events VALUES(1,?,?,?)').run('candidate_found',JSON.stringify({id:123}),at);
 store.db.prepare('INSERT INTO bot_events VALUES(2,?,?,?)').run('candidate_found',JSON.stringify({id:124}),at);
 store.db.prepare('INSERT INTO bot_acceptance_results VALUES(123,?,?,?)').run('acceptance_error',JSON.stringify({message:'Conflict'}),at);
 assert.equal(store.botHistoryPage('events',{},admin).total,2);
 const found=store.botHistoryPage('events',{filters:JSON.stringify([{field:'outcomeText',value:'Conflict'}])},admin);
 assert.equal(found.total,1);assert.equal(found.data[0].payload.id,123);
 }finally{store.close();}
});
