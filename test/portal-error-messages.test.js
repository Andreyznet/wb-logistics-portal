import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('portal infrastructure errors show technical details only to the administrator',async()=>{
 const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
 const block=source.slice(source.indexOf('function portalFailureMessage('),source.indexOf('function syncAndroidSession('));
 for(const role of ['super_admin','admin','logist',null]){
  const context=vm.createContext({state:{user:role?{role}:null},fetch:async()=>new Response('<html>Bad Gateway</html>',{status:502,headers:{'content-type':'text/html'}})});
  vm.runInContext(block,context);
  await assert.rejects(vm.runInContext("api('/api/dashboard')",context),error=>{
   assert.match(error.message,/Не удалось связаться с сервером/);
   assert.equal(error.message.includes('HTTP 502'),role==='super_admin');
   assert.equal(error.message.includes('прокси'),role==='super_admin');
   assert.doesNotMatch(error.message,/npm|Node.js|portal-api/);return true;
  });
 }
});
