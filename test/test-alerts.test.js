import test from 'node:test';
import assert from 'node:assert/strict';
import {openStore,businessDate} from '../src/store.js';
function setup(){
 const store=openStore(':memory:'),user=store.addUser({username:'root',name:'Admin',password:'testing-password-123'},null,true);
 store.importDirectory({transport:{drivers:[{id:1,name:'Driver'}],vehicles:[{id:2,name:'Truck'}],trailers:[]}},user.id);
 store.saveRequest({routeId:65522,serviceDate:businessDate(),driverId:1,vehicleId:2,priority:1},user);
 return {store,user};
}
test('success scenario emits a green test alert with bot disabled',()=>{
 const {store,user}=setup();try{store.createTestAlert(null,user,user.id,'success');const p=store.userAlerts(user)[0].payload;assert.equal(p.test,true);assert.equal(p.testSuccess,true);assert.equal(p.acceptanceError,undefined);assert.equal(store.botConfig().enabled,false);}finally{store.close();}
});
test('error then success waits 30 seconds and replaces the red alert without touching real requests',()=>{
 const {store,user}=setup();try{const before=JSON.stringify(store.requests()),config=JSON.stringify(store.botConfig());store.createTestAlert(null,user,user.id,'error_success');let alerts=store.userAlerts(user);const p=alerts[0].payload;assert.equal(p.retryRound,1);assert.equal(p.acceptanceError,true);store.advanceTestScenarios(p.retryAt-1);assert.equal(store.userAlerts(user)[0].id,alerts[0].id);store.advanceTestScenarios(p.retryAt);alerts=store.userAlerts(user);assert.equal(alerts.length,1);assert.equal(alerts[0].payload.testSuccess,true);assert.equal(JSON.stringify(store.requests()),before);assert.equal(JSON.stringify(store.botConfig()),config);assert.equal(store.db.prepare('SELECT count(*) n FROM acceptance_attempts').get().n,0);}finally{store.close();}
});
test('three error rounds stop the simulation; early retry and stale actions are isolated',()=>{
 const {store,user}=setup();try{const before=JSON.stringify(store.requests());store.createTestAlert(null,user,user.id,'three_errors');const first=store.userAlerts(user)[0];store.testScenarioAction(first.id,'retry',user);store.advanceTestScenarios();let current=store.userAlerts(user)[0];assert.equal(current.payload.retryRound,2);assert.equal(store.testScenarioAction(first.id,'cancel',user).stale,true);store.advanceTestScenarios(current.payload.retryAt);current=store.userAlerts(user)[0];assert.equal(current.payload.retryRound,3);assert.equal(current.payload.retryState,'exhausted');store.advanceTestScenarios(Date.now()+3600000);assert.equal(store.userAlerts(user)[0].id,current.id);assert.equal(JSON.stringify(store.requests()),before);}finally{store.close();}
});
test('cancel and starting another scenario close only test alerts; invalid scenarios are rejected',()=>{
 const {store,user}=setup();try{store.db.prepare('INSERT INTO acceptance_alerts(user_id,request_id,payload,created_at) VALUES(?,?,?,?)').run(user.id,12345,JSON.stringify({id:12345,acceptanceError:true}),new Date().toISOString());store.createTestAlert(null,user,user.id,'three_errors');const first=store.userAlerts(user).find(a=>a.payload.test);store.testScenarioAction(first.id,'cancel',user);store.advanceTestScenarios(Date.now()+60000);assert.equal(store.userAlerts(user).length,1);store.createTestAlert(null,user,user.id,'error_success');store.createTestAlert(null,user,user.id,'three_errors');assert.equal(store.userAlerts(user).filter(a=>a.payload.test).length,1);assert.throws(()=>store.createTestAlert(null,user,user.id,'invalid'),/Неизвестный/);assert.equal(store.requests()[0].status,'waiting');}finally{store.close();}
});
