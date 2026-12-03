import {createHash} from 'node:crypto';
const positive=v=>Number.isSafeInteger(Number(v))&&Number(v)>0;
export function routeOffices(route){
 if(positive(route.src_office_id)&&Array.isArray(route.dst_office_ids))return route.dst_office_ids.length===1&&positive(route.dst_office_ids[0])?[Number(route.src_office_id),Number(route.dst_office_ids[0])]:null;
 const ids=[...(route.name||'').matchAll(/\((\d+)\)/g)].map(m=>Number(m[1]));
 return ids.length===2&&ids.every(positive)?ids:null;
}
export function captureRemainders(db,config,routeId,capturedAt){
 const unavailable={containers:null,capturedAt};
 try{
  const record=db.prepare("SELECT value FROM settings WHERE key='remainders_cache'").get();
  const route=db.prepare("SELECT payload FROM catalog WHERE kind='route' AND id=?").get(routeId);
  if(!record||!route)return unavailable;
  const saved=JSON.parse(record.value),pair=routeOffices(JSON.parse(route.payload));
  const scope=createHash('sha256').update((config.token||'')+':'+config.supplierId).digest('hex');
  if(saved.scope!==scope||!pair)return unavailable;
  const key=pair.join(':'),value=saved.data?.[key],fetchedAt=saved.routeFetchedAt?saved.routeFetchedAt[key]:saved.fetchedAt;
  if(!value||!Number.isSafeInteger(value.containers)||value.containers<0||!Number.isFinite(fetchedAt)||fetchedAt>capturedAt)return unavailable;
  return {containers:value.containers,fetchedAt,reportedAt:value.reportedAt||null,capturedAt};
 }catch{return unavailable;}
}
