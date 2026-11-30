import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

test('the shipped browser boots with the current package and server version',async()=>{
 const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8'),pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
 const start=source.indexOf('async function boot(){'),end=source.indexOf('\nfunction can(',start),calls=[],app={innerHTML:''};
 const context=vm.createContext({state:{},app,api:async()=>({serverVersion:pkg.version,user:{id:1}}),syncAndroidSession:()=>calls.push('sync'),load:async()=>calls.push('load'),render:()=>calls.push('render'),renderAuth:()=>calls.push('auth'),esc:String,icon:()=>'',document:{querySelector:()=>({})}});
 vm.runInContext(source.slice(start,end)+';globalThis.runBoot=boot;',context);await context.runBoot();assert.deepEqual(calls,['sync','load','render']);assert.equal(app.innerHTML,'');
});
