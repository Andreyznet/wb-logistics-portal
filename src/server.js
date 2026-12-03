import {initMobileUpdates,grantMobileUpdate,mobileUpdateDevice} from './mobile-updates.js';
import {createRemainders} from './remainders.js';
import {listDevices,blockAccount} from './account-access.js';
import {permissionsFor,allowed,requirePermission,permissionMatrix,savePermissions,managerActor,diagnosticActor} from './permissions.js';
import {notificationSounds} from './notification-sounds.js';
import {dashboard} from './dashboard.js';
import { makeDirectoryApi, parseTransport, collectPartnerships, buildDirectory } from './directory-api.js';
import { monitoredFetch } from './api-monitor.js';
import { knowledgeFor } from './knowledge.js';
import { mobileSync,waitMobile,initMobile,connectMobile,mobileDevice,ackMobile } from './mobile.js';
import {initFcm,registerPush,FcmDispatcher} from './fcm.js';
import { createCatalogPager } from './catalog-pager.js';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, timingSafeEqual } from 'node:crypto';
import { openStore, AppError, fail, businessDate, SESSION_IDLE_MS } from './store.js';
import { BotWorker } from './bot.js';

const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '../public');
const loopback = address => ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(address);
function safeEqual(a, b) {
  const x = Buffer.from(a || ''), y = Buffer.from(b || '');
  return x.length === y.length && timingSafeEqual(x,y);
}
async function body(req) {
  if (!(req.headers['content-type'] || '').includes('application/json')) fail(415,'Ожидается JSON.');
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 4 * 1024 * 1024) fail(413,'Файл слишком большой (максимум 4 МБ).'); chunks.push(chunk); }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400,'Некорректный JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400,'Ожидается JSON-объект.');
  return value;
}

export function createPortal({ store, setupToken = '', trustProxy = false, botWorker = null, directoryFetch=fetch, demoMode=false,pushWorker=null,localMode=false }) {
  initMobile(store);
  initMobileUpdates(store);
  initFcm(store);
  const attempts = new Map();
  const remainders=createRemainders(store,{fetchImpl:directoryFetch});
  const catalogPager=createCatalogPager(store,{fetchImpl:directoryFetch});
  const server=createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // Dedicated prefix avoids preview-platform authentication routes; old clients remain supported.
    if(url.pathname.startsWith('/portal-api/'))url.pathname='/api/'+url.pathname.slice('/portal-api/'.length);
    const forwarded=value=>String(value||'').split(',')[0].trim();
    const isSecure = trustProxy && forwarded(req.headers['x-forwarded-proto']) === 'https';
    const publicHost=trustProxy&&req.headers['x-forwarded-host']?forwarded(req.headers['x-forwarded-host']):req.headers.host;
    const origin = `${isSecure ? 'https' : 'http'}://${publicHost}`;
    const token = /(?:^|;\s*)portal_session=([^;]+)/.exec(req.headers.cookie || '')?.[1];
    const framePolicy = demoMode ? '' : " frame-ancestors 'none';";
    const headers = {
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin',
      'Content-Security-Policy':`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self';${framePolicy} base-uri 'none'; form-action 'self'`,
    };
    const json = (status, data, extra = {}) => { res.writeHead(status, {...headers,'Content-Type':'application/json; charset=utf-8',...extra}); res.end(JSON.stringify(data)); };
    const cookie = value => `portal_session=${value}; HttpOnly; SameSite=${demoMode&&isSecure ? 'None' : 'Lax'}${isSecure ? '; Secure' : ''}; Path=/; Max-Age=${value ? SESSION_IDLE_MS/1000 : 0}`;
    try {
      if (!['GET','POST'].includes(req.method)) fail(405,'Метод не поддерживается.');
      if (req.method === 'POST' && req.headers.origin !== origin) fail(403,'Недопустимый источник запроса.');
      const browserUser=store.session(token),device=url.pathname.startsWith('/api/mobile/')?(mobileDevice(store,req.headers.authorization)||(url.pathname==='/api/mobile/app-update/apk'?mobileUpdateDevice(store,req.headers.authorization):null)):null;
      const user=device?.user||browserUser;
      const sessionExpiresAt=browserUser?store.sessionExpiresAt(token):null;
      if(sessionExpiresAt)headers['X-Session-Expires-At']=String(sessionExpiresAt);
      if (url.pathname === '/api/session' && req.method === 'GET') return json(200, {
        serverVersion:'0.19.0',localMode,user,sessionExpiresAt,permissions:permissionsFor(store,user), setupNeeded: store.userCount() === 0, setupTokenRequired: Boolean(setupToken) || trustProxy || !loopback(req.socket.remoteAddress),
        today: businessDate(store.timeZone), timeZone: store.timeZone,
        ...(demoMode ? { demoMode: true } : {}),
      });
      if (url.pathname === '/api/setup' && req.method === 'POST') {
        if (store.userCount()) fail(409,'Первоначальная настройка уже выполнена.');
        if (setupToken ? !safeEqual(req.headers['x-setup-token'],setupToken) : trustProxy || !loopback(req.socket.remoteAddress)) fail(403,'Укажите SETUP_TOKEN на сервере и код первоначальной настройки.');
        const user = store.addUser(await body(req),null,true);
        return json(201,{user},{'Set-Cookie':cookie(store.createSession(user.id))});
      }
      if (url.pathname === '/api/login' && req.method === 'POST') {
        const ip = req.socket.remoteAddress;
        const attempt = attempts.get(ip);
        if (attempt && attempt.until > Date.now() && attempt.count >= 10) fail(429,'Слишком много попыток. Попробуйте через 15 минут.');
        const input = await body(req);
        try {
          const user = store.login(input.username,input.password);
          attempts.delete(ip); if (token) store.logout(token);
          return json(200,{user},{'Set-Cookie':cookie(store.createSession(user.id))});
        } catch (error) {
          if (!attempt || attempt.until < Date.now()) attempts.set(ip,{count:1,until:Date.now()+900000}); else attempt.count++;
          if (attempts.size > 5000) for (const [key,value] of attempts) if(value.until < Date.now()) attempts.delete(key);
          throw error;
        }
      }
      if (url.pathname.startsWith('/api/')) {
        if (!user) fail(401,'Войдите в портал.');
        if(url.pathname==='/api/session/activity'&&req.method==='POST'){
          const expiresAt=store.renewSession(token);if(!expiresAt)fail(401,'Войдите в портал.');
          return json(200,{sessionExpiresAt:expiresAt},{'Set-Cookie':cookie(token),'X-Session-Expires-At':String(expiresAt)});
        }
        if(url.pathname==='/api/admin/devices'&&req.method==='GET')return json(200,{data:listDevices(store,user),users:store.users()});
        const blockMatch=/^\/api\/admin\/users\/(\d+)\/block$/.exec(url.pathname);
        if(blockMatch&&req.method==='POST')return json(200,blockAccount(store,Number(blockMatch[1]),(await body(req)).blocked,user));
        if(['/api/mobile/app-update','/api/mobile/app-update/apk'].includes(url.pathname)&&req.method==='GET'){
          if(!device)fail(401,'Подключите приложение заново.');
          const apk=await readFile(resolve(publicDir,'downloads/marshrut.apk'));
          const sha256=createHash('sha256').update(apk).digest('hex');
          if(url.pathname.endsWith('/apk')){if(device.update_grant_sha&&device.update_grant_sha!==sha256)fail(409,'Файл обновления изменился. Проверьте обновление ещё раз.');res.writeHead(200,{...headers,'Content-Type':'application/vnd.android.package-archive','Content-Length':apk.length});return res.end(apk);}
          grantMobileUpdate(store,device,sha256);
          return json(200,{versionCode:15,versionName:'1.1.11',size:apk.length,sha256,path:'mobile/app-update/apk'});
        }
        if(url.pathname==='/api/mobile/heartbeat'&&req.method==='POST'){
          if(!device)fail(401,'Подключите телефон заново.');const input=await body(req);if(typeof input.foreground!=='boolean')fail(400,'Некорректный статус.');
          store.db.prepare('UPDATE mobile_devices SET foreground=?,last_ui_at=? WHERE id=?').run(input.foreground?1:0,new Date().toISOString(),device.id);return json(200,{ok:true});
        }
        if(url.pathname==='/api/access'&&req.method==='GET')return json(200,{user,permissions:permissionsFor(store,user)});
        if(url.pathname==='/api/admin/permissions'){
          if(user.role!=='super_admin')fail(403,'Панель прав доступна только администратору.');
          return json(200,req.method==='GET'?permissionMatrix(store):savePermissions(store,await body(req),user));
        }
        const path=url.pathname,method=req.method,check=key=>requirePermission(store,user,key);
        if(path==='/api/activity')check('activity');
        if(path==='/api/dashboard')check('dashboard');
        if(path==='/api/knowledge')check('knowledge');
        if(path==='/api/requests/remainders'||path==='/api/requests/remainders/refresh'){check('requests');if(path.endsWith('/refresh')&&method==='POST')return json(200,await remainders.refresh({force:true,routeId:(await body(req)).routeId??null}));if(!path.endsWith('/refresh')&&method==='GET')return json(200,remainders.snapshot());fail(405,'Метод не поддерживается.');}
        if(path==='/api/requests')check(method==='GET'?'requests':'requests.create');
        if(/^\/api\/requests\/\d+(?:\/status|\/watch)?$/.test(path)&&method==='POST')check(path.endsWith('/watch')?'requests.watch':path.endsWith('/status')?'requests.status':'requests.edit');
        if(path==='/api/users'||/^\/api\/users\/\d+$/.test(path))check(method==='GET'?'users':'users.manage');
        if(path.startsWith('/api/catalog/')){
          if(method==='POST')check('catalog.manage');
          else if(!['catalog','requests','dashboard'].some(k=>allowed(store,user,k)))fail(403,'Справочники недоступны.');
        }
        if(path==='/api/catalog'&&!['catalog','requests'].some(k=>allowed(store,user,k)))fail(403,'Справочники недоступны.');
        if(['/api/bot/settings','/api/bot/status'].includes(path))check(method==='GET'?'bot':'bot.manage');
        if(['/api/bot/test-alert','/api/bot/test-recipients'].includes(path))check('bot.manage');
        if(path==='/api/bot/history/events')check('found');
        if(path==='/api/bot/history/logs')check('logs');
        if(/^\/api\/bot\/(attempts|snapshots)\/\d+$/.test(path))check('found.details');
        if(/^\/api\/bot\/events\/\d+\/delete$/.test(path))check('found.delete');

        if(url.pathname==='/api/mobile/connect'&&req.method==='POST'){if(!browserUser)fail(403,'Войдите в кабинет для подключения телефона.');const input=await body(req);return json(200,connectMobile(store,browserUser,input.installationId,input));}
        if(url.pathname==='/api/mobile/disconnect'&&req.method==='POST'){if(device)store.db.prepare('DELETE FROM mobile_devices WHERE id=?').run(device.id);return json(200,{ok:true});}
        if(url.pathname==='/api/mobile/push-token'&&req.method==='POST'){if(!device)fail(401,'Подключите телефон заново.');return json(200,{...registerPush(store,device,await body(req)),configured:Boolean(pushWorker?.enabled)});}
        const retryAction=/^\/api\/(?:me|mobile)\/alerts\/(\d+)\/(cancel|retry)$/.exec(url.pathname);
        if(retryAction&&req.method==='POST'){check('requests.status');if(url.pathname.includes('/mobile/')&&!device)fail(401,'Подключите телефон заново.');return json(200,store.testScenarioAction(Number(retryAction[1]),retryAction[2],user)??store.acceptanceRetryAction(Number(retryAction[1]),retryAction[2],user));}
        const mobileAck=/^\/api\/mobile\/alerts\/(\d+)\/ack$/.exec(url.pathname);
        if(mobileAck&&req.method==='POST'){if(!device)fail(401,'Подключите телефон заново.');return json(200,ackMobile(store,device.user,device,Number(mobileAck[1])));}
        if(url.pathname==='/api/mobile/sync'&&req.method==='GET'){
          const query=Object.fromEntries(url.searchParams),controller=new AbortController();res.once('close',()=>controller.abort());
          const result=await waitMobile(store,user,query,device,controller.signal);if(!result||res.destroyed)return;
          const current=device?mobileDevice(store,req.headers.authorization):null;
          if(device&&!current)fail(401,'Подключите телефон заново.');
          return json(200,current?mobileSync(store,current.user,query,current):result);
        }
        if(url.pathname==='/api/knowledge'&&req.method==='GET')return json(200,{data:knowledgeFor(user.role)});
        if(url.pathname==='/api/bot/test-recipients'&&req.method==='GET')return json(200,{data:store.users().filter(u=>!u.blocked).map(({id,name,role})=>({id,name,role}))});
        if(url.pathname==='/api/bot/responses/export'&&req.method==='GET'){
          check('logs');const iterate=store.wbResponseExport(Object.fromEntries(url.searchParams),diagnosticActor(user));
          res.writeHead(200,{...headers,'Content-Type':'application/json; charset=utf-8','Content-Disposition':'attachment; filename="wb-responses.json"'});
          res.write('{"responses":[');let first=true;
          for(const row of iterate()){if(res.destroyed)return;const chunk=(first?'':',')+JSON.stringify(row);first=false;if(!res.write(chunk))await new Promise(resolve=>{const done=()=>{res.removeListener('drain',done);res.removeListener('close',done);resolve();};res.once('drain',done);res.once('close',done);});}
          return res.end(']}');
        }
        const responseMatch=/^\/api\/bot\/responses\/(\d+)$/.exec(url.pathname);
        if(responseMatch&&req.method==='GET'){check('logs');return json(200,store.getWbResponse(Number(responseMatch[1]),diagnosticActor(user)));}
        if(url.pathname==='/api/bot/test-alert'&&req.method==='POST'){const input=await body(req);return json(201,store.createTestAlert(input.planId??null,managerActor(user),input.userId??null,input.scenario??'success'));}
        if(url.pathname==='/api/me/alerts'&&req.method==='GET')return json(200,{data:store.userAlerts(user)});
        const alertMatch=/^\/api\/me\/alerts\/(\d+)\/ack$/.exec(url.pathname);
        if(alertMatch&&req.method==='POST')return json(200,store.acknowledgeAlert(Number(alertMatch[1]),user));
        if(url.pathname==='/api/me/notification-settings'){if(req.method==='GET')return json(200,{settings:store.notificationSettings(user.id),sounds:notificationSounds});if(req.method==='POST')return json(200,store.saveNotificationSettings(await body(req),user));}
        if(url.pathname==='/api/me/avatar'&&req.method==='POST')return json(200,{user:store.saveAvatar(await body(req),user)});
        const avatarMatch=/^\/api\/users\/(\d+)\/avatar$/.exec(url.pathname);
        if(avatarMatch&&req.method==='GET'){const avatar=store.getAvatar(Number(avatarMatch[1]));res.writeHead(200,{...headers,'Content-Type':avatar.mime});return res.end(avatar.image);}
        if(url.pathname==='/api/bot/public-status' && req.method==='GET') {
          const c=store.botConfig(); const r=store.getBotStatus({role:'admin'});
          return json(200,{enabled:c.enabled,runtime:r.runtime});
        }
        if(url.pathname==='/api/catalog/sync' && req.method==='POST') {

          const c=store.botConfig();if(!c.token)fail(400,'Сначала сохраните токен в настройках бота.');
          const headers={Authorization:`Bearer ${c.token}`};const api=makeDirectoryApi({logisticsHeaders:headers,driveHeaders:headers},monitoredFetch(store,directoryFetch));
          try {
            const transport=parseTransport(await api.transport());
            const partners=await collectPartnerships({requestPage:api.partnerships,supplierId:c.supplierId||Number(process.env.SUPPLIER_ID||0)});
            const data=buildDirectory(transport,partners.records);
            const result=store.importDirectory(data,user.id);catalogPager.clear();return json(200,result);
          } catch {fail(502,'Не удалось обновить справочник WB. Проверьте токен и повторите позже.');}
        }
        if (url.pathname === '/api/bot/settings') {

          if(req.method==='GET')return json(200,{settings:store.getBotSettings(managerActor(user)),...store.getBotStatus(managerActor(user),url.searchParams.get('summary')==='1')});
          if(req.method==='POST'){
            const input=await body(req);
            if(localMode&&input.enabled)fail(403,'В локальном режиме включение бота запрещено.');
            if(demoMode&&input.enabled)fail(400,'Демо не запускает мониторинг. Остановите сервер и запустите npm run dev или npm start.');
            const settings=store.saveBotSettings(input,managerActor(user));
            botWorker?.changed();
            return json(200,{settings,...store.getBotStatus(managerActor(user),url.searchParams.get('summary')==='1')});
          }
        }
        const historyExportMatch=/^\/api\/bot\/history\/(logs|events)\/export$/.exec(url.pathname);
        if(historyExportMatch&&req.method==='GET'){
          const kind=historyExportMatch[1];check(kind==='logs'?'logs':'found');const input=Object.fromEntries(url.searchParams),actor=kind==='logs'||allowed(store,user,'found.details')?diagnosticActor(user):{...user,role:'logist'};
          const exported=store.botHistoryExport(kind,input,actor);
          res.writeHead(200,{...headers,'Content-Type':'application/json; charset=utf-8','Content-Disposition':'attachment; filename="bot-'+kind+'.json"'});
          res.write(JSON.stringify({period:{from:input.from||null,to:input.to||null,q:input.q||''},total:exported.total,maxId:exported.maxId}).slice(0,-1)+',"data":[');let first=true;
          for(const row of exported.rows()){if(res.destroyed)return;const chunk=(first?'':',')+JSON.stringify(row);first=false;if(!res.write(chunk))await new Promise(resolve=>{const done=()=>{res.removeListener('drain',done);res.removeListener('close',done);resolve();};res.once('drain',done);res.once('close',done);});}
          return res.end(']}');
        }
        if(req.method==='GET'&&['/api/bot/history/logs','/api/bot/history/events'].includes(url.pathname))return json(200,store.botHistoryPage(url.pathname.endsWith('/logs')?'logs':'events',Object.fromEntries(url.searchParams),url.pathname.endsWith('/logs')||allowed(store,user,'found.details')?diagnosticActor(user):{...user,role:'logist'}));
        const deleteEventMatch=/^\/api\/bot\/events\/(\d+)\/delete$/.exec(url.pathname);
        if(deleteEventMatch&&req.method==='POST')return json(200,store.deleteBotEvent(Number(deleteEventMatch[1]),diagnosticActor(user)));
        const attemptMatch=/^\/api\/bot\/attempts\/(\d+)$/.exec(url.pathname);
        if(attemptMatch&&req.method==='GET')return json(200,store.getAcceptanceAttempt(Number(attemptMatch[1]),diagnosticActor(user)));
        const snapshotMatch=/^\/api\/bot\/snapshots\/(\d+)$/.exec(url.pathname);
        if(snapshotMatch&&req.method==='GET')return json(200,store.getBotSnapshot(Number(snapshotMatch[1]),diagnosticActor(user)));
        if (url.pathname === '/api/bot/status' && req.method === 'GET') {

          return json(200,{settings:store.getBotSettings(managerActor(user)),...store.getBotStatus(managerActor(user),url.searchParams.get('summary')==='1')});
        }
        if (url.pathname === '/api/logout' && req.method === 'POST') { store.logout(token); return json(200,{ok:true},{'Set-Cookie':cookie('')}); }
        if(url.pathname==='/api/dashboard'&&req.method==='GET')return json(200,dashboard(store,user));
        if(url.pathname==='/api/catalog/summary'&&req.method==='GET')return json(200,store.catalogSummary());
        if(url.pathname==='/api/catalog/page'&&req.method==='GET')return json(200,await catalogPager.page({kind:url.searchParams.get('kind'),query:url.searchParams.get('query')||'',cursor:url.searchParams.get('cursor')||null}));
        if (url.pathname === '/api/catalog' && req.method === 'GET') return json(200,store.catalog());
        if (url.pathname === '/api/requests' && req.method === 'GET') return json(200,{data:store.requests(user)});
        if (url.pathname === '/api/requests' && req.method === 'POST') {const data=store.saveRequest(await body(req),user);if(!demoMode)await remainders.refreshForNewPlan(data.route_id);return json(201,{data});}
        const watchMatch=/^\/api\/requests\/(\d+)\/watch$/.exec(url.pathname);
        if(watchMatch&&req.method==='POST'){const input=await body(req);return json(200,store.watchRequest(Number(watchMatch[1]),input.enabled,user));}
        const match = /^\/api\/requests\/(\d+)(\/status)?$/.exec(url.pathname);
        if (match && req.method === 'POST') {
          const input = await body(req);
          return json(200,{data:match[2] ? store.changeStatus(Number(match[1]),input.status,input.version,user) : store.saveRequest(input,user,Number(match[1]))});
        }
        if (url.pathname === '/api/activity' && req.method === 'GET') {return json(200,{data:store.activity()});}
        if (url.pathname === '/api/users' && req.method === 'GET') return json(200,{data:store.users()});
        const userMatch=/^\/api\/users\/(\d+)$/.exec(url.pathname);
        if(userMatch&&req.method==='POST')return json(200,{user:store.updateUser(Number(userMatch[1]),await body(req),managerActor(user))});
        if (url.pathname === '/api/users' && req.method === 'POST') return json(201,{data:store.addUser(await body(req),managerActor(user))});
        if (url.pathname === '/api/catalog/import' && req.method === 'POST') {const result=store.importDirectory(await body(req),user.id);catalogPager.clear();return json(200,result);}
        fail(404,'Раздел не найден или недостаточно прав.');
      }
      if (req.method !== 'GET') fail(404,'Страница не найдена.');
      if(url.pathname==='/downloads/marshrut.apk'){
        if(!browserUser)fail(401,'Войдите в портал.');
        requirePermission(store,browserUser,'download');
      }
      const files = { '/':'index.html','/paged-list.js':'paged-list.js','/overview.js':'overview.js','/knowledge.js':'knowledge.js','/permissions.js':'permissions.js','/devices.js':'devices.js','/mobile-history.js':'mobile-history.js','/history-usability.js':'history-usability.js','/help/token-authorization.png':'help/token-authorization.png','/downloads/marshrut.apk':'downloads/marshrut.apk','/notification-audio.js':'notification-audio.js','/profile-sounds.js':'profile-sounds.js','/app.js':'app.js','/styles.css':'styles.css','/design.css':'design.css','/vendor/tabulator/tabulator.min.js':'vendor/tabulator/tabulator.min.js','/vendor/tabulator/tabulator.min.css':'vendor/tabulator/tabulator.min.css','/favicon.svg':'favicon.svg' };
      const preset=/^\/avatars\/(cat|frog|robot|bear|owl)\.svg$/.test(url.pathname);
      const sound=notificationSounds.some(s=>s.url===url.pathname);
      const file = sound||preset?url.pathname.slice(1):files[url.pathname];
      if (!file) fail(404,'Страница не найдена.');
      const mime = file.endsWith('.apk')?'application/vnd.android.package-archive':file.endsWith('.png')?'image/png':file.endsWith('.ogg')?'audio/ogg':file.endsWith('.wav')?'audio/wav':file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/html';
      res.writeHead(200,{...headers,...(file.endsWith('.apk')?{'Content-Disposition':'attachment; filename="marshrut.apk"'}:{}),'Content-Type':mime.startsWith('audio/')||mime==='image/png'||file.endsWith('.apk')?mime:`${mime}; charset=utf-8`}); res.end(await readFile(resolve(publicDir,file)));
    } catch (error) {
      if (!(error instanceof AppError)) console.error('Portal request failed:', error.code || error.name);
      if (!res.headersSent) json(error.status || 500,{error:error instanceof AppError ? error.message : 'Не удалось выполнить операцию. Повторите попытку.'});
      else res.end();
    }
  });
  let testTimer;
  server.on('listening',()=>{if(!demoMode)remainders.start();testTimer=setInterval(()=>{try{store.advanceTestScenarios();}catch(error){console.error('Test alerts:',error.message);}},1000);testTimer.unref();});
  server.on('close',()=>{clearInterval(testTimer);remainders.stop();});
  return server;
}

export function seedPreviewDemo(store) {
  if (store.userCount() > 0) return;
  const admin = store.addUser({ username: 'admin', name: 'Алексей Соколов', password: 'logist2026demo' }, null, true);
  const manager = store.addUser({ username: 'elena.k', name: 'Елена Кузнецова', password: 'logist2026demo', role: 'admin' }, admin);
  const logist = store.addUser({ username: 'dmitry.v', name: 'Дмитрий Волков', password: 'logist2026demo', role: 'logist' }, admin);
  store.saveAvatar({ preset: 'owl' }, admin);
  store.saveAvatar({ preset: 'cat' }, manager);
  store.saveAvatar({ preset: 'robot' }, logist);

  store.importDirectory({
    transport: {
      drivers: [
        { id: 481204, name: 'Морозов Сергей Викторович' },
        { id: 481219, name: 'Громов Андрей Николаевич' },
        { id: 481245, name: 'Белов Павел Александрович' },
        { id: 481288, name: 'Тарасов Максим Игоревич' },
        { id: 481302, name: 'Ковалёв Олег Дмитриевич' },
        { id: 481340, name: 'Савельев Игорь Сергеевич' },
        { id: 481377, name: 'Фёдоров Виктор Петрович' },
      ],
      vehicles: [
        { id: 90211, name: 'SITRAK C7H 4x2', number_plate: 'А412КМ196' },
        { id: 90218, name: 'Volvo FH 460', number_plate: 'Е804УХ196' },
        { id: 90225, name: 'SCANIA R440', number_plate: 'К195МТ196' },
        { id: 90239, name: 'KAMAZ-54901 Neo', number_plate: 'М730ОР196' },
        { id: 90244, name: 'Mercedes-Benz Actros', number_plate: 'Н218АВ196' },
        { id: 90257, name: 'DAF XF 105.460', number_plate: 'О562СЕ196' },
      ],
      trailers: [
        { id: 70411, name: 'Schmitz Cargobull 92 м³', number_plate: 'АВ481266' },
        { id: 70419, name: 'Krone Profi Liner', number_plate: 'АЕ903466' },
        { id: 70426, name: 'Kögel Cargo 86 м³', number_plate: 'АК217566' },
        { id: 70438, name: 'Wielton Curtain Master', number_plate: 'АМ664066' },
      ],
    },
  }, admin.id);

  const today = businessDate(store.timeZone);
  const addDays = (iso, days) => {
    const d = new Date(`${iso}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  };

  store.saveRequest({ routeId: 61373, serviceDate: today, priority: 1, driverId: 481204, vehicleId: 90211, trailerId: 70411, note: 'Коледино → Екатеринбург, срочная подача' }, admin);
  store.saveRequest({ routeId: 61373, serviceDate: today, priority: 2, driverId: 481219, vehicleId: 90218, trailerId: 70419, note: 'Резервный экипаж на вечернее окно' }, logist);
  store.saveRequest({ routeId: 65522, serviceDate: addDays(today, 1), priority: 1, driverId: 481245, vehicleId: 90225, trailerId: 70426, note: 'Казань → Новосибирск, 86 м³' }, manager);
  const pausedReq = store.saveRequest({ routeId: 64197, serviceDate: addDays(today, 1), priority: 1, driverId: 481288, vehicleId: 90239, trailerId: null, note: 'Ожидаем подтверждение отгрузки на СЦ' }, logist);
  store.changeStatus(pausedReq.id, 'paused', pausedReq.version, manager);
  store.saveRequest({ routeId: 66091, serviceDate: addDays(today, 2), priority: 1, driverId: 481302, vehicleId: 90244, trailerId: 70438, note: 'Подольск → Тюмень, без догруза' }, admin);
  const archivedReq = store.saveRequest({ routeId: 61373, serviceDate: today, priority: 3, driverId: 481340, vehicleId: 90257, trailerId: null, note: 'Рейс выполнен в прошлой смене' }, logist);
  store.changeStatus(archivedReq.id, 'archived', archivedReq.version, admin);

  store.recordBotLog('poll_started', { routes: [61373, 65522, 66091], intervalSeconds: 30 });
  store.recordBotLog('response_received', { routeId: 61373, httpStatus: 200, durationMs: 142 });
  store.recordBotLog('poll_completed', { routes: [61373, 65522, 66091], candidates: 2, newEvents: 1 });
  store.recordBotCandidates([
    {
      id: 8941205,
      routeId: 61373,
      carDt: new Date(Date.now() + 6 * 3600000).toISOString(),
      curl: 'curl --request PUT "https://logistics.wb.ru/transport-requests-service/api/v1/transport-requests/8941205/take-by-supplier" --header "Authorization: Bearer $WB_TOKEN" --header "Content-Type: application/json" --data-raw \'{"vehicle":90211,"driver":481204,"freelancerID":null,"accept_round_trip":false}\'',
    },
  ], { response: { data: [{ transport_request_id: 8941205, route_id: 61373, status: 'created' }] } });
}

export async function startPortal() {
  const localMode=process.platform==='win32'||process.env.LOCAL_MODE==='1';
  const store = openStore(resolve(process.env.DATABASE_FILE || (process.env.DEMO_SEED === '1'?'./data/demo.sqlite':'./data/portal.sqlite')),{timeZone:process.env.PORTAL_TIMEZONE || 'Asia/Yekaterinburg'});
  if(localMode)store.stopBot('Локальный режим: включение бота запрещено.');
  if (process.env.DEMO_SEED === '1') {
    seedPreviewDemo(store);
    store.stopBot('Демонстрационный режим: мониторинг отключён.');
  }
  if (process.env.DIRECTORY_FILE && !store.catalog().importedAt) {
    try { const counts = store.importDirectory(JSON.parse((await readFile(process.env.DIRECTORY_FILE,'utf8')).replace(/^\uFEFF/,''))); console.log('Imported directory:',counts); }
    catch { console.error('Could not import DIRECTORY_FILE. Import directory.json in the portal.'); }
  }
  const botWorker=new BotWorker(store);
  initMobile(store);
  initMobileUpdates(store);initFcm(store);const pushWorker=new FcmDispatcher(store);
  const server = createPortal({store,setupToken:process.env.SETUP_TOKEN,trustProxy:process.env.TRUST_PROXY === '1',botWorker,demoMode:process.env.DEMO_SEED === '1',pushWorker,localMode});
  const port = Number(process.env.PORT || 3000), host = process.env.HOST || '0.0.0.0';
  server.listen(port,host,() => {console.log(`Local: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);if(localMode)console.log('LOCAL: bot and push dispatcher disabled; enabling bot is prohibited.');else if(process.env.DEMO_SEED !== '1'){botWorker.start();pushWorker.start();}else console.log('DEMO: monitoring disabled. Use npm run dev for the real worker.');});
  server.on('error',error => {console.error('Server error:',error.code);store.close();process.exitCode=1;});
  for (const signal of ['SIGINT','SIGTERM']) process.on(signal,() => {botWorker.stop();pushWorker.stop();server.close(() => {store.close();process.exit(0);});});
  return {server,store,botWorker};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await startPortal();
