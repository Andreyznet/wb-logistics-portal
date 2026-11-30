import {createHash} from 'node:crypto';
const hash=value=>createHash('sha256').update(value).digest('hex');
const credential=authorization=>/^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization||'')?.[1];
export function initMobileUpdates(store){
 store.db.exec('CREATE TABLE IF NOT EXISTS mobile_update_grants(token_hash TEXT PRIMARY KEY,device_id INTEGER NOT NULL REFERENCES mobile_devices(id) ON DELETE CASCADE,apk_sha TEXT NOT NULL,expires_at INTEGER NOT NULL)');
}
// Compatibility for old clients which reconnect after showing the update prompt.
// This grant authorizes only the APK already offered, never another API operation.
export function grantMobileUpdate(store,device,apkSha,now=Date.now()){
 store.db.prepare('DELETE FROM mobile_update_grants WHERE expires_at<=?').run(now);
 store.db.prepare('INSERT INTO mobile_update_grants VALUES(?,?,?,?) ON CONFLICT(token_hash) DO UPDATE SET device_id=excluded.device_id,apk_sha=excluded.apk_sha,expires_at=excluded.expires_at').run(device.token_hash,device.id,apkSha,now+5*60000);
}
export function mobileUpdateDevice(store,authorization,now=Date.now()){
 const token=credential(authorization);if(!token)return null;
 const row=store.db.prepare('SELECT d.*,u.name,u.role,g.apk_sha AS update_grant_sha FROM mobile_update_grants g JOIN mobile_devices d ON d.id=g.device_id JOIN users u ON u.id=d.user_id WHERE g.token_hash=? AND g.expires_at>? AND d.expires_at>? AND d.revoked_at IS NULL AND u.blocked=0').get(hash(token),now,now);
 return row?{...row,user:{id:row.user_id,name:row.name,role:row.role}}:null;
}
