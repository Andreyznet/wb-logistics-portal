import {hiddenSupplierDenial} from './acceptance-denial.js';
import {monitoringDue} from './monitoring-time.js';
const API='https://logistics.wb.ru/transport-requests-service/api/v1/transport-requests';
export class LiveAcceptance {
 constructor(store,worker){this.store=store;this.worker=worker;}
 confirmed(card,id,e){return card?.transport_request_id===id&&card.route_id===e.routeId&&card.supplier_id===e.supplierId&&card.driver_id===e.driverId&&card.vehicle_id===e.vehicleId;}
 expected(plan){return {planId:plan.id,routeId:plan.route_id,driverId:plan.driver_id,vehicleId:plan.vehicle_id,supplierId:this.store.botConfig().supplierId};}
 failCandidate(candidate,plan,error){
  this.store.recordAcceptanceResult({id:candidate.id,routeId:candidate.routeId,expected:this.expected(plan),httpStatus:error.httpStatus||0,response:{error:{message:error.message||'Ошибка проверки заявки WB.'}},resultState:this.store.pendingAcceptances().some(a=>a.id===candidate.id)?'uncertain':'before_put',now:this.worker.clock().getTime()});
 }
 async processRetries(token,signal,today){
  for(const job of this.store.scheduledAcceptanceRetries()){
   if(job.due_at>this.worker.clock().getTime()||signal.aborted)continue;
   const plan=this.store.requests().find(p=>p.id===job.plan_id);if(!plan)continue;
   const candidate={...job.candidate,planId:plan.id};this.store.closeAcceptanceRetryAlerts(job.id);
   try{
    const checked=await this.worker.get(`${API}/${job.id}`,token,signal),card=checked?.data,expected=this.expected(plan);
    // Actions from another device may have stopped this plan during the GET.
    if(this.store.acceptanceRetryJob(job.id)?.state!=='waiting'||this.store.requests().find(p=>p.id===plan.id)?.status!=='waiting')continue;
    if(this.confirmed(card,job.id,expected)){
     const attempt=this.store.pendingAcceptances().find(a=>a.id===job.id);
     if(attempt)this.store.finishAcceptance(job.id,attempt.expected,200,checked,'success',this.worker.clock().getTime());
     else this.store.recordAcceptanceResult({id:job.id,routeId:plan.route_id,httpStatus:200,response:checked,expected});
     continue;
    }
    const uncertain=this.store.pendingAcceptances().some(a=>a.id===job.id);
    if(uncertain)throw new Error('Результат предыдущего PUT не подтверждён. Повторное принятие заблокировано; проверяется состояние WB.');
    if(card?.transport_request_id!==job.id||card.route_id!==plan.route_id||card.supplier_id!==null||card.driver_id!=null||card.vehicle_id!=null||card.request_status!=='created'||card.is_closed!==false)throw new Error('WB не подтвердил, что заявка свободна и доступна для принятия.');
    const taken=await this.take({...candidate,rechecked:checked},token,signal,today);if(taken===false)throw new Error('Не удалось зарезервировать экипаж: он занят или параметры заявки изменились.');
   }catch(error){if(!signal.aborted&&this.store.acceptanceRetryJob(job.id)?.round===job.round)this.failCandidate(candidate,plan,error);}
  }
 }
 async reconcile(token,signal){
  for(const attempt of this.store.pendingAcceptances()){
   const job=this.store.acceptanceRetryJob(attempt.id);if(job)continue;
   if(attempt.response&&JSON.parse(attempt.response).httpStatus===429&&attempt.retry_at>this.worker.clock().getTime())continue;
   if((this.worker.deniedCards?.get(attempt.id)||0)>this.worker.clock().getTime())continue;
   let result;try{result=await this.worker.get(`${API}/${attempt.id}`,token,signal);}catch(error){if(!error.cardDenied)throw error;this.worker.deniedCards?.set(attempt.id,this.worker.clock().getTime()+300000);this.store.recordBotLog('card_access_denied',{id:attempt.id,httpStatus:403,message:error.message+' Результат прежнего принятия остаётся неизвестным; повторный PUT не отправлен.'});continue;}const card=result?.data,e=attempt.expected;
   if(this.confirmed(card,attempt.id,e))this.store.finishAcceptance(attempt.id,e,200,result,'success',this.worker.clock().getTime());
   else if(card?.transport_request_id===attempt.id&&card.route_id===e.routeId&&card.supplier_id!=null)this.store.finishAcceptance(attempt.id,e,409,{error:{message:'Карточка назначена другому перевозчику или экипажу.'},data:card},'rejected',this.worker.clock().getTime());
   // An unassigned card alone is not proof that an interrupted PUT never took effect.
  }
 }
 async take(candidate,token,signal,today){
  const config=this.store.botConfig();if(!config.enabled||signal.aborted)return;
  const retryJob=this.store.acceptanceRetryJob(candidate.id);if(retryJob&&retryJob.state!=='waiting')return;
  const plans=this.store.requests().filter(p=>p.status==='waiting'&&!p.observe_only&&monitoringDue(p,this.worker.clock(),config.timeZone)&&p.route_id===candidate.routeId).sort((a,b)=>a.priority-b.priority||a.id-b.id);
  if(plans.length&&(!Number.isSafeInteger(config.supplierId)||config.supplierId<=0)){const error=new Error('Укажите ID компании в настройках бота перед принятием заявок.');error.stop=true;throw error;}
  const previous=this.store.failedAcceptanceAttempt(candidate.id);
  if(previous){
   if(previous.tries>=(this.store.acceptanceRetryJob(candidate.id)?.max_attempts??config.acceptanceMaxAttempts??5)||(this.store.acceptanceRetryJob(candidate.id)?.due_at??previous.retry_at)>this.worker.clock().getTime()||!plans.length)return;
   const checked=candidate.rechecked||await this.worker.get(`${API}/${candidate.id}`,token,signal);
   const card=checked?.data;
   if(this.confirmed(card,candidate.id,previous.expected)){this.store.finishAcceptance(candidate.id,previous.expected,200,checked,'success',this.worker.clock().getTime());return;}
   if(card?.transport_request_id!==candidate.id||card.route_id!==candidate.routeId||!Object.hasOwn(card,'supplier_id'))return;
   if(card.supplier_id!==null||card.driver_id!=null||card.vehicle_id!=null){this.store.finishAcceptance(candidate.id,previous.expected,409,{data:card,error:{message:'Повтор отменён: WB уже назначил перевозчика или экипаж.'}},'rejected',this.worker.clock().getTime());return;}
   if(card.request_status!=='created'||card.is_closed!==false||!this.store.botConfig().enabled||signal.aborted)return;
  }
  let expected,plan;
  for(const p of plans){if(candidate.planId&&p.id!==candidate.planId)continue;if(p.trailer_id){this.failCandidate(candidate,p,new Error('Принятие с прицепом отключено: поле API ещё не подтверждено.'));return;}const e=this.store.claimAcceptance(candidate.id,p,this.worker.clock().getTime());if(e){expected=e;plan=p;break;}}
  if(!expected)return false;
  const url=`${API}/${candidate.id}/take-by-supplier`,body={vehicle:plan.vehicle_id,driver:plan.driver_id,freelancerID:null,accept_round_trip:false};
  this.store.recordBotLog('acceptance_request',{id:candidate.id,planId:plan.id,method:'PUT',url,body});
  let status=0,response,finalState='uncertain',delay=30000;
  try{
   const res=await this.worker.fetchImpl(url,{method:'PUT',redirect:'manual',signal:AbortSignal.any([signal,AbortSignal.timeout(20000)]),headers:{Accept:'application/json','Content-Type':'application/json',Authorization:`Bearer ${token}`},body:JSON.stringify(body)});
   status=res.status;
   const text=(await res.text()).replaceAll(token,'[скрыто]');try{response=JSON.parse(text);}catch{response={error:{message:'WB вернул не JSON. Результат принятия неизвестен.'},raw:text};}
   if(res.ok&&response?.success!==false&&this.confirmed(response?.data,candidate.id,expected))finalState='success';
   else if(status===429){finalState='uncertain';const retry=res.headers.get('retry-after');delay=Math.max(60000,/^\d+$/.test(retry||'')?Number(retry)*1000:(Date.parse(retry)-this.worker.clock().getTime())||60000);}
   else if(status>=400&&status<500){finalState=status===408?'uncertain':'failed';}
   if(status===429)response={...response,error:{...response?.error,message:'WB вернул HTTP 429. Результат принятия неизвестен; повторный PUT запрещён до подтверждения состояния заявки.'}};
   const hidden=hiddenSupplierDenial(status,response,expected.supplierId);if(hidden){finalState='failed';delay=30000;}
  }catch{response={error:{message:'Связь прервана. Результат принятия неизвестен; автоматический повтор запрещён до проверки WB.'}};}
  if(finalState==='uncertain'&&!response?.error?.message)response={...response,error:{message:'WB не подтвердил назначение. Результат неизвестен; требуется проверка карточки.'}};
  this.store.finishAcceptance(candidate.id,expected,status,response,finalState,this.worker.clock().getTime(),delay);
  if(hiddenSupplierDenial(status,response,expected.supplierId)){
   const attempt=this.store.hiddenAcceptanceRetry(candidate.id),exhausted=attempt?.tries>=(this.store.acceptanceRetryJob(candidate.id)?.max_attempts??config.acceptanceMaxAttempts??5);
   this.store.recordBotLog(exhausted?'acceptance_retry_exhausted':'acceptance_retry_scheduled',{id:candidate.id,routeId:candidate.routeId,httpStatus:403,tries:attempt?.tries,retryAt:exhausted?null:new Date(this.worker.clock().getTime()+30000).toISOString(),message:exhausted?'WB исчерпал лимит попыток: заявка скрыта от компании. Автоматические попытки для этой заявки завершены; бот продолжает работу.':'WB временно отказал: заявка скрыта от компании. Повтор не раньше чем через 30 секунд, после проверки карточки. Бот продолжает работу.'});
  }
  // The per-plan retry workflow handles failures without stopping unrelated routes.
  if(status===429){const error=new Error('WB ограничил частоту запросов принятия.');error.delay=delay;throw error;}
 }
}
