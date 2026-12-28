/* 网页只缓存持仓管家自己的静态文件，原站、子目录各自隔离。安卓由原热更新器管理。 */
const ROOT = new URL(self.registration.scope);
const PREFIX = "holdings-ui:" + ROOT.pathname + ":";
const CORE = ["app.js", "app.css", "cloud.js", "config.js", "vendor/workbuddy-cloud-sdk.js"];
const OPTIONAL = ["assets/icon-192.png", "assets/icon-512.png", "assets/apple-touch-icon.png",
  "data/market-history.json", "data/politicians.json"];
const href = file => new URL(file, ROOT).href;
const ENTRY = href("index.html");
const release = v => PREFIX + v;
const builds = async () => (await caches.keys()).filter(k => k.startsWith(PREFIX) && /^\d+\.\d+\.\d+$/.test(k.slice(PREFIX.length))).reverse();
const urlFor = (file,v) => href(file + "?v=" + v);
const preparing = new Map();
const storageIssue=e=>["QuotaExceededError","SecurityError","InvalidStateError","UnknownError"].includes(e?.name);
const unavailable = () => new Response("暂时无法加载该版本，请联网后重新打开。", {
  status:503, headers:{"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"}
});

async function timed(req, options={}) {
  const ctrl = new AbortController(), timer = setTimeout(()=>ctrl.abort(), 10000);
  try {return await fetch(req,{...options,signal:ctrl.signal});}
  finally {clearTimeout(timer);}
}

async function digest(response) {
  const data = await response.clone().arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256",data);
  return Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,"0")).join("");
}

// 正式候选的首页带各文件的内容摘要，校验内容而不只看 URL。未压缩的开发正本核对脚本构建号。
function identify(html) {
  const v=html.match(/src="app\.js\?v=(\d+\.\d+\.\d+)"/)?.[1];
  if (!v || !html.includes('id="loginView"') || CORE.some(file=>!html.includes('"'+file+"?v="+v+'"'))) return null;
  const marker=html.match(/<!-- hb-core ([0-9a-f ]+) -->/);
  const hashes=marker?.[1].split(" ");
  if (html.includes("<!-- hb-core") && (!hashes || hashes.length!==CORE.length || hashes.some(h=>h.length!==64))) return null;
  return {v,hashes};
}
async function valid(response,file,info) {
  if (response.status!==200 || response.redirected || /text\/html/i.test(response.headers.get("Content-Type")||"")) return false;
  if (info.hashes && await digest(response)!==info.hashes[CORE.indexOf(file)]) return false;
  if (file==="app.js") return (await response.clone().text()).match(/^\s*const\s+APP_BUILD\s*=\s*"([^"]+)"\s*;/m)?.[1]===info.v;
  if (!info.hashes) return !/^\s*(?:<|$)/.test(await response.clone().text());
  return true;
}

// 首页最后写入，表示五个文件全部到齐。缺文件、未完成或被系统回收的缓存不可回退。
async function complete(key) {
  const c=await caches.open(key), page=await c.match(ENTRY);
  if (!page) return null;
  const v=key.slice(PREFIX.length), keys=new Set((await c.keys()).map(r=>r.url));
  return CORE.every(file=>keys.has(urlFor(file,v))) ? page : null;
}
async function lastComplete() {
  for (const key of await builds()) {
    const page=await complete(key);
    if (page) return page;
  }
  return null;
}
async function prune(active) {
  let kept=false;
  for (const key of await builds()) {
    if (key===active || preparing.has(key)) continue;
    if (!kept && await complete(key)) {kept=true;continue;}
    await caches.delete(key);
  }
  if (ROOT.pathname==="/") await caches.delete("holdings-v6");
}

async function stage(info,html,response) {
  const key=release(info.v);
  if (preparing.has(key)) return preparing.get(key);
  const task=(async()=>{
    const old=await complete(key);
    if (old) {
      const prior=await old.text();
      // 部署平台可能每次都给 HTML 注入动态标记。文件摘要没变就不用重新下载核心资源。
      if(prior===html || (info.hashes && identify(prior)?.hashes?.join(" ")===info.hashes.join(" ")))return;
    }
    // 只在版本变化时并行预取。失败保留前一整版，不混用其他版本的脚本和样式。
    const files=await Promise.all(CORE.map(async file=>{
      const url=urlFor(file,info.v);
      const res=await timed(url,{cache:old?"reload":"default",credentials:"same-origin"});
      if(!await valid(res,file,info))throw Error("版本文件不完整");
      return [url,res];
    }));
    const cache=await caches.open(key);
    if(old)await cache.delete(ENTRY);
    await Promise.all(files.map(([url,res])=>cache.put(url,res)));
    // 只保留规范入口，避免把访问参数写入缓存键或响应 URL。
    const headers=new Headers(response.headers);
    for(const name of ["content-length","content-encoding","content-location","location","link"])headers.delete(name);
    await cache.put(ENTRY,new Response(html,{headers}));
    await prune(key).catch(()=>{});
  })();
  preparing.set(key,task);
  try {return await task;}
  finally {
    preparing.delete(key);
    // 失败的候选不留空桶，不删除已有完整版本。
    try {if(!await caches.match(ENTRY,{cacheName:key}))await caches.delete(key);}catch(e){}
  }
}

async function pageFor(req) {
  let res;
  try {
    res=await timed(req,{cache:"no-cache"});
    if (res.status>=500) throw Error("首页暂不可用");
    if (res.status!==200 || res.redirected) return res;
    const html=await res.clone().text(),info=identify(html);
    if(!info){
      if (html.includes('id="loginView"') && (html.includes("<!-- hb-core") || html.includes("vendor/workbuddy-cloud-sdk.js?v=")))throw Error("首页版本不一致");
      return res;
    }
    try {await stage(info,html,res);}
    catch(e){
      // 存储不可用时仍允许在线打开。文件缺失则优先显示已验证完整的一版。
      if(storageIssue(e))return res;
      throw e;
    }
    return res;
  } catch(e) {
    return await lastComplete().catch(()=>null) || unavailable();
  }
}

async function fileFor(req,file,v) {
  const key=release(v);
  try {
    const hit=await caches.match(req.url,{cacheName:key});
    if (hit && (CORE.includes(file) || req.cache!=="no-store")) return hit;
    const res=await fetch(req);
    if(CORE.includes(file)){
      const index=await caches.match(ENTRY,{cacheName:key});
      const info=index && identify(await index.text());
      if(!await valid(res,file,info || {v}))return unavailable();
    }
    if (res.status===200 && !res.redirected && !/text\/html/i.test(res.headers.get("Content-Type")||"") &&
        await caches.match(ENTRY,{cacheName:key})) {
      await caches.open(key).then(c=>c.put(req.url,res.clone())).catch(()=>{});
    }
    return res.ok ? res : hit || res;
  } catch(e){
    if(storageIssue(e))return fetch(req);
    return await caches.match(req.url,{cacheName:key}).catch(()=>null) || unavailable();
  }
}

// 图表库独立按内容版本缓存。浏览持仓或登录页不预取图表库。
async function chartFor(req,rev) {
  const key=PREFIX+"chart";
  try{
    const hit=await caches.match(req.url,{cacheName:key});
    if(hit)return hit;
    const res=await fetch(req);
    if(!res.ok || !(await digest(res)).startsWith(rev))return unavailable();
    const c=await caches.open(key);
    await c.put(req.url,res.clone()).catch(()=>{});
    return res;
  }catch(e){return storageIssue(e)?fetch(req):unavailable();}
}

self.addEventListener("install",e=>e.waitUntil(self.skipWaiting()));
self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));
self.addEventListener("fetch",e=>{
  const req=e.request;
  if(req.method!=="GET")return;
  const url=new URL(req.url);
  if(url.origin!==ROOT.origin || !url.pathname.startsWith(ROOT.pathname))return;
  const file=url.pathname.slice(ROOT.pathname.length);
  if(req.mode==="navigate" && (file==="" || file==="index.html")){
    e.respondWith(pageFor(req));return;
  }
  const rev=url.search.match(/^\?rev=([0-9a-f]{16})$/)?.[1];
  if(file==="vendor/echarts.min.js" && rev){e.respondWith(chartFor(req,rev));return;}
  const v=url.search.match(/^\?v=(\d+\.\d+\.\d+)$/)?.[1];
  if(v && (CORE.includes(file) || OPTIONAL.includes(file)))e.respondWith(fileFor(req,file,v));
});
