import test from 'node:test';import assert from 'node:assert/strict';import {openStore} from '../src/store.js';import {createPortal} from '../src/server.js';
test('local mode exposes safety flag and refuses bot activation even by administrator',async()=>{
 const store=openStore(':memory:');const user=store.addUser({username:'root',name:'Admin',password:'local-test-password-123'},null,true);const server=createPortal({store,localMode:true});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port,headers={Cookie:'portal_session='+store.createSession(user.id),Origin:origin,'Content-Type':'application/json'};
 try{assert.equal((await(await fetch(origin+'/api/session',{headers})).json()).localMode,true);const res=await fetch(origin+'/api/bot/settings',{method:'POST',headers,body:JSON.stringify({...store.getBotSettings(user),enabled:true,token:'fake-local-test-token'})});assert.equal(res.status,403);assert.match((await res.json()).error,/локальном режиме/);assert.equal(store.botConfig().enabled,false);
 }finally{await new Promise(resolve=>server.close(resolve));store.close();}
});
