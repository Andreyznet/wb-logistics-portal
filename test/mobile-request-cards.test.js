import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
test('compact request card contains essentials only and escapes accessible status text',()=>{
 const code=source.slice(source.indexOf('function compactRemainderText('),source.indexOf('function closeDetails('));
 const context=vm.createContext({processedRemainders:()=>null,remainderLoading:false,icon:()=>'↻',remainderState:{data:{65522:{containers:32,shk:4333}},stale:false},state:{},document:{querySelectorAll:()=>[]},esc:value=>String(value??'').replaceAll('<','&lt;').replaceAll('>','&gt;'),dateLabel:()=> '28.11.2026',planStatusLabel:()=> 'Мониторинг'});vm.runInContext(code,context);
 const html=context.compactRequestCard({id:33,route_id:65522,status:'waiting',service_date:'2026-11-28',service_time:'10:30',created_by_name:'Андрей',driver_label:'PRIVATE DRIVER',route_name:'СЦ Новосибирск 4 (50181287), СЦ Абакан 2 (300862)',note:'PRIVATE COMMENT'});
 assert.match(html,/data-request-detail="33"/);assert.match(html,/#65522/);assert.match(html,/10:30/);assert.match(html,/· Андрей/);assert.match(html,/32 конт/);assert.match(html,/СЦ Новосибирск 4 → СЦ Абакан 2/);assert.doesNotMatch(html,/50181287|300862/);assert.doesNotMatch(html,/ШК|ШТ|333/);assert.doesNotMatch(html,/PRIVATE|data-edit|data-status|data-watch/);assert.equal((html.match(/<button/g)||[]).length,2);assert.match(html,/<\/button><button[^>]+data-refresh-remainders=/);const processed=context.compactRequestCard({id:34,route_id:65522,accepted_wb_id:100,status:'paused',service_date:'2026-11-28'});assert.doesNotMatch(processed,/data-refresh-remainders/);
 context.remainderState.stale=true;assert.match(context.compactRemainderText(65522),/устарели/);assert.match(context.compactRemainderText(999),/нет данных/);
});

test('processed stock renders historical snapshot without refresh action or live cache fallback',()=>{
 const code=source.slice(source.indexOf('function processedRemainders('),source.indexOf('function bindRemainderButtons('));const state={requests:[{id:1,accepted_wb_id:100,accepted_remainders:{containers:32,fetchedAt:1000000}},{id:2,accepted_wb_id:200,accepted_remainders:null}],session:{timeZone:'Asia/Yekaterinburg'}};
 const context=vm.createContext({state,remainderState:{data:{65522:{containers:999}}},esc:String});vm.runInContext(code,context);const saved=context.remainderMarkup(65522,1),legacy=context.remainderMarkup(65522,2);assert.match(saved,/32 конт/);assert.match(saved,/При обработке/);assert.doesNotMatch(saved+legacy,/<button|999/);assert.match(legacy,/не сохранены/);
});

test('header search applies text and date together; close preserves filters and reset clears them',()=>{
 const code=source.slice(source.indexOf('function openRequestSearch('),source.indexOf('function compactRemainderText('));let renders=0,focus=false;const form={},closeButton={},reset={},field={focus(){focus=true;}};const dialog={open:false,innerHTML:'',querySelector:s=>s==='.close'?closeButton:s==='[data-search-reset]'?reset:s==='form'?form:field,showModal(){this.open=true;},close(){this.open=false;}};const state={query:'65522',date:'2026-11-28',page:2};
 const context=vm.createContext({document:{querySelector:()=>dialog},state,icon:()=>'',esc:String,renderRequests:()=>renders++,FormData:class{get(key){return key==='query'?' 61373 ':'2026-11-29';}}});vm.runInContext(code,context);context.openRequestSearch();assert.equal(dialog.open,true);assert.equal(focus,true);assert.match(dialog.innerHTML,/65522/);closeButton.onclick();assert.equal(state.query,'65522');assert.equal(renders,0);
 context.openRequestSearch();form.onsubmit({preventDefault(){},currentTarget:form});assert.equal(state.query,'61373');assert.equal(state.date,'2026-11-29');assert.equal(state.page,1);assert.equal(dialog.open,false);assert.equal(renders,1);context.openRequestSearch();reset.onclick();assert.equal(state.query,'');assert.equal(state.date,'');assert.equal(renders,2);
});

test('new requests default to current portal time while edits keep saved midnight or another time',()=>{
 const code=source.slice(source.indexOf('function requestStartTime('),source.indexOf('function openRequest('));const context=vm.createContext({state:{session:{timeZone:'Asia/Yekaterinburg'}}});vm.runInContext(code,context);const now=new Date('2026-11-28T08:47:59Z');assert.equal(context.requestStartTime(null,now),'13:47');assert.equal(context.requestStartTime({service_time:'00:00'},now),'00:00');assert.equal(context.requestStartTime({service_time:'10:30'},now),'10:30');assert.equal(context.requestStartTime({},now),'00:00');
});
