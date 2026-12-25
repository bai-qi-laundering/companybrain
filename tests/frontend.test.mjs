import test from 'node:test';import assert from 'node:assert/strict';import vm from 'node:vm';import {readFile} from 'node:fs/promises';import {webcrypto} from 'node:crypto';import {initialState,validateState} from '../backend/domain.mjs';
const script=(await readFile(new URL('../index.html',import.meta.url),'utf8')).match(/<script>([\s\S]*?)<\/script>/)[1];
function sandbox(nas){const nodes={},persisted={};let conflict=false,state={revision:0,...structuredClone(initialState)};function element(){return {value:'',open:false,innerHTML:'',textContent:'',hidden:true,elements:new Proxy({}, {get:(o,k)=>k==='namedItem'?name=>o[name]??=element():o[k]??=element()}),classList:{toggle(){}},addEventListener(type,fn){this.listeners??={};this.listeners[type]=fn},querySelector(selector){return selector==='[type="submit"]'?this.submit??=element():null},reset(){},focus(){},reportValidity(){return true},setCustomValidity(){},showModal(){this.open=true},close(){this.open=false}}}const $=selector=>{if(selector.startsWith('meta['))return nas?{}:null;if(selector==='dialog[open]')return Object.values(nodes).find(n=>n.open)||null;return nodes[selector]??=element()};const calls=[];const context={document:{querySelector:$,querySelectorAll:()=>[],addEventListener(){}},localStorage:{getItem:k=>persisted[k]||null,setItem:(k,v)=>persisted[k]=v},Intl,Date,console,AbortController,URLSearchParams,location:{search:''},crypto:webcrypto,setTimeout:()=>1,clearTimeout(){},setInterval:()=>1,URL,Blob,window:{scrollTo(){}},alert(){},confirm:()=>true,fetch:async(path,options)=>{calls.push({path,options});if(path==='/api/session')return {ok:true,json:async()=>({csrf:'csrf',username:'admin1'})};if(path==='/api/state'){if(options.method==='PUT'){if(conflict)return {ok:false,status:409,json:async()=>({error:'版本衝突'})};state={...JSON.parse(options.body),revision:state.revision+1}}return {ok:true,json:async()=>structuredClone(state)}}throw new Error(path)},FormData:class{constructor(f){this.f=f}get(k){return this.f.data[k]}}};vm.createContext(context);vm.runInContext(script,context);return {$,context,calls,persisted,setConflict:()=>conflict=true,setState:value=>state=value,read:()=>state}}
test('NAS boot loads real data and writes only after acknowledgement',async()=>{const c=sandbox(true);await new Promise(r=>setTimeout(r,0));assert.equal(vm.runInContext('nasReady',c.context),true);assert(!c.$('#content').innerHTML.includes('準備合約續約'));assert(!c.$('#content').innerHTML.includes('class="org"'));const f=c.$('#task-form');f.data={title:'測試待辦',dueDate:'2026-10-07',org:'baiqi',note:'測試'};await f.onsubmit({preventDefault(){},target:f});assert.equal(c.read().tasks.length,1);assert.equal(c.read().records.length,1);assert.equal(c.read().records[0].linkedTaskId,c.read().tasks[0].id);assert.equal(c.read().revision,1);assert.equal(c.calls.at(-1).options.headers['X-CSRF-Token'],'csrf');assert.equal(Object.keys(c.persisted).length,0);c.setConflict();f.data.title='不應寫入';await f.onsubmit({preventDefault(){},target:f});assert.equal(c.read().tasks.length,1);assert(c.$('#sync-error').textContent.includes('衝突'));});
test('static demo still stores locally and does not call Gemini',async()=>{const c=sandbox(false),f=c.$('#task-form');f.data={title:'本機待辦',dueDate:'',org:'baiqi',note:''};await f.onsubmit({preventDefault(){},target:f});assert(c.persisted['company-memory-tasks-v1']);assert.equal(c.calls.length,0);});

test('directory edits rebase over unrelated LINE writes, but retain form on same-entity conflict',async()=>{
 const c=sandbox(true);await new Promise(r=>setTimeout(r,0));vm.runInContext("openOrg('baiqi')",c.context);
 const form=c.$('#org-form');form.data={name:'百麒',kind:'內部管理',contact:'新窗口',role:'秘書',manager:'',contract:'',memo:'已修改',prices:'浴巾，18，2026-10-12\n\n'};
 const remote=structuredClone(c.read());remote.revision++;remote.tasks.push({id:'line-task',title:'LINE 新增',org:null,dueDate:'2026-10-15',note:'',done:false});c.setState(remote);
 // Make the mock server enforce the real revision lease.
 const originalFetch=c.context.fetch;c.context.fetch=async(path,options)=>path==='/api/state'&&options.method==='PUT'&&JSON.parse(options.body).revision!==c.read().revision?{ok:false,status:409,json:async()=>({error:'版本衝突'})}:originalFetch(path,options);
 await form.onsubmit({preventDefault(){},target:form});assert.equal(c.read().tasks.length,1);assert.equal(c.read().organizations[0].contact,'新窗口');assert.equal(c.read().organizations[0].kind,'內部管理');assert.equal(c.read().organizations[0].prices.length,1);assert.equal(c.$('#org-dialog').open,false);assert.equal(c.read().revision,2);
 vm.runInContext("openOrg('baiqi')",c.context);const conflicting=structuredClone(c.read());conflicting.revision++;conflicting.organizations[0].contact='另一位主管';c.setState(conflicting);form.data.contact='我的修改';
 await form.onsubmit({preventDefault(){},target:form});assert.equal(c.read().organizations[0].contact,'另一位主管');assert.equal(c.$('#org-dialog').open,true);assert.equal(form.data.contact,'我的修改');assert(c.$('#org-error').textContent.includes('已被其他人修改'));assert.equal(c.$('#org-error').hidden,false);
});

test('CSV imports accept Excel BOM, quoted multiline text, custom categories and unlinked tasks atomically',async()=>{
 const c=sandbox(false),run=code=>vm.runInContext(code,c.context);c.context.input='\uFEFF名稱,分類,備註\r\n洲際,飯店,"枕套,同一車\n上面不能放東西"\r\n秘書,管理層,聯繫\r\n';c.context.inputState=structuredClone(initialState);
 let prepared=run("prepareCsvImport(input,'organizations',inputState)");assert.equal(prepared.added,2);assert.equal(prepared.state.organizations[2].kind,'管理層');assert.equal(prepared.state.organizations[1].memo,'枕套,同一車\n上面不能放東西');c.context.inputState=JSON.parse(JSON.stringify(prepared.state));
 prepared=run("prepareCsvImport(input,'organizations',inputState)");assert.equal(prepared.added,0);assert.equal(prepared.skipped,2);
 c.context.input='事項,日期,備註\n拜訪親友,2026-10-15,不在名錄\n安排出差,,未定日期\n';prepared=run("prepareCsvImport(input,'tasks',inputState)");assert.equal(prepared.state.tasks.length,2);assert.equal(prepared.state.tasks[0].org,null);assert.equal(prepared.state.tasks[1].dueDate,null);
 c.context.input='事項,日期,備註\n正常,2026-10-15,\n錯誤,2026-02-30,\n';assert.throws(()=>run("prepareCsvImport(input,'tasks',inputState)"),/第3列/);assert.equal(c.context.inputState.tasks.length,0);
 c.context.input='事項,日期,對象,備註\n洲際客訴,2026-10-12,洲際,枕套同車\n';prepared=run("prepareCsvImport(input,'records',inputState)");assert.equal(prepared.state.records[0].org,c.context.inputState.organizations[1].id);
 c.context.input='事項,日期,對象\n洲際客訴,2026-10-12,不存在\n';assert.throws(()=>run("prepareCsvImport(input,'records',inputState)"),/名錄沒有/);
 assert.throws(()=>run("parseCsv('事項,日期\\n\\\"未閉合,2026-10-15')"),/引號未關閉/);
});

test('JSON import preserves attachment links and skips unchanged records independent of key order',async()=>{
 const c=sandbox(false);c.context.importState=structuredClone(initialState);const r={id:'photo',org:'baiqi',date:'2026-10-12',type:'客訴',title:'照片',note:'',amount:null,relatedOrg:null,attachments:[{id:'media-'+'a'.repeat(64),mime:'image/jpeg',name:'照片.jpg'}]};c.context.importState.records.push(r);c.context.backup={organizations:structuredClone(initialState.organizations),records:[Object.fromEntries(Object.entries(r).reverse())],tasks:[]};const prepared=vm.runInContext('prepareBackupImport(backup,importState)',c.context);assert.equal(prepared.added,0);assert.equal(prepared.state.records[0].attachments[0].id,r.attachments[0].id);
});

test('supplier packaging quotes save, display, reopen and export alongside existing structured prices',async()=>{
 const c=sandbox(true);await new Promise(r=>setTimeout(r,0));vm.runInContext("openOrg('baiqi')",c.context);const form=c.$('#org-form');form.data={name:'百麒',kind:'內部',contact:'',role:'',manager:'',contract:'',memo:'',prices:'鹽 50kg/包 $245\n浴巾,18,2026-10-01\n洗劑 <大桶> $1,200'};await form.onsubmit({preventDefault(){},target:form});
 const o=c.read().organizations[0];assert.equal(o.priceNotes,'鹽 50kg/包 $245\n洗劑 <大桶> $1,200');assert.deepEqual(o.prices,[['浴巾',18,'2026-10-01']]);assert.equal(c.$('#org-dialog').open,false);c.context.savedOrg=o;const html=vm.runInContext('priceTable(savedOrg)',c.context);assert(html.includes('鹽 50kg/包 $245'));assert(html.includes('洗劑 &lt;大桶&gt; $1,200'));assert(html.includes('<table>'));
 vm.runInContext("openOrg('baiqi')",c.context);assert(c.$('#org-form').elements.prices.value.includes('鹽 50kg/包 $245'));form.data.prices=c.$('#org-form').elements.prices.value;await form.onsubmit({preventDefault(){},target:form});assert.equal(c.read().organizations[0].priceNotes,o.priceNotes);assert.deepEqual(c.read().organizations[0].prices,o.prices);
 c.context.csv='名稱,分類,價格說明\n鹽供應商,原料商,鹽 50kg/包 $245\n';c.context.emptyState=structuredClone(initialState);assert.equal(vm.runInContext("prepareCsvImport(csv,'organizations',emptyState).state.organizations.at(-1).priceNotes",c.context),'鹽 50kg/包 $245');
});

test('record deletion confirms, removes only the selected record and preserves unrelated LINE writes',async()=>{
 const c=sandbox(true);await new Promise(r=>setTimeout(r,0));const row=id=>({id,org:'baiqi',date:'2026-10-12',type:'一般紀錄',title:id,note:'',amount:null});const state=structuredClone(c.read());state.records=[row('one'),row('two')];c.setState(state);await vm.runInContext('refreshNas()',c.context);c.context.confirm=()=>false;await vm.runInContext("deleteRecord('one')",c.context);assert.equal(c.read().records.length,2);
 c.context.confirm=()=>true;const latest=structuredClone(c.read());latest.records.push(row('line-new'));latest.revision++;c.setState(latest);const originalFetch=c.context.fetch;c.context.fetch=async(path,options)=>path==='/api/state'&&options.method==='PUT'&&JSON.parse(options.body).revision!==c.read().revision?{ok:false,status:409,json:async()=>({error:'版本衝突'})}:originalFetch(path,options);
 assert(vm.runInContext('eventHTML(records[0])',c.context).includes('data-record-delete="one"'));await vm.runInContext("deleteRecord('one')",c.context);assert.deepEqual(c.read().records.map(x=>x.id),['two','line-new']);assert.equal(c.read().organizations.length,1);
 const changed=structuredClone(c.read());await vm.runInContext('refreshNas()',c.context);changed.revision++;changed.records[0].title='主管更新';c.setState(changed);await vm.runInContext("deleteRecord('two')",c.context);assert.equal(c.read().records.length,2);assert(c.$('#sync-error').textContent.includes('已被其他人修改'));
});

test('directory categories use a dropdown and explicit new-category input; aliases persist',async()=>{
 const c=sandbox(true);await new Promise(r=>setTimeout(r,0));vm.runInContext("openOrg('baiqi')",c.context);const f=c.$('#org-form');assert(f.elements.kind.innerHTML.includes('＋ 新增分類'));f.elements.kind.value='__custom__';vm.runInContext('updateCustomKind()',c.context);assert.equal(c.$('#custom-kind-label').hidden,false);assert.equal(f.elements.customKind.required,true);
 f.data={name:'百麒',kind:'__custom__',customKind:'物流夥伴',aliases:'百麒公司、百麒國際',contact:'',role:'',manager:'',contract:'',memo:'',prices:''};await f.onsubmit({preventDefault(){},target:f});assert.equal(c.read().organizations[0].kind,'物流夥伴');assert.deepEqual(c.read().organizations[0].aliases,['百麒公司','百麒國際']);vm.runInContext("openOrg('baiqi')",c.context);assert(f.elements.kind.innerHTML.includes('物流夥伴'));assert.equal(f.elements.kind.value,'物流夥伴');assert.equal(c.$('#custom-kind-label').hidden,true);assert.equal(f.elements.aliases.value,'百麒公司、百麒國際');
});


test('renewal action saves the date-bound status and a history record together and ignores repeat clicks',async()=>{
 const c=sandbox(true),run=code=>vm.runInContext(code,c.context);
 const initial=structuredClone(initialState);
 initial.organizations.push({...initial.organizations[0],id:'hotel',name:'飯店',contract:'2025/11/12–2026/11/11'});
 c.setState({revision:0,...initial});
 await new Promise(r=>setTimeout(r,0));
 run("selected='hotel'; tab='合約與價格'; render()");
 assert.match(c.$('#content').innerHTML,/2026-11-11/);
 assert.match(c.$('#content').innerHTML,/報價已送出/);
 await run("updateRenewal('hotel','2026-11-11','quote-sent')");
 await run("updateRenewal('hotel','2026-11-11','quote-sent')");
 const saved=c.read();validateState(saved);
 assert.equal(saved.revision,1);
 assert.equal(saved.records.length,1);
 assert.equal(saved.records[0].title,'已送出續約報價');
 assert.equal(saved.records[0].date,saved.organizations[1].renewal.date);
 assert.equal(saved.organizations[1].contract,initial.organizations[1].contract);
 assert.match(c.$('#content').innerHTML,/已送報價，待續約/);
 await run("updateRenewal('hotel','2026-11-11','reset')");
 assert.equal(c.read().organizations[1].renewal,undefined);
 assert.match(c.$('#content').innerHTML,/續約報價未送出/);
});

test('對象名錄 is hidden from the sidebar; 內部 and unknown kinds stay under 廠商 so LINE data has no orphans',async()=>{
 const html=await readFile(new URL('../index.html',import.meta.url),'utf8');
 assert(!html.includes('data-view="directory"'));
 assert(html.includes('data-view="vendors"'));
 assert(html.includes('data-view="clients"'));
 assert(html.includes('<span>客戶</span>'));
 assert(!html.includes('<span>客人</span>'));
 assert(html.includes("clients:'客戶'"));
 assert(html.includes('＋ 新增客戶'));
 assert(html.includes("isClientOrg(o)?'客戶':'廠商'"));
 const clientsPage=sandbox(false);await new Promise(r=>setTimeout(r,0));
 vm.runInContext("view='clients';selected=null;render()",clientsPage.context);
 assert.match(clientsPage.$('#content').innerHTML,/<h1>客戶<\/h1>/);
 assert.match(clientsPage.$('#content').innerHTML,/＋ 新增客戶/);
 assert.doesNotMatch(clientsPage.$('#content').innerHTML,/新增客人/);
 assert(html.includes('對象文件夾'));
 assert(html.includes('directoryDocsShell'));
 const c=sandbox(true);await new Promise(r=>setTimeout(r,0));
 const run=code=>vm.runInContext(code,c.context);
 const extra=[{id:'dashin',name:'大信設備',kind:'設備商',contact:'',role:'',manager:'',contract:'',memo:'',aliases:[],prices:[],contractEndDate:''},{id:'unknown-org',name:'未分類廠商',kind:'',contact:'',role:'',manager:'',contract:'',memo:'',aliases:[],prices:[],contractEndDate:''},{id:'intercontinental',name:'高雄洲際飯店',kind:'飯店',contact:'',role:'',manager:'',contract:'',memo:'',aliases:['洲際'],prices:[],contractEndDate:''}];
 c.context.extraOrgs=extra;
 run('organizations=organizations.concat(extraOrgs)');
 assert.deepEqual(run('organizations.filter(o=>!isVendorOrg(o)&&!isClientOrg(o)).map(o=>o.id)'),[]);
 const vendorIds=run('organizations.filter(isVendorOrg).map(o=>o.id)').sort();
 const clientIds=run('organizations.filter(isClientOrg).map(o=>o.id)').sort();
 assert(vendorIds.includes('baiqi'));
 assert(vendorIds.includes('dashin'));
 assert(vendorIds.includes('unknown-org'));
 assert(clientIds.includes('intercontinental'));
 assert(!vendorIds.includes('intercontinental'));
 assert.equal(run("navigate('directory'),view"),'vendors');
 run("handleSourceLink=handleSourceLink;selected=null;view='vendors'");
 c.context.location.search='?org=intercontinental';
 run("handledSourceLink=false;handleSourceLink()");
 assert.equal(run('view'),'clients');
 assert.equal(run('selected'),'intercontinental');
 c.context.location.search='?org=dashin';
 run("handledSourceLink=false;handleSourceLink()");
 assert.equal(run('view'),'vendors');
 assert.equal(run('selected'),'dashin');
});

test('vendor overview shows that vendor folder and an upload control next to remit', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert(html.includes('廠商資料夾'));
  assert(html.includes('directory-doc-drop'));
  assert(html.includes("isVendorOrg(o)?directoryDocsShell(o):''"));
  const c = sandbox(true);
  await new Promise((r) => setTimeout(r, 0));
  vm.runInContext("organizations=organizations.concat([{id:'equipment',name:'青禾設備',kind:'設備商',mark:'青',en:'',contact:'',role:'',manager:'',contract:'',memo:'',prices:[]},{id:'nikko',name:'日航',kind:'飯店',mark:'日',en:'',contact:'',role:'',manager:'',contract:'',memo:'',prices:[]}]); selected='equipment'; view='vendors'; tab='總覽'; render()", c.context);
  const page = c.$('#content').innerHTML;
  assert(page.includes('廠商資料夾'));
  assert(page.includes('id="directory-doc-input"'));
  assert(page.includes('id="directory-doc-drop"'));
  assert(page.includes('id="fin-org-pay"'));
  assert(page.includes('data-org="equipment"'));
  vm.runInContext("tab='文件'; render()", c.context);
  assert(c.$('#content').innerHTML.includes('廠商資料夾'));
  vm.runInContext("selected='nikko'; view='clients'; tab='總覽'; render()", c.context);
  assert(!c.$('#content').innerHTML.includes('id="directory-doc-drop"'));
});

test('inbox passbook review can switch between employee and vendor', async () => {
  const js = await readFile(new URL('../public/inbox-app.js', import.meta.url), 'utf8');
  assert(js.includes('name="party" value="employee"'));
  assert(js.includes('name="party" value="vendor"'));
  assert(js.includes('請選擇要歸到員工或廠商'));
  assert(js.includes("party: 'vendor'"));
});

test('header search for 天車 shows 永隆五金 with a highlighted record snippet',async()=>{
 const c=sandbox(false);
 const run=code=>vm.runInContext(code,c.context);
 run('organizations=organizations.concat([{id:"yonglong",name:"永隆五金",kind:"設備商",mark:"永",en:"",contact:"王先生",role:"窗口",manager:"",contract:"",memo:"",aliases:[],keywords:[],prices:[],contractEndDate:""}])');
 run('records=records.concat([{id:"r-crane",org:"yonglong",relatedOrg:null,date:"2026-03-12",type:"一般紀錄",title:"天車維修",note:"廠內天車保養完成",amount:null,attachments:[]}])');
 run("view='vendors';filter='全部';$('#search').value='天車';render()");
 const html=c.$('#content').innerHTML;
 assert(html.includes('永隆五金'));
 assert(html.includes('<mark>')||html.includes('天車維修'));
 assert(!html.includes('沒有符合的對象'));
});

test('header search finds vendor created from business card by its card keywords and shows keywords on detail page',async()=>{
 const js = await readFile(new URL('../public/inbox-app.js', import.meta.url), 'utf8');
 assert(js.includes('name="cKeywords"'));
 assert(js.includes('（＋ 新增名片上的店家）'));
 const c=sandbox(false);
 const run=code=>vm.runInContext(code,c.context);
 run('organizations=organizations.concat([{id:"boiler-card",name:"宏達鍋爐機電行",kind:"設備商",mark:"宏",en:"",contact:"陳師傅（技師） 0933-111-222",role:"技師",manager:"尚未提供",contract:"尚未提供",memo:"專業蒸汽鍋爐維修保養；統編：87654321",aliases:[],keywords:["蒸汽鍋爐維修","熱交換器","管路焊接"],prices:[],contractEndDate:""}])');
 run("view='vendors';filter='全部';$('#search').value='熱交換器';render()");
 const listHtml=c.$('#content').innerHTML;
 assert(listHtml.includes('宏達鍋爐機電行'));
 assert(listHtml.includes('關鍵字：<mark>熱交換器</mark>'));
 run("selected='boiler-card';tab='總覽';render()");
 const detailHtml=c.$('#content').innerHTML;
 assert(detailHtml.includes('蒸汽鍋爐維修、熱交換器、管路焊接'));
});

test('login loads company data while the login dialog is still open', async () => {
  const c = sandbox(true);
  await new Promise((r) => setTimeout(r, 0));
  const orig = c.context.fetch;
  c.context.fetch = async (path, options) => path === '/api/login'
    ? {ok: true, status: 200, json: async () => ({csrf: 'csrf-login'})}
    : orig(path, options);
  const run = (code) => vm.runInContext(code, c.context);
  run("nasReady=false; organizations=[]; records=[]; tasks=[]; render(); renderConnection(); $('#login-dialog').showModal();");
  assert.equal(c.$('#login-dialog').open, true);
  assert.match(c.$('#content').innerHTML, /登入後即可查看/);
  assert.equal(run('nasReady'), false);
  await run('refreshNas()');
  assert.equal(run('nasReady'), false, 'open dialog still blocks background refresh');
  const form = c.$('#login-form');
  form.querySelector = (sel) => (sel === 'button' || sel === '[type="submit"]') ? (form._btn ||= {disabled: false}) : null;
  form.elements.username.value = 'admin1';
  form.elements.password.value = 'secret';
  await form.onsubmit({preventDefault(){}, target: form});
  assert.equal(run('nasReady'), true);
  assert.equal(c.$('#login-dialog').open, false);
  assert.equal(form.elements.password.value, '');
  assert.equal(c.$('#login-error').textContent, '');
  assert.doesNotMatch(c.$('#content').innerHTML, /登入後即可查看/);
  assert.match(c.$('#connection-bar').innerHTML, /NAS 已連線/);
  assert.equal(run('nasCsrf'), 'csrf-login');
});

test('clicks inside vendor payment terms do not rebuild the form', async () => {
  const c = sandbox(true);
  await new Promise((r) => setTimeout(r, 0));
  const panel = {dataset: {org: 'equipment'}};
  const card = {dataset: {org: 'equipment'}};
  c.context.document.querySelectorAll = (sel) => {
    if (sel === 'button.org[data-org]') return [card];
    if (sel === '[data-org]') return [panel, card];
    return [];
  };
  const box = c.$('#fin-org-pay');
  box.dataset = {org: 'equipment'};
  const saved = [];
  const orig = c.context.fetch;
  c.context.fetch = async (path, options) => {
    if (String(path).includes('/remit')) {
      if (options && options.method === 'PUT') {
        saved.push(JSON.parse(options.body));
        return {ok: true, status: 200, json: async () => ({payTerms: saved.at(-1).payTerms, payInstallments: saved.at(-1).payInstallments, bank: saved.at(-1).bank || '', branch: '', accountName: '', accountLast4: '1234', accountMasked: '••••1234', account: ''})};
      }
      return {ok: true, status: 200, json: async () => ({payTerms: '月結', payInstallments: null, bank: '合庫', branch: '市府', accountName: '永福', accountLast4: '1234', accountMasked: '••••1234', account: ''})};
    }
    return orig(path, options);
  };
  vm.runInContext("organizations=organizations.concat([{id:'equipment',name:'青禾設備',kind:'設備商',mark:'青',en:'',contact:'',role:'',manager:'',contract:'',memo:'',prices:[]}]); selected='equipment'; view='vendors'; tab='總覽'; render()", c.context);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(panel.onclick, undefined);
  assert.equal(typeof card.onclick, 'function');
  const page = c.$('#content').innerHTML;
  assert.match(page, /id="fin-org-pay"/);
  assert.match(page, /data-org="equipment"/);
  const formHtml = box.innerHTML;
  assert.match(formHtml, /<select name="payTerms">/);
  for (const term of ['當月', '月結', '分期']) assert.match(formHtml, new RegExp('value="' + term + '"'));
  assert.match(formHtml, /value="月結" selected/);
  const selectHtml = formHtml.match(/<select name="payTerms">[\s\S]*?<\/select>/)[0];
  assert.doesNotMatch(selectHtml, /readonly|disabled/);
  assert.match(formHtml, /name="account"[^>]*readonly/);
  assert.match(formHtml, /••••1234/);
  const before = c.$('#content').innerHTML;
  if (panel.onclick) panel.onclick();
  assert.equal(c.$('#content').innerHTML, before);
  card.onclick();
  assert.equal(vm.runInContext('selected', c.context), 'equipment');
});

test('customer org detail has an 帳務 tab and vendor remit panel stays', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /client-fin-cards/);
  assert.match(html, /@media\(max-width:760px\)\{\.client-fin-tablewrap\{display:none\}/);
  const c = sandbox(true);
  await new Promise((r) => setTimeout(r, 0));
  const run = (code) => vm.runInContext(code, c.context);
  run(`organizations=organizations.concat([
    {id:'equipment',name:'青禾設備',kind:'設備商',mark:'青',en:'',contact:'',role:'',manager:'',contract:'',memo:'',prices:[]},
    {id:'nikko',name:'日航',kind:'飯店',mark:'日',en:'',contact:'林小姐',role:'採購',manager:'',contract:'',memo:'',prices:[]}
  ])`);
  run("selected='equipment'; view='vendors'; tab='總覽'; render()");
  const vendor = c.$('#content').innerHTML;
  assert.match(vendor, /id="fin-org-pay"/);
  assert.match(vendor, /data-org="equipment"/);
  assert.doesNotMatch(vendor, /data-tab="帳務"/);
  assert.match(vendor, /data-tab="維修紀錄"/);
  assert.match(vendor, /id="repair-teaser"/);
  assert.doesNotMatch(vendor, /id="client-finance"/);
  run("selected='nikko'; view='clients'; tab='總覽'; render()");
  const overview = c.$('#content').innerHTML;
  assert.match(overview, /data-tab="帳務"/);
  assert.doesNotMatch(overview, /data-tab="維修紀錄"/);
  assert.doesNotMatch(overview, /id="fin-org-pay"/);
  assert.doesNotMatch(overview, /id="client-finance"/);
  run("tab='帳務'; render()");
  const page = c.$('#content').innerHTML;
  assert.match(page, /data-tab="帳務"[^>]*class="active"|class="active"[^>]*data-tab="帳務"/);
  assert.match(page, /id="client-finance"/);
  assert.match(page, /data-org="nikko"/);
  assert.match(page, /入帳載入中/);
  assert.doesNotMatch(page, /id="fin-org-pay"/);
  const filled = run(`clientFinanceHTML([
    {id:'1', month:'2026-03', kind:'income', category:'收入（點收表）', company:'日聖', total:210, description:'帳期 2026-03 點收表；入帳日 2026-04-02；付款方式 現金；備註 尾款'},
    {id:'2', month:'2026-01', kind:'income', category:'收入（點收表）', company:'百麒', total:1050, description:'帳期 2026-01 點收表；入帳日 2026-02-15；付款方式 匯款；備註 元月<script>'},
    {id:'3', month:'2025-12', kind:'income', category:'收入（點收表）', company:'百富', total:80, description:'帳期 2025-12 點收表；入帳日 2026-01-05；付款方式 支票；備註 舊帳'},
    {id:'4', month:'2026-01', kind:'expense', category:'電費', total:9999, description:'不該出現'}
  ])`);
  for (const label of ['帳期月份', '入帳日', '入帳金額', '開票公司', '付款方式', '備註', '年度合計']) assert.match(filled, new RegExp(label));
  assert.match(filled, /2026-02-15/);
  assert.match(filled, /匯款/);
  assert.match(filled, /百麒/);
  assert.match(filled, /日聖/);
  assert.match(filled, /現金/);
  assert.match(filled, /支票/);
  assert.match(filled, /舊帳/);
  assert.match(filled, /data-year="2026"/);
  assert.match(filled, /data-year="2025"/);
  assert.ok(filled.indexOf('data-year="2026"') < filled.indexOf('data-year="2025"'));
  assert.ok(filled.indexOf('>2026-01<') < filled.indexOf('>2026-03<'));
  assert.match(filled, new RegExp(run('money(1260)').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(filled, new RegExp(run('money(80)').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(filled, /9999/);
  assert.doesNotMatch(filled, /不該出現/);
  assert.match(filled, /元月&lt;script&gt;/);
  assert.doesNotMatch(filled, /<script>/);
  assert.match(run('clientFinanceHTML([])'), /這家客人還沒有入帳紀錄/);
  assert.match(run('clientFinanceHTML([{kind:"expense",month:"2026-01",total:1}])'), /這家客人還沒有入帳紀錄/);
  const seen = [];
  const orig = c.context.fetch;
  c.context.fetch = async (path, options) => {
    if (String(path).startsWith('/api/finance/entries')) {
      seen.push(String(path));
      return {ok: true, status: 200, json: async () => ({entries: [{id: 'row', month: '2026-01', kind: 'income', company: '百麒', total: 1050, description: '帳期 2026-01 點收表；入帳日 2026-02-15；付款方式 匯款；備註 元月'}]})};
    }
    return orig(path, options);
  };
  c.$('#client-finance').dataset = {org: 'nikko'};
  await run('bindClientFinance()');
  assert.deepEqual(seen, ['/api/finance/entries?orgId=nikko']);
  const body = c.$('#client-finance-body').innerHTML;
  assert.match(body, /2026-02-15/);
  assert.match(body, /年度合計/);
  assert.match(body, /帳期月份/);
  run("selected='equipment'; view='vendors'; tab='總覽'; render()");
  assert.match(c.$('#content').innerHTML, /id="fin-org-pay"/);
  assert.doesNotMatch(c.$('#content').innerHTML, /data-tab="帳務"/);
});

test('a reload draws the staff page again when an employee was open', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /sessionStorage\.getItem\('companybrain-hr-open'\)\?'staff':'home'/);
  assert.match(html, /await refreshNas\(\);if\(view==='staff'\)render\(\)/);
});

test('background NAS refresh leaves an open HR form alone', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert(html.includes('function syncBlocked'));
  assert(html.includes('正在載入人事資料'));
  assert(html.includes('if(hrOpen&&!(opts&&opts.manual))'));
  const c = sandbox(true);
  await new Promise((r) => setTimeout(r, 0));
  vm.runInContext("view='staff';", c.context);
  c.$('#content').innerHTML = '<div id="hr-root"><p id="keep">編輯中</p></div>';
  const before = c.$('#content').innerHTML;
  await vm.runInContext('refreshNas()', c.context);
  assert.equal(c.$('#content').innerHTML, before);
  assert.ok(before.includes('編輯中'));
});
