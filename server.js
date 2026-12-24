// Grade 6 study site - plain Node 18+, no dependencies.
const http=require('http'),fs=require('fs'),path=require('path');
const PORT=process.env.PORT||3000, ADMIN=process.env.ADMIN_TOKEN||'';
const KEY=process.env.AI_API_KEY||'', BASE=process.env.AI_BASE_URL||'https://api.openai.com/v1', MODEL=process.env.AI_MODEL||'gpt-4o-mini';
const DATA=path.join(__dirname,'data','content.json');
// Supabase (optional): if SUPABASE_URL + SUPABASE_SERVICE_KEY are set, content and scores live in the database; otherwise the local file is used.
const SB=(process.env.SUPABASE_URL||'').replace(/\/+$/,''), SBK=process.env.SUPABASE_SERVICE_KEY||'', USE_SB=!!(SB&&SBK);
const sbh=(extra={})=>({apikey:SBK,...(SBK.startsWith('eyJ')?{Authorization:'Bearer '+SBK}:{}),'Content-Type':'application/json',...extra});
let CACHE=null;
const load=()=>CACHE||(CACHE=JSON.parse(fs.readFileSync(DATA,'utf8')));
async function sbSave(c){
  const r=await fetch(SB+'/rest/v1/site_content',{method:'POST',headers:sbh({Prefer:'resolution=merge-duplicates,return=minimal'}),body:JSON.stringify({id:'main',data:c,updated_at:new Date().toISOString()})});
  if(!r.ok)throw new Error('supabase save '+r.status+' '+(await r.text()).slice(0,200));
}
async function sbInit(){
  if(!USE_SB){console.log('storage: local file');return}
  try{
    const r=await fetch(SB+'/rest/v1/site_content?id=eq.main&select=data',{headers:sbh()});
    if(!r.ok)throw new Error('read '+r.status+' '+(await r.text()).slice(0,200));
    const rows=await r.json();
    if(rows.length&&process.env.RESEED!=='1'){CACHE=rows[0].data;console.log('storage: supabase (loaded)')}
    else{await sbSave(load());console.log('storage: supabase (seeded from file)')}
  }catch(e){console.error('supabase init failed, using local file:',e.message)}
}
const save=async c=>{c.updated=new Date().toISOString().slice(0,10);CACHE=c;try{fs.writeFileSync(DATA,JSON.stringify(c,null,1))}catch{}if(USE_SB)await sbSave(c)};
const cleanNick=t=>String(t||'').replace(/[<>&"'\\]/g,'').trim().slice(0,20);
async function addScore(b){
  const nick=cleanNick(b.nick),subject=String(b.subject||'').slice(0,30),score=+b.score,total=+b.total;
  if(!nick||!subject||!Number.isInteger(score)||!Number.isInteger(total)||total<1||total>50||score<0||score>total)return {ok:false,reason:'bad'};
  if(!USE_SB)return {ok:false,reason:'no-db'};
  const r=await fetch(SB+'/rest/v1/scores',{method:'POST',headers:sbh({Prefer:'return=minimal'}),body:JSON.stringify({nick,subject,score,total})});
  return {ok:r.ok};
}
async function getScores(nick){
  if(!USE_SB)return {enabled:false,top:[],mine:[]};
  const r=await fetch(SB+'/rest/v1/scores?select=nick,subject,score,total,created_at&order=created_at.desc&limit=1000',{headers:sbh()});
  if(!r.ok)return {enabled:true,top:[],mine:[]};
  const rows=await r.json(),agg={};
  for(const x of rows){const a=agg[x.nick]||(agg[x.nick]={nick:x.nick,score:0,total:0,tests:0});a.score+=x.score;a.total+=x.total;a.tests++}
  const top=Object.values(agg).filter(a=>a.tests>=1).sort((a,b)=>b.score-a.score).slice(0,10);
  const n=cleanNick(nick);
  return {enabled:true,top,mine:n?rows.filter(x=>x.nick===n).slice(0,10):[]};
}
const send=(res,code,obj,type='application/json; charset=utf-8',isHead=false)=>{
  res.writeHead(code,{'Content-Type':type,'X-Content-Type-Options':'nosniff','Referrer-Policy':'strict-origin-when-cross-origin'});
  if(isHead)return res.end();
  res.end(type.startsWith('application/json')?JSON.stringify(obj):obj);
};
const body=req=>new Promise(r=>{let d='';req.on('data',c=>{d+=c;if(d.length>1e5)req.destroy()});req.on('end',()=>{try{r(JSON.parse(d||'{}'))}catch{r({})}})});
async function ai(messages){
  const r=await fetch(BASE+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+KEY},body:JSON.stringify({model:MODEL,messages,temperature:0.3})});
  if(!r.ok)throw new Error('AI '+r.status);
  return (await r.json()).choices[0].message.content;
}
// fallback: keyword search over notes of the chosen subject (Arabic-normalised)
const norm=t=>String(t).toLowerCase().replace(/[\u064B-\u0652\u0640]/g,'').replace(/[أإآ]/g,'ا').replace(/ى/g,'ي').replace(/ة/g,'ه');
const STOP=new Set(['ما','هو','هي','ماذا','كيف','لماذا','من','في','علي','على','عن','الي','الى','هل','او','the','what','is','are','a','of','and','to','in']);
function localAnswer(q,c,subject){
  const words=norm(q).split(/[\s؟?.,!،]+/).filter(w=>w.length>1&&!STOP.has(w));let best=null,score=0;
  for(const s of c.subjects){if(subject&&s.id!==subject)continue;
    for(const n of s.notes){const t=norm(n.title+' '+n.body);let sc=0;for(const w of words){if(t.includes(w))sc++;if(norm(n.title).includes(w))sc+=2}
      if(sc>score){score=sc;best={s:s.name,n}}}}
  return best&&score>0?`من درس «${best.n.title}» (${best.s}${best.n.unit?' - '+best.n.unit:''}):\n${best.n.body}`:'لم أجد إجابة في المحتوى الحالي. جرّب صياغة سؤال آخر أو اختر المادة المناسبة.';
}
const ctxOf=(s,max=60000)=>{let o=s.name+':\n';for(const n of s.notes){const l=`[${n.unit||''}] ${n.title}: ${n.body}\n`;if(o.length+l.length>max)break;o+=l}return o};
async function ask(q,subject){
  const c=load();
  if(!KEY)return {answer:localAnswer(q,c,subject),mode:'local'};
  const subs=c.subjects.filter(s=>!subject||s.id===subject);
  const ctx=subs.map(s=>ctxOf(s,subject?60000:8000)).join('\n\n');
  try{
    const a=await ai([{role:'system',content:'أنت مدرس لطلاب الصف السادس الابتدائي في مصر. أجب بالعربية ببساطة وبإيجاز (وبالإنجليزية لو السؤال عن الإنجليزي)، واعتمد على المحتوى التالي أولاً. إذا لم تكن متأكداً قل ذلك ولا تخترع معلومات.\n\n'+ctx},{role:'user',content:q}]);
    return {answer:a,mode:'ai'};
  }catch(e){
    console.error('ai ask failed, using local fallback:',e.message);
    return {answer:localAnswer(q,c,subject),mode:'local-fallback'};
  }
}
// auto-update: ask the AI for new draft questions per subject, based on one unit's notes (marked draft)
async function generate(){
  if(!KEY)return {added:0,reason:'no AI_API_KEY'};
  const c=load();let added=0;
  for(const s of c.subjects){
    try{
      const units=[...new Set(s.notes.map(n=>n.unit).filter(Boolean))];
      const unit=units.length?units[Math.floor(Math.random()*units.length)]:'';
      const ns=s.notes.filter(n=>!unit||n.unit===unit);
      let ctx='';for(const n of ns){const l=n.title+': '+n.body+'\n';if(ctx.length+l.length>12000)break;ctx+=l}
      const old=s.questions.filter(x=>!unit||x.unit===unit).slice(-25).map(x=>x.q).join(' | ');
      const t=await ai([{role:'user',content:`اعتمادًا على المحتوى التالي من مادة "${s.name}" للصف السادس الابتدائي في مصر (${unit})، اكتب 3 أسئلة اختيار من متعدد جديدة (مختلفة عن: ${old}). أعد JSON فقط: مصفوفة عناصرها {"q":"","options":["","","",""],"answer":0,"why":""}\n\n${ctx}`}]);
      const arr=JSON.parse(t.slice(t.indexOf('['),t.lastIndexOf(']')+1));
      for(const x of arr)if(x.q&&Array.isArray(x.options)&&x.options.length===4&&Number.isInteger(x.answer)&&x.answer>=0&&x.answer<4&&!s.questions.some(y=>y.q===x.q)){s.questions.push({unit,q:x.q,options:x.options,answer:x.answer,why:x.why||'',draft:true});added++}
    }catch(e){console.error('gen',s.id,e.message)}
  }
  await save(c);return {added};
}
if(KEY&&process.env.AUTO_UPDATE!=='off')setInterval(()=>generate().then(r=>console.log('auto-update',r)),24*3600e3);
const PUBLIC_DIR=path.resolve(__dirname,'public');
const NOT_FOUND_FILE=path.join(PUBLIC_DIR,'404.html');
const mime={
  '.html':'text/html; charset=utf-8',
  '.js':'text/javascript; charset=utf-8',
  '.css':'text/css; charset=utf-8',
  '.json':'application/json; charset=utf-8',
  '.svg':'image/svg+xml',
  '.ico':'image/x-icon',
  '.png':'image/png',
  '.webp':'image/webp',
  '.woff2':'font/woff2',
  '.txt':'text/plain; charset=utf-8',
  '.xml':'application/xml; charset=utf-8'
};
const send404=(res,pathname,isHead)=>{
  if(pathname.startsWith('/api/'))return send(res,404,{error:'not found'},'application/json; charset=utf-8',isHead);
  if(fs.existsSync(NOT_FOUND_FILE))return send(res,404,fs.readFileSync(NOT_FOUND_FILE),'text/html; charset=utf-8',isHead);
  return send(res,404,'<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>الصفحة غير موجودة</title></head><body><h1>404 - الصفحة غير موجودة</h1><p><a href="/">العودة إلى الرئيسية</a></p></body></html>','text/html; charset=utf-8',isHead);
};
const handler=async(req,res)=>{
  const isHead=req.method==='HEAD';
  try{
    const u=new URL(req.url,'http://x');
    if(u.pathname==='/api/content')return send(res,200,load(),'application/json; charset=utf-8',isHead);
    if(u.pathname==='/api/ask'&&req.method==='POST'){const b=await body(req),q=String(b.q||'').trim();if(!q)return send(res,400,{error:'q'});return send(res,200,await ask(q.slice(0,500),b.subject))}
    if(u.pathname==='/api/score'&&req.method==='POST')return send(res,200,await addScore(await body(req)));
    if(u.pathname==='/api/scores')return send(res,200,await getScores(u.searchParams.get('nick')),'application/json; charset=utf-8',isHead);
    if(u.pathname==='/api/admin/generate'&&req.method==='POST'){if(!ADMIN||req.headers['x-admin-token']!==ADMIN)return send(res,401,{error:'unauthorized'});return send(res,200,await generate())}
    if(u.pathname==='/api/admin/add'&&req.method==='POST'){if(!ADMIN||req.headers['x-admin-token']!==ADMIN)return send(res,401,{error:'unauthorized'});
      const b=await body(req),c=load(),s=c.subjects.find(x=>x.id===b.subject);if(!s)return send(res,400,{error:'subject'});
      if(b.note)s.notes.push(b.note);if(b.question)s.questions.push(b.question);await save(c);return send(res,200,{ok:true})}
    if(u.pathname.startsWith('/api/'))return send404(res,u.pathname,isHead);
    let rel;
    try{rel=decodeURIComponent(u.pathname==='/'?'/index.html':u.pathname)}catch{return send(res,400,'Bad Request','text/plain; charset=utf-8',isHead)}
    const f=path.resolve(PUBLIC_DIR,'.'+rel);
    if(!f.startsWith(PUBLIC_DIR+path.sep)||!fs.existsSync(f)||!fs.statSync(f).isFile())return send404(res,u.pathname,isHead);
    send(res,200,fs.readFileSync(f),mime[path.extname(f).toLowerCase()]||'application/octet-stream',isHead);
  }catch(e){console.error(e);send(res,500,{error:'server'},'application/json; charset=utf-8',isHead)}
};
sbInit().then(()=>http.createServer(handler).listen(PORT,()=>console.log('up on '+PORT)));
