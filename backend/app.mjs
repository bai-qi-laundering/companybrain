import {garmentNotify} from './garment-notify.mjs';
import {readFile} from 'node:fs/promises';
import {createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {sendJson} from './http-send.mjs';
import nodePath from 'node:path';
import {handleHr} from './hr-routes.mjs';
import {handleDirectory} from './directory-routes.mjs';import {handleFinance} from './finance-routes.mjs';import {handleInbox} from './inbox-routes.mjs';
import {handleEquipment} from './equipment-routes.mjs';
import {handleQuotations, QuotationStore} from './quotation-routes.mjs';
import {createEquipmentClient} from './equipment-client.mjs';
import {RepairStore, assertInvoiceRepairLink} from './equipment-repairs.mjs';
import {hasPiiKey} from './hr-crypto.mjs';
import {AppError,requireText,validateState} from './domain.mjs';
import {token,digest,cookieToken,sessionCookie,verifyPassword,hashPassword} from './security.mjs';
import {extractDraft} from './gemini.mjs';
import {understand,answerQuestion} from './assistant.mjs';
import {cameraDestination,signedCameraImageUrl} from './camera-routing.mjs';
const escapeHtml=text=>String(text).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
export function createHandler({store,config,htmlPath,line,ai=extractDraft,queryAI=understand,answerAI=answerQuestion,hr=null,publicDir=null,extract=null,classifyFinance=null,financeRevenue=null,financeExcel=null,inboxSheet=null,equipment=null,quotations=null,quotationBilling=null}){
 const equipmentApi=equipment||createEquipmentClient({baseUrl:config.equipmentUrl||'',apiKey:config.equipmentKey||''});
 const repairStore=new RepairStore(store.pool);
 const quotationStore=quotations||new QuotationStore(store.pool);
 const repairLinks=(fields,organizations)=>assertInvoiceRepairLink(fields,{organizations,equipment:equipmentApi,repairs:repairStore});
 const limits=new Map(),dummyHash=hashPassword(token());
 function limit(key,max){const now=Date.now();if(limits.size>10000)for(const [k,v] of limits)if(now-v.since>60000)limits.delete(k);let v=limits.get(key);if(!v||now-v.since>60000){v={since:now,n:0};limits.set(key,v)}if(++v.n>max)throw new AppError(429,'操作太頻繁，請一分鐘後重試');}
 async function body(req,maxBytes=3*1024*1024){let size=0,parts=[];for await(const p of req){size+=p.length;if(size>maxBytes)throw new AppError(413,'資料太大，請分批處理');parts.push(p)}try{return JSON.parse(Buffer.concat(parts).toString('utf8'))}catch{throw new AppError(400,'請提供有效的 JSON')}}
 return async(req,res)=>{res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','same-origin');res.setHeader('X-Frame-Options','DENY');res.setHeader('Cache-Control','no-store');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");const send=(status,data)=>sendJson(res,status,data,req);
 try{const path=new URL(req.url,'http://localhost').pathname;
 if(req.method==='POST'&&path==='/api/line/webhook'){if(!line)throw new AppError(503,'LINE 尚未設定');return send(200,await line.webhook(req));}
 if(req.method==='POST'&&path==='/api/camera/photo'){
  if(!line||!config.cameraApiKey||!config.cameraLinkKey)throw new AppError(503,'相機金鑰尚未設定');
  const provided=String(req.headers.authorization||'').replace(/^Bearer /i,'');
  const x=Buffer.from(provided),y=Buffer.from(config.cameraApiKey);
  if(x.length!==y.length||!timingSafeEqual(x,y))throw new AppError(401,'相機驗證失敗');
  const data=await body(req,16*1024*1024),label=requireText(data.label,'QR 標籤',80),stage=String(data.stage||'').normalize('NFKC').trim();
  if(stage!=='洗前'&&stage!=='洗後')throw new AppError(400,'請指定洗前或洗後');
  const destination=cameraDestination(label);
  if(!destination)throw new AppError(400,'QR 標籤無效');
  if(!destination.kind)throw new AppError(400,'QR 標籤需為客衣或制服');
  const base64=String(data.imageBase64||'');
  if(!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)||base64.length>14000000)throw new AppError(400,'照片格式不正確');
  const photo=Buffer.from(base64,'base64');
  if(photo.length<100||photo.length>10000000||photo[0]!==255||photo[1]!==216||photo.at(-2)!==255||photo.at(-1)!==217)throw new AppError(400,'僅支援 10MB 以下 JPEG');
  let preview=null;
  if(data.previewBase64){
    const preview64=String(data.previewBase64);
    if(!/^[A-Za-z0-9+/]+={0,2}$/.test(preview64)||preview64.length>1400000)throw new AppError(400,'預覽圖格式不正確');
    preview=Buffer.from(preview64,'base64');
    if(preview.length<100||preview.length>1000000||preview[0]!==255||preview[1]!==216||preview.at(-2)!==255||preview.at(-1)!==217)throw new AppError(400,'預覽圖僅支援 1MB 以下 JPEG');
  }
  const id=String(data.photoId||'');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw new AppError(400,'缺少有效照片 ID');
  if(!await line.db.cameraGroup(destination.hotel))throw new AppError(409,'尚未綁定飯店群組：'+destination.hotel);
  const saved=await line.db.saveCameraPhoto(id,photo,destination.label,{hotel:destination.hotel,stage,kind:destination.kind,preview});
  const done=saved.status==='delivered'||saved.status==='sent';
  return send(200,{ok:true,duplicate:done||saved.status!=='pending',photoId:id,hotel:saved.hotel,stage:saved.stage,kind:saved.kind});
 }
 if(req.method==='GET'&&path.startsWith('/api/camera/album/')){
  if(!line||!config.cameraLinkKey)throw new AppError(503,'相機金鑰尚未設定');
  const id=path.slice('/api/camera/album/'.length);
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))throw new AppError(404,'相簿不存在或已過期');
  const photos=await line.db.cameraAlbum(id);
  if(!photos.length)throw new AppError(404,'相簿不存在或已過期');
  const title=escapeHtml(photos[0].title);
  const items=photos.map((photo,index)=>{
   const url=escapeHtml(signedCameraImageUrl('',photo.id,photo.expiry,config.cameraLinkKey));
   const label='照片 '+(index+1);
   return `<li><a href="${url}"><img loading="lazy" src="${url}" alt="${label}"></a><a download="${photo.id}.jpg" href="${url}">下載${label}</a></li>`;
  }).join('');
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Referrer-Policy':'no-referrer','X-Robots-Tag':'noindex, nofollow'});
  return res.end(`<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,sans-serif;margin:24px auto;padding:0 16px;max-width:1100px;color:#18231d;background:#f6f8f6}ul{list-style:none;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:16px}li{background:white;border-radius:8px;padding:8px}img{width:100%;aspect-ratio:4/3;object-fit:contain;background:#eef2ee;border-radius:4px}a{color:#145b39}</style><main><h1>${title}</h1><p>共 ${photos.length} 張</p><ul>${items}</ul></main></html>`);
 }
 if(req.method==='GET'&&path.startsWith('/api/camera/image/')){
  if(!config.cameraLinkKey)throw new AppError(503,'相機金鑰尚未設定');
  const id=path.slice('/api/camera/image/'.length),params=new URL(req.url,'http://localhost').searchParams;
  const expiry=Number(params.get('expires')),sig=String(params.get('sig')||'');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)||!Number.isSafeInteger(expiry)||expiry<Math.floor(Date.now()/1000)||expiry>Math.floor(Date.now()/1000)+86400||!/^[0-9a-f]{64}$/.test(sig))throw new AppError(403,'照片連結無效');
  const expected=createHmac('sha256',config.cameraLinkKey).update(id+':'+expiry).digest('hex');
  if(!timingSafeEqual(Buffer.from(sig),Buffer.from(expected)))throw new AppError(403,'照片連結驗證失敗');
  const photo=await line.db.cameraPhoto(id);
  if(!photo)throw new AppError(404,'照片已過期');
  const wantPreview=params.get('preview')==='1';
  const body=wantPreview&&photo.preview&&photo.preview.length?photo.preview:photo.body;
  res.writeHead(200,{'Content-Type':'image/jpeg','Content-Length':body.length,'Cache-Control':'private, max-age=60'});
  res.end(body);return;
 }
 if(req.method==='POST'&&path==='/api/garment/notify'){if(!line)throw new AppError(503,'LINE 尚未設定');return send(202,await garmentNotify(req,{line,config}));}
 if(req.method==='GET'&&path==='/api/health'){await store.health();return send(200,{ok:true,service:'companybrain-api'})}
 if(req.method==='GET'&&['/','/index.html'].includes(path)){
  let html=await readFile(htmlPath,'utf8');
  if(publicDir){
    try{
      const js=Buffer.concat(await Promise.all(['hr-app.js','finance-app.js','inbox-app.js','quotation-app.js','quotation-assets.js','html2canvas.min.js','jspdf.umd.min.js'].map(f=>readFile(nodePath.join(publicDir,f)).catch(()=>Buffer.alloc(0)))));
      const css=Buffer.concat(await Promise.all(['hr.css','quotation.css'].map(f=>readFile(nodePath.join(publicDir,f)).catch(()=>Buffer.alloc(0)))));
      const ver=createHash('sha1').update(js).update(css).digest('hex').slice(0,10);
      html=html.replaceAll('href="/hr.css"','href="/hr.css?v='+ver+'"').replaceAll('href="/quotation.css"','href="/quotation.css?v='+ver+'"').replaceAll('src="/hr-app.js"','src="/hr-app.js?v='+ver+'"').replaceAll('src="/finance-app.js"','src="/finance-app.js?v='+ver+'"').replaceAll('src="/inbox-app.js"','src="/inbox-app.js?v='+ver+'"').replaceAll('src="/quotation-assets.js"','src="/quotation-assets.js?v='+ver+'"').replaceAll('src="/html2canvas.min.js"','src="/html2canvas.min.js?v='+ver+'"').replaceAll('src="/jspdf.umd.min.js"','src="/jspdf.umd.min.js?v='+ver+'"').replaceAll('src="/quotation-app.js"','src="/quotation-app.js?v='+ver+'"');
    }catch{}
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
  res.end(html.replace('</head>','<meta name="companybrain-runtime" content="nas"></head>'));
  return}
 if(req.method==='GET'&&publicDir&&['/hr-app.js','/hr.css','/finance-app.js','/inbox-app.js','/repairs-app.js','/quotation-app.js','/quotation.css','/quotation-assets.js','/html2canvas.min.js','/jspdf.umd.min.js'].includes(path)){
  const file=nodePath.join(publicDir,path.slice(1));
  const type=path.endsWith('.css')?'text/css; charset=utf-8':'application/javascript; charset=utf-8';
  const versioned=new URL(req.url,'http://localhost').searchParams.has('v');
  res.setHeader('Cache-Control', versioned?'public, max-age=31536000, immutable':'no-store');
  res.writeHead(200,{'Content-Type':type});
  res.end(await readFile(file));
  return}
 if(!path.startsWith('/api/'))throw new AppError(404,'找不到頁面');
 if(!['GET','HEAD'].includes(req.method)&&req.headers.origin!==config.origin)throw new AppError(403,'網址不符，請檢查 NAS 的 PUBLIC_ORIGIN');
 if(req.method==='POST'&&path==='/api/login'){limit('login:'+req.socket.remoteAddress,8);const b=await body(req),name=requireText(b.username,'帳號',100),password=requireText(b.password,'密碼',200);const user=await store.user(name);const valid=verifyPassword(password,user?.password_hash||dummyHash);if(!user||!valid)throw new AppError(401,'帳號或密碼錯誤');const raw=token(),csrf=token();await store.addSession(digest(raw),name,csrf);res.setHeader('Set-Cookie',sessionCookie(raw,config.secure));return send(200,{username:name,csrf})}
 const session=await store.session(digest(cookieToken(req)));if(!session)throw new AppError(401,'請先登入');
 if(!['GET','HEAD'].includes(req.method)&&req.headers['x-csrf-token']!==session.csrf)throw new AppError(403,'登入驗證已失效，請重新登入');
 if(req.method==='GET'&&path==='/api/session')return send(200,{username:session.username,csrf:session.csrf,geminiConfigured:Boolean(config.key&&config.key!=='PASTE_YOUR_KEY_HERE'),piiKeyConfigured:hasPiiKey(),model:config.model});
 if(req.method==='POST'&&path==='/api/logout'){await store.deleteSession(digest(cookieToken(req)));res.setHeader('Set-Cookie',sessionCookie('',config.secure,0));return send(200,{ok:true})}
 if(req.method==='GET'&&/^\/api\/files\/media-[a-f0-9]{64}$/.test(path)){const m=await line?.db.media(path.split('/').at(-1),true);if(!m)throw new AppError(404,'找不到附件');const total=m.body.length;let start=0,end=total-1,status=200;const range=req.headers.range;if(range){const match=/^bytes=(\d*)-(\d*)$/.exec(range);if(!match||(!match[1]&&!match[2])){res.writeHead(416,{'Content-Range':'bytes */'+total});res.end();return;}if(match[1]){start=Number(match[1]);end=match[2]?Number(match[2]):end;}else start=Math.max(0,total-Number(match[2]));if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>=total||end<start){res.writeHead(416,{'Content-Range':'bytes */'+total});res.end();return;}end=Math.min(end,total-1);status=206;}res.writeHead(status,{'Content-Type':m.mime,'Content-Length':end-start+1,'Content-Disposition':"inline; filename*=UTF-8''"+encodeURIComponent(m.name),'Accept-Ranges':'bytes',...(status===206?{'Content-Range':'bytes '+start+'-'+end+'/'+total}:{})});res.end(m.body.subarray(start,end+1));return;}
 if(req.method==='POST'&&path==='/api/ai/question'){limit('ai:'+session.username,10);const b=await body(req),text=requireText(b.text,'問題',8000),state=await store.read(),plan=await queryAI({text:'查詢：'+text,organizations:state.organizations,records:state.records,tasks:state.tasks,key:config.key,model:config.model});if(!['query','chat'].includes(plan.kind))throw new AppError(400,'請描述要查詢的問題');return send(200,await answerAI({text,state,plan,key:config.key,model:config.model,origin:config.origin,equipment:equipmentApi}));}
 if(req.method==='GET'&&path==='/api/state')return send(200,await store.read());
 if(req.method==='PUT'&&path==='/api/state'){const b=await body(req);if(!Number.isSafeInteger(b.revision)||b.revision<0)throw new AppError(400,'版本不正確');const state=validateState({organizations:b.organizations,records:b.records,tasks:b.tasks});return send(200,await store.save(b.revision,state,session.username));}
 if(req.method==='POST'&&path==='/api/ai/draft'){limit('ai:'+session.username,10);const b=await body(req),text=requireText(b.text,'輸入文字',8000),state=await store.read();const draft=await ai({text,organizations:state.organizations,records:state.records,tasks:state.tasks,key:config.key,model:config.model});return send(200,{draft,sourceText:text})}
 if(path.startsWith('/api/directory/')){if(await handleDirectory(req,res,{store,hr,session,method:req.method,path}))return;throw new AppError(404,'找不到這項功能')}
 if(path==='/api/finance/inbox'||path==='/api/inbox'||path.startsWith('/api/inbox/')){if(await handleInbox(req,res,{store,hr,session,method:req.method,path,config,classify:classifyFinance,extract,sheet:inboxSheet,repairLinks}))return;throw new AppError(404,'找不到這項功能')}
 if(path.startsWith('/api/finance/')){if(await handleFinance(req,res,{store,session,method:req.method,path,config,classify:classifyFinance,repairLinks,...(financeRevenue?{fetchRevenue:financeRevenue}:{}),...(financeExcel?{parseExcel:financeExcel}:{})}))return;throw new AppError(404,'找不到這項功能')}
 if(path.startsWith('/api/equipment')){if(await handleEquipment(req,res,{store,repairs:repairStore,equipment:equipmentApi,session,method:req.method,path}))return;throw new AppError(404,'找不到這項功能')}
 if(path.includes('/quotations')){if(await handleQuotations(req,res,{store,quotations:quotationStore,session,method:req.method,path,billing:quotationBilling}))return;throw new AppError(404,'找不到這項功能')}
 if(path.startsWith('/api/hr')){if(await handleHr(req,res,{hr,session,method:req.method,path,config,extract}))return;throw new AppError(404,'找不到這項功能')}
 throw new AppError(404,'找不到這項功能');
 }catch(e){if(!res.headersSent)send(e.status||500,{error:e.status?e.message:'服務暫時無法處理，請查看 NAS 容器狀態'});else res.end();if(!e.status)console.error('companybrain request failed:',e.code||e.name);}
 };
}
