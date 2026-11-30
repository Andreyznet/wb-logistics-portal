import test from 'node:test';
import assert from 'node:assert/strict';
import {openStore} from '../src/store.js';
import {createPortal} from '../src/server.js';
import {notificationSounds} from '../src/notification-sounds.js';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import vm from 'node:vm';

test('legacy sound settings migrate without losing the chosen success signal or shared volume',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'legacy-sounds-')),file=join(dir,'portal.sqlite');let store=openStore(file);
 try{const user=store.addUser({username:'root',name:'Root',password:'testing-password-123'},null,true);store.saveNotificationSettings({soundId:'classic-alarm',volume:95},user);store.db.exec('ALTER TABLE user_notification_settings DROP COLUMN error_sound_id');store.close();store=openStore(file);assert.deepEqual(store.notificationSettings(user.id),{soundId:'classic-alarm',errorSoundId:'error-soft',volume:95});store.saveNotificationSettings({soundId:'classic-alarm',errorSoundId:'error-digital',volume:65},user);store.close();store=openStore(file);assert.equal(store.notificationSettings(user.id).errorSoundId,'error-digital');assert.equal(store.notificationSettings(user.id).volume,65);}finally{store.close();await rm(dir,{recursive:true,force:true});}
});
test('sound preferences are personal, validated and persist across restart without changing roles',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'portal-sound-')),file=join(dir,'db.sqlite');let store=openStore(file);
 try{const admin=store.addUser({username:'root',name:'Root',password:'testing-password-123'},null,true),logist=store.addUser({username:'logist',name:'Logist',password:'testing-password-123',role:'logist'},admin);
 assert.deepEqual(store.notificationSettings(logist.id),{soundId:'digital-alarm',errorSoundId:'error-soft',volume:80});
 store.saveNotificationSettings({soundId:'police-siren',volume:95,userId:admin.id},logist);
 assert.equal(store.notificationSettings(admin.id).soundId,'digital-alarm');assert.equal(store.login('logist','testing-password-123').notificationSettings.soundId,'police-siren');
 for(const input of [null,{}, {soundId:'../secret',volume:80},{soundId:'digital-alarm',volume:0},{soundId:'digital-alarm',volume:101},{soundId:'digital-alarm',volume:20.5}])assert.throws(()=>store.saveNotificationSettings(input,logist));
 store.close();store=openStore(file);assert.deepEqual(store.notificationSettings(logist.id),{soundId:'police-siren',errorSoundId:'error-soft',volume:95});assert.equal(store.login('logist','testing-password-123').role,'logist');
 }finally{store.close();await rm(dir,{recursive:true,force:true});}
});
test('every logged-in role can change only its own sound; local audio is served with correct MIME',async()=>{
 const store=openStore(':memory:'),root=store.addUser({username:'root',name:'Root',password:'testing-password-123'},null,true);const users=[root,...['admin','logist'].map(role=>store.addUser({username:role,name:role,password:'testing-password-123',role},root))];
 const server=createPortal({store});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const origin='http://127.0.0.1:'+server.address().port;
 try{
 assert.equal((await fetch(origin+'/api/me/notification-settings')).status,401);
 for(const user of users){const headers={Cookie:'portal_session='+store.createSession(user.id),'Content-Type':'application/json',Origin:origin};const saved=await fetch(origin+'/api/me/notification-settings',{method:'POST',headers,body:JSON.stringify({soundId:'classic-alarm',volume:75})});assert.equal(saved.status,200);const body=await(await fetch(origin+'/api/me/notification-settings',{headers})).json();assert.equal(body.settings.soundId,'classic-alarm');assert.equal(body.sounds.length,9);}
 for(const sound of notificationSounds){const response=await fetch(origin+sound.url);assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/^audio\//);assert.ok((await response.arrayBuffer()).byteLength>1000);}
 assert.equal((await fetch(origin+'/sounds/secret.wav')).status,404);assert.equal((await fetch(origin+'/notification-audio.js')).status,200);
 }finally{await new Promise(resolve=>server.close(resolve));store.close();}
});
async function audioHarness(){const sources=[],gains=[];let resolveFetch;const context={state:'running',resume:async()=>{},destination:{},decodeAudioData:async()=>({duration:2}),createBufferSource:()=>{const source={connect:()=>({connect:()=>{}}),disconnect(){},start(){this.started=true;},stop(){this.stopped=true;}};sources.push(source);return source;},createGain:()=>{const gain={gain:{value:0},disconnect(){}};gains.push(gain);return gain;}};const scope=vm.createContext({window:{AudioContext:function(){return context;}},fetch:()=>new Promise(resolve=>{resolveFetch=resolve;})});const source=await readFile(new URL('../public/notification-audio.js',import.meta.url),'utf8');vm.runInContext(source+';globalThis.player=new NotificationAudioPlayer();',scope);return {scope,sources,gains,resolve:()=>resolveFetch({ok:true,arrayBuffer:async()=>new ArrayBuffer(4)})};}
test('looping player stops immediately, caches decoded audio and applies personal volume without overlap',async()=>{
 const h=await audioHarness();const first=vm.runInContext("player.play('/sounds/test.ogg',70,{loop:true})",h.scope);await new Promise(setImmediate);h.resolve();assert.equal(await first,true);assert.equal(h.sources[0].loop,true);assert.equal(h.gains[0].gain.value,.7);
 await vm.runInContext("player.play('/sounds/test.ogg',30,{loop:true})",h.scope);assert.equal(h.sources[0].stopped,true);assert.equal(h.sources.length,2);assert.equal(h.gains[1].gain.value,.3);vm.runInContext('player.stop()',h.scope);assert.equal(h.sources[1].stopped,true);
});
test('late audio download cannot start after alert acknowledgement or preview close',async()=>{
 const h=await audioHarness(),pending=vm.runInContext("player.play('/sounds/test.ogg',80,{loop:true})",h.scope);await new Promise(setImmediate);vm.runInContext('player.stop()',h.scope);h.resolve();assert.equal(await pending,false);assert.equal(h.sources.length,0);
});

test('touch/click activation retries after blocked pointerdown and resumes the active alert without a sound button',async()=>{
 const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');assert.equal(source.includes('id="enable-alert-sound"'),false);
 const block=source.slice(source.indexOf('let alarmAudio=null'),source.indexOf('async function pollAcceptanceAlerts()'));
 const listeners={},notice={hidden:true},plays=[];let allowed=false;
 class Player{constructor(){this.context=null;this.source=null;this.loading=false;}async unlock(){this.context??={state:'suspended'};if(allowed)this.context.state='running';}stop(){this.source=null;}async play(url,volume,options){plays.push({url,volume,options});this.source={};}}
 const context=vm.createContext({NotificationAudioPlayer:Player,state:{user:{notificationSettings:{soundId:'police-siren',volume:65}}},document:{hidden:false,querySelector:()=>notice,addEventListener:(name,fn)=>{listeners[name]=fn;}},window:{addEventListener:()=>{}},clearInterval:()=>{}});vm.runInContext(block,context);
 vm.runInContext('activeAcceptanceAlert={id:1};ringAcceptanceAlarm()',context);await new Promise(setImmediate);assert.equal(plays.length,0);assert.equal(notice.hidden,false);
 listeners.pointerdown();await new Promise(setImmediate);assert.equal(plays.length,0);
 allowed=true;listeners.touchend();await new Promise(setImmediate);assert.equal(plays.length,1);assert.equal(plays[0].url,'/sounds/police-siren.wav');assert.equal(plays[0].volume,65);assert.equal(plays[0].options.loop,true);assert.equal(notice.hidden,true);
 listeners.click();await new Promise(setImmediate);assert.equal(plays.length,1);
 vm.runInContext("alarmAudio.state='suspended';acceptanceAudioPlayer.source=null",context);listeners.click();await new Promise(setImmediate);assert.equal(plays.length,2);
});

test('login primes audio synchronously before authentication and never waits for browser permission',async()=>{
 const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');const begin=source.indexOf("document.querySelector('#auth-form').onsubmit=");const end=source.indexOf('\n}',begin);const handler=source.slice(begin,end),calls=[],error={textContent:''},button={disabled:false},form={querySelector:selector=>selector==='[type=submit]'?button:error};
 const context=vm.createContext({document:{querySelector:()=>form},unlockAlarmAudio:options=>{assert.equal(options.prime,true);calls.push('prime');return new Promise(()=>{});},api:async()=>{calls.push('login');},boot:async()=>{calls.push('boot');},setup:false,FormData:function(){return [['username','logist'],['password','test-password']];}});
 vm.runInContext(handler,context);await form.onsubmit({preventDefault:()=>{},currentTarget:form});assert.deepEqual(calls,['prime','login','boot']);assert.equal(button.disabled,false);
});

test('error alerts use their own sound and the final manual-action window never starts audio',async()=>{
 const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8'),block=source.slice(source.indexOf('let alarmAudio=null'),source.indexOf('async function pollAcceptanceAlerts()')),plays=[];
 class Player{constructor(){this.source=null;this.loading=false;}stop(){this.source=null;}async play(url,volume){plays.push({url,volume});this.source={};}}
 const context=vm.createContext({NotificationAudioPlayer:Player,state:{user:{notificationSettings:{soundId:'police-siren',errorSoundId:'error-buzzer',volume:55}}},document:{querySelector:()=>null,addEventListener(){}},window:{addEventListener(){}},clearInterval(){}});vm.runInContext(block,context);
 vm.runInContext("alarmAudio={state:'running'};activeAcceptanceAlert={id:1,payload:{acceptanceError:true}};ringAcceptanceAlarm()",context);await new Promise(setImmediate);assert.equal(plays[0].url,'/sounds/error-buzzer.ogg');assert.equal(plays[0].volume,55);
 vm.runInContext('acceptanceAudioPlayer.source=null;activeAcceptanceAlert={id:2,payload:{acceptanceError:true,manualRequired:true}};ringAcceptanceAlarm()',context);await new Promise(setImmediate);assert.equal(plays.length,1);assert.equal(vm.runInContext('acceptanceAudioPlayer.source',context),null);
 const finalMarkup=source.slice(source.indexOf('dialog.innerHTML=p.manualRequired?'),source.indexOf('void refreshRequestState();',source.indexOf('dialog.innerHTML=p.manualRequired?'))).split('`:`')[0];assert.ok(!finalMarkup.includes('Открыть сайт WB'));assert.ok(!finalMarkup.includes('href='));
});
test('audio priming starts only a silent one-frame buffer during the gesture',async()=>{
 const calls=[],context={state:'suspended',destination:{},resume:()=>{calls.push('resume');return Promise.resolve();},createBuffer:(channels,frames,rate)=>{assert.equal(channels,1);assert.equal(frames,1);return {silent:true};},createBufferSource:()=>({connect:()=>calls.push('connect'),disconnect(){},start(){assert.equal(this.buffer.silent,true);calls.push('start');}})};
 const scope=vm.createContext({window:{AudioContext:function(){return context;}}});const source=await readFile(new URL('../public/notification-audio.js',import.meta.url),'utf8');vm.runInContext(source+';globalThis.player=new NotificationAudioPlayer();',scope);const pending=vm.runInContext('player.prime()',scope);assert.deepEqual(calls,['resume','connect','start']);await pending;
});
