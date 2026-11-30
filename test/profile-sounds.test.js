import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {openStore} from '../src/store.js';
async function controls(persist=async input=>({settings:input})){
 const element=value=>({value,attrs:{},setAttribute(k,v){this.attrs[k]=v;},textContent:'',innerHTML:''});
 const elements={'#notification-sound':element('digital-alarm'),'#notification-error-sound':element('error-soft'),'#notification-volume':element('80'),'#notification-volume-value':element(),'.sound-settings-error':element(),'#notification-sound-form':element(),'[data-sound-preview="success"]':element(),'[data-sound-preview="error"]':element()};
 const player={source:null,loading:false,gain:null,plays:[],stop(){this.source=null;this.loading=false;this.onstatechange?.();},async play(url,volume){this.stop();this.source={};this.gain={gain:{value:volume/100}};this.plays.push({url,volume});this.onstatechange?.();return true;}};
 const saved=[],source=await readFile(new URL('../public/profile-sounds.js',import.meta.url),'utf8'),context=vm.createContext({root:{querySelector:s=>elements[s]},player,persist,onSaved:s=>saved.push(s)});
 vm.runInContext(source+`;globalThis.controller=mountProfileSounds({root,player,persist,onSaved,config:{settings:{soundId:'digital-alarm',errorSoundId:'error-soft',volume:80},sounds:[{id:'digital-alarm',url:'/sounds/digital-alarm.ogg'},{id:'classic-alarm',url:'/sounds/classic-alarm.ogg'},{id:'error-soft',url:'/sounds/error-soft.ogg'},{id:'error-buzzer',url:'/sounds/error-buzzer.ogg'}]}});`,context);
 return {elements,player,saved,controller:context.controller};
}
test('selecting either sound previews immediately, inline buttons reflect playback, shared volume applies',async()=>{
 const writes=[],h=await controls(async input=>{writes.push(input);return {settings:input};}),success=h.elements['#notification-sound'],error=h.elements['#notification-error-sound'],toggle=h.elements['[data-sound-preview="error"]'];
 success.value='classic-alarm';success.onchange();await new Promise(setImmediate);assert.equal(h.player.plays.at(-1).url,'/sounds/classic-alarm.ogg');error.value='error-buzzer';error.onchange();await new Promise(setImmediate);assert.equal(h.player.plays.at(-1).url,'/sounds/error-buzzer.ogg');assert.equal(toggle.attrs['aria-pressed'],'true');assert.equal(h.elements['[data-sound-preview="success"]'].attrs['aria-pressed'],'false');
 h.elements['#notification-volume'].value='55';h.elements['#notification-volume'].oninput();assert.equal(h.player.gain.gain.value,.55);assert.equal(writes.length,0);toggle.onclick();assert.equal(h.player.source,null);assert.equal(toggle.attrs['aria-pressed'],'false');toggle.onclick();await new Promise(setImmediate);assert.equal(h.player.plays.at(-1).volume,55);
 h.controller.stop();await h.controller.save();assert.equal(h.player.source,null);assert.equal(writes.length,1);assert.equal(writes[0].errorSoundId,'error-buzzer');assert.equal(writes[0].soundId,'classic-alarm');assert.equal(writes[0].volume,55);await h.controller.save();assert.equal(writes.length,1);
});
test('failed close-save preserves choices and can retry; parallel close events do not duplicate writes',async()=>{
 let attempts=0,release;const h=await controls(async input=>{attempts++;if(attempts===1)throw Error('Offline');await new Promise(resolve=>release=resolve);return {settings:input};});h.elements['#notification-error-sound'].value='error-buzzer';await assert.rejects(()=>h.controller.save(),/Offline/);assert.equal(h.elements['.sound-settings-error'].textContent,'Offline');const first=h.controller.save(),second=h.controller.save();assert.equal(attempts,2);release();await Promise.all([first,second]);assert.equal(h.saved.length,1);assert.equal(h.elements['#notification-error-sound'].value,'error-buzzer');
});
test('error preference is personal and old clients preserve it when saving only success and volume',()=>{
 const store=openStore(':memory:');try{const admin=store.addUser({username:'root',name:'Root',password:'testing-password-123'},null,true),logist=store.addUser({username:'worker',name:'Worker',password:'testing-password-123',role:'logist'},admin);store.saveNotificationSettings({soundId:'classic-alarm',errorSoundId:'error-buzzer',volume:65},logist);store.saveNotificationSettings({soundId:'police-siren',volume:50},logist);assert.equal(store.notificationSettings(logist.id).errorSoundId,'error-buzzer');assert.equal(store.notificationSettings(admin.id).errorSoundId,'error-soft');assert.throws(()=>store.saveNotificationSettings({soundId:'classic-alarm',errorSoundId:'../secret',volume:50},logist));}finally{store.close();}
});
