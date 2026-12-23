import { parse } from 'parse5';

export const ORIGIN = 'https://www.hanksbelts.com';
export const MAX_HTML_BYTES = 7_000_000;
export const MAX_XML_BYTES = 5_000_000;
export class AuditInputError extends Error {}
export class SizeLimitError extends Error {}
const STOREFRONTS=Object.freeze({
  hanks:Object.freeze({id:'hanks',name:'Hanks Belts',origin:ORIGIN,hosts:Object.freeze(['www.hanksbelts.com','hanksbelts.com'])}),
  woolx:Object.freeze({id:'woolx',name:'Woolx',origin:'https://www.woolx.com',hosts:Object.freeze(['www.woolx.com','woolx.com'])})
});
export function storefront(site='hanks'){
  if(typeof site!=='string'||!Object.hasOwn(STOREFRONTS,site))throw new AuditInputError('Select Hanks Belts or Woolx.');
  return STOREFRONTS[site];
}
const allowed = (u,site) => u.protocol === 'https:' && storefront(site).hosts.includes(u.hostname) && !u.username && !u.password && !u.port;

// Protect the server-side fetch from arbitrary targets, redirects, and state-changing
// storefront routes. Never attach user cookies, Shopify credentials, or auth headers.
export function target(input='/',site='hanks') {
  const store=storefront(site);
  if(typeof input!=='string'||input.length>4096)throw new AuditInputError(`Enter a public ${store.name} storefront URL (maximum 4096 characters).`);
  let u;try{u=new URL(input,store.origin)}catch{throw new AuditInputError(`Enter a valid public ${store.name} storefront URL.`)}
  if(!allowed(u,site))throw new AuditInputError(`Only HTTPS ${store.name} storefront URLs are allowed.`);
  let decoded;try{decoded=decodeURIComponent(u.pathname)}catch{throw new AuditInputError('Invalid URL encoding.')}
  // Ambiguous encodings and encoded separators could be interpreted differently upstream.
  if(/%[0-9a-f]{2}|[\\\u0000-\u001f\u007f]/i.test(decoded)||/%2f|%5c/i.test(u.pathname))throw new AuditInputError('Ambiguous URL encoding is not allowed.');
  const normalized=decoded.toLowerCase().replace(/\/+/g,'/');
  const route=normalized.replace(/^\/[a-z]{2}(?:-[a-z]{2})?(?=\/)/i,'');
  if(/^\/(?:admin|account|checkouts?|orders|login|logout|password|customer_authentication|apps)(?:[\/.]|$)/i.test(route)||(/^\/cart(?:[\/.]|$)/i.test(route)&&!/^\/cart\/?$/i.test(route)))throw new AuditInputError('Only public, read-only storefront pages are allowed.');
  u.hash='';return u;
}
export async function getPage(input, opts={}) {
  const site=storefront(opts.site).id;
  let u=target(input,site); const original=u.href; const start=Date.now();
  const fetchImpl=opts.fetchImpl??globalThis.fetch;
  const requestTimeout=AbortSignal.timeout(opts.timeoutMs??18_000);
  const signal=opts.signal?AbortSignal.any([opts.signal,requestTimeout]):requestTimeout;
  const headers={'User-Agent':'AdeptusAdministratum/1.0 (read-only storefront audit)','Accept':opts.accept||'text/html,application/xhtml+xml'};
  for(let i=0;i<5;i++){
    signal.throwIfAborted();
    const r=await fetchImpl(u.href,{method:'GET',headers,redirect:'manual',signal,cache:'no-store'});
    if(r.status>=300&&r.status<400&&r.headers.get('location')){
      const next=new URL(r.headers.get('location'),u);
      await r.body?.cancel();
      try{u=target(next.href,site)}catch{throw new Error('The storefront redirected to a URL outside the permitted public scope.')}
      continue;
    }
    return {r,requested:original,final:u.href,elapsed:Date.now()-start};
  }
  throw new Error('Too many redirects.');
}

// Count actual decoded response bytes while reading. Avoid unbounded .text() on
// remotely supplied bodies and cancel the stream immediately when the cap is crossed.
export async function readBounded(r,maxBytes){
  const declared=Number(r.headers.get('content-length'));
  if(Number.isFinite(declared)&&declared>maxBytes){await r.body?.cancel();throw new SizeLimitError('Response exceeds the audit size limit.')}
  if(!r.body)return '';
  const reader=r.body.getReader(),decoder=new TextDecoder();
  const parts=[];let size=0;
  try{
    while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maxBytes){await reader.cancel();throw new SizeLimitError('Response exceeds the audit size limit.')}parts.push(decoder.decode(value,{stream:true}));}
    parts.push(decoder.decode());return parts.join('');
  }finally{reader.releaseLock()}
}
const clip=(s,n=180)=>String(s||'').trim().replace(/\s+/g,' ').slice(0,n);
const blank=s=>!String(s||'').trim();
const bytes=s=>new TextEncoder().encode(s).length;
const kind=p=>{p=p.replace(/\/+$/,'')||'/';return p==='/'?'Home':/^\/products(?:\/|$)/.test(p)||/^\/collections\/[^/]+\/products(?:\/|$)/.test(p)?'Product':/^\/collections(?:\/|$)/.test(p)?'Collection':/^\/blogs(?:\/|$)/.test(p)?'Journal':/^\/pages(?:\/|$)/.test(p)?'Page':'Other'};
function localUrl(value,base,site='hanks') {if(!value)return null;try{const u=new URL(value,base);return allowed(u,site)?u:null}catch{return null}}
// parse5 is an HTML5 parser for Node.js. Inspect actual source-backed elements,
// not implicit html/head/body nodes inserted by the parser. Inert template content
// and markup inside scripts or comments do not count as rendered source elements.
export function parseSource(html,final,site='hanks'){
  const store=storefront(site);
  const info={title:'',description:'',canonical:[],og:'',ogTitle:'',robots:'',lang:'',h1:0,main:0,imgs:0,alt:[],dims:[],lazy:0,firstImage:null,firstImageLazy:false,scripts:0,syncScripts:0,external:0,iframes:[],frameCount:0,inputs:[],labels:new Set(),ids:new Map(),positive:0,links:new Set(),productLinks:new Set(),mixed:[],next:false,ld:[],videos:0,autoVideo:0,preload:0};
  const tree=parse(html,{sourceCodeLocationInfo:true,scriptingEnabled:true});
  const nodes=[],stack=[tree];
  while(stack.length){const n=stack.pop();if(n.tagName&&n.sourceCodeLocation)nodes.push(n);if(n.childNodes)for(let i=n.childNodes.length-1;i>=0;i--)stack.push(n.childNodes[i]);}
  nodes.sort((a,b)=>a.sourceCodeLocation.startOffset-b.sourceCodeLocation.startOffset);
  const documentHost=new URL(final).hostname;
  const textContent=node=>{const chunks=[],todo=[node];while(todo.length){const n=todo.pop();if(n.nodeName==='#text')chunks.push(n.value||'');if(n.childNodes)for(let i=n.childNodes.length-1;i>=0;i--)todo.push(n.childNodes[i])}return chunks.join('')};
  for(const e of nodes){
    const attrs=new Map((e.attrs??[]).map(a=>[a.name,a.value]));
    const attr=n=>attrs.has(n)?attrs.get(n):null,has=n=>attrs.has(n);
    const firstAttr=(...names)=>names.map(attr).find(Boolean)||'';
    const tag=e.tagName;
    if(tag==='html')info.lang=attr('lang');
    if(tag==='title')info.title+=textContent(e);
    if(tag==='meta'){
      const n=(attr('name')||attr('property')||'').toLowerCase(),c=attr('content')||'';
      if(n==='description')info.description=c;if(n==='og:image')info.og=c;if(n==='og:title')info.ogTitle=c;if(n==='robots'||n==='googlebot')info.robots+=' '+c;
    }
    if(tag==='link'){
      const rel=(attr('rel')||'').toLowerCase().split(/\s+/);
      if(rel.includes('canonical'))info.canonical.push(attr('href'));if(rel.includes('next')&&attr('href'))info.next=true;if(rel.includes('preload')&&(attr('as')||'').toLowerCase()==='image')info.preload++;
    }
    if(tag==='h1')info.h1++;
    if(tag==='main'||(attr('role')||'').toLowerCase()==='main')info.main++;
    if(tag==='img'){
      info.imgs++;const src=firstAttr('src','data-src','srcset');
      if(info.imgs===1){info.firstImage=src;info.firstImageLazy=(attr('loading')||'').toLowerCase()==='lazy'}
      if(!has('alt'))info.alt.push(clip(src));if(!has('width')||!has('height'))info.dims.push(clip(src));if((attr('loading')||'').toLowerCase()==='lazy')info.lazy++;
    }
    if(tag==='script'){
      const src=attr('src'),scriptType=(attr('type')||'').trim().toLowerCase();
      if(src){info.scripts++;if(!has('async')&&!has('defer')&&scriptType!=='module')info.syncScripts++;try{if(new URL(src,final).hostname!==documentHost)info.external++}catch{}}
      if(scriptType==='application/ld+json'){try{info.ld.push(JSON.parse(textContent(e)))}catch{info.ld.push(null)}}
    }
    if(tag==='iframe'){info.frameCount++;if(blank(firstAttr('title','aria-label','aria-labelledby')))info.iframes.push(clip(attr('src')||'iframe'))}
    if(has('id')&&attr('id'))info.ids.set(attr('id'),(info.ids.get(attr('id'))||0)+1);
    if(tag==='label'&&has('for'))info.labels.add(attr('for'));
    if(['input','select','textarea'].includes(tag)){
      const ty=(attr('type')||'').toLowerCase();
      if(!['hidden','submit','reset','button','image'].includes(ty)&&blank(firstAttr('aria-label','aria-labelledby','title')))info.inputs.push({id:attr('id'),name:firstAttr('name','id')||tag});
    }
    if(has('tabindex')&&Number(attr('tabindex'))>0)info.positive++;
    if(tag==='a'&&has('href')){
      const href=attr('href').trim(),u=localUrl(href,final,site);
      if(u){
        u.hash='';
        if(u.pathname.length<=2048&&!/^\/(cart|account|admin|checkout)/i.test(u.pathname)){
          info.links.add(u.pathname+(u.searchParams.has('page')?'?page='+u.searchParams.get('page').slice(0,20):''));
          if(u.pathname.includes('/products/'))info.productLinks.add(u.pathname.split('/products/')[1].replace(/\/$/,''));
        }
      }
      try{const link=new URL(href,final);if(link.protocol==='http:'&&store.hosts.includes(link.hostname))info.mixed.push(clip(href))}catch{}
      if((attr('rel')||'').toLowerCase().split(/\s+/).includes('next'))info.next=true;
    }
    if(tag==='video'){info.videos++;if(has('autoplay')||(attr('preload')||'').toLowerCase()==='auto')info.autoVideo++}
  }
  return info;
}

export async function audit(path,opts={}){
  const store=storefront(opts.site),site=store.id;
  const {r,requested,final,elapsed}=await getPage(path,opts);
  const out={site,requested,final,checkedAt:new Date().toISOString(),status:r.status,responseMs:elapsed,type:kind(new URL(final).pathname),checks:[],links:[],metrics:{}};
  const add=(category,id,title,state,evidence,fix)=>out.checks.push({category,id,title,state,evidence:clip(evidence,1500),fix:clip(fix,800)});
  const check=(c,id,t,pass,ev,fix)=>add(c,id,t,pass?'pass':'warn',ev,fix);
  add('SEO','http','HTTP response',r.ok?'pass':(r.status>=400&&r.status<500&&r.status!==429&&r.status!==403?'fail':'unknown'),'HTTP '+r.status+(requested!==final?' • redirected to '+final:''),'Inspect the response and redirect target. Resolve genuine 4xx errors or update affected internal links.');
  if(!r.ok || !/html/i.test(r.headers.get('content-type')||'')){await r.body?.cancel();out.error='The storefront did not return a successful HTML response. Other checks were not evaluated.';return out}
  let html;try{html=await readBounded(r,MAX_HTML_BYTES)}catch(e){if(e instanceof SizeLimitError){out.error='HTML exceeds the audit size limit (7 MB).';return out}throw e}
  if(/<title[^>]*>\s*(Just a moment|Access denied|Attention required|Verify you are human)/i.test(html)||/\bchallenge-form\b/.test(html)){out.checks=[];out.error='The storefront returned a verification page; no checks were scored.';return out}
  const info=parseSource(html,final,site);
  const p=new URL(final);
  const title=clip(info.title,300), description=clip(info.description,500);
  check('SEO','title','Page title',!!title,title||'No title found.','Add a unique, descriptive title in the Shopify SEO settings.');
  check('SEO','description','Meta description',!!description,description||'No meta description found.','Set a concise, unique meta description.');
  const canon=info.canonical[0], canonURL=localUrl(canon,final,site);
  check('SEO','canonical','Canonical URL',info.canonical.length===1&&!!canonURL&&canon?.startsWith('https://'),info.canonical.length?info.canonical.join(' • '):'No canonical tag found.','Use one absolute HTTPS canonical tag pointing to the preferred URL.');
  if(canonURL&&canonURL.pathname!==p.pathname)add('SEO','canonical-target','Canonical target','review','Canonical path differs from requested path: '+canonURL.pathname,'Confirm this is intentional (e.g. a collection-scoped product URL).');
  check('SEO','indexability','Indexability signal',!/\bnoindex\b/i.test(info.robots+' '+(r.headers.get('x-robots-tag')||'')),clip(info.robots+' '+(r.headers.get('x-robots-tag')||''))||'No noindex directive detected.','Check whether the page is deliberately hidden. Confirm indexing in Search Console.');
  check('SEO','headings','Primary heading',info.h1===1,info.h1+' H1 elements in source.','Verify one clear primary heading for the page.');
  check('SEO','open-graph','Social sharing image',!!info.og&&!/no[-_]?image|placeholder/i.test(info.og),info.og||'No og:image found.','Assign an approved preview image and test a fresh social share.');
  check('SEO','https-links','HTTPS internal links',!info.mixed.length,info.mixed.length?info.mixed.length+' HTTP links, e.g. '+clip(info.mixed[0]):`No HTTP ${store.name} links detected in source.`,'Update hard-coded links to HTTPS or relative URLs.');
  const types=new Set(),pending=[...info.ld];while(pending.length){const x=pending.pop();if(!x||typeof x!=='object')continue;if(Array.isArray(x)){for(const item of x)pending.push(item);continue}if(x['@type'])for(const t of [x['@type']].flat())if(typeof t==='string'&&types.size<200)types.add(clip(t,120));if(x['@graph'])pending.push(x['@graph'])}
  check('GEO','schema','Structured data',types.size>0,types.size?[...types].join(', '):'No parseable typed JSON-LD found.','Add or validate relevant JSON-LD and verify it reflects visible content.');
  if(info.ld.some(x=>!x))add('GEO','schema-invalid','JSON-LD parsing','warn','One or more JSON-LD scripts could not be parsed.','Validate JSON-LD syntax and inspect theme/app-generated scripts.');
  if(out.type==='Product')check('GEO','product-schema','Product entity',types.has('Product')||types.has('ProductGroup'),[...types].join(', ')||'No Product schema detected.','Include product facts, offers, availability and valid identifiers in structured data.');
  if(out.type==='Collection'){
    check('GEO','product-links','Crawlable product links',info.productLinks.size>0,info.productLinks.size+' distinct product handles linked in initial HTML.','Ensure products exist as real anchor links in server-rendered HTML.');
    add('GEO','pagination','Pagination discovery',info.next?'pass':'review',info.next?'A rel=next link was detected in HTML.':'No rel=next link detected; collection may fit on one page.','If more products exist, expose subsequent pages as real links and verify full product coverage.');
  }
  if(site==='hanks')check('GEO','brand','Brand naming signals',!/Hanks Leather Goods|Hanks Premium Velvet/i.test(title+' '+description+' '+html),/Hanks Leather Goods|Hanks Premium Velvet/i.test(title+' '+description+' '+html)?'Legacy brand phrase detected in HTML source.':'No watched legacy brand phrases detected.','Inspect the occurrence for visible copy, metadata, or asset names and correct when appropriate.');
  else add('GEO','brand','Brand naming signals','review','No Woolx legacy naming phrases have been configured for automated checks.','Verify brand naming in visible copy, metadata, schema and asset names against the approved Woolx naming convention.');
  add('GEO','ai-visibility','AI answer visibility','review','Source checks do not measure citations or visibility in AI answers.','Test representative shopping prompts across target AI engines and record actual citations.');
  check('ADA','lang','Document language',!blank(info.lang),info.lang||'No lang attribute on html.','Set lang on the HTML element.');
  check('ADA','alt','Image alt attributes',!info.alt.length,info.alt.length?info.alt.length+' of '+info.imgs+' image tags lack alt. Example: '+info.alt[0]:info.imgs+' image tags; all include alt attributes.','Give informative images meaningful alt text; decorative images may use alt="".');
  check('ADA','landmark','Main landmark',info.main===1,info.main+' main landmarks detected.','Provide a clear main landmark; review duplicated landmarks.');
  const dup=[...info.ids].filter(([,n])=>n>1);
  check('ADA','ids','Duplicate IDs',!dup.length,dup.length?dup.length+' repeated ID values; e.g. '+dup.slice(0,4).map(([id,n])=>id+' ('+n+')').join(', '):'No duplicate IDs detected.','Ensure each ID is unique, particularly labels and ARIA targets.');
  const unlabeled=info.inputs.filter(i=>!info.labels.has(i.id));
  add('ADA','forms','Form labels',unlabeled.length?'review':'pass',unlabeled.length?unlabeled.length+' controls lack an explicit for/ARIA/title association; nested labels may be valid. Example: '+unlabeled[0].name:'No missing explicit label associations in sampled source.','Inspect each control in the accessibility tree; use a real label or appropriate accessible name.');
  check('ADA','iframes','Iframe names',!info.iframes.length,info.iframes.length?info.iframes.length+' of '+info.frameCount+' frames have no title or ARIA naming attribute.':'No unnamed iframe candidates detected.','Add a meaningful title to embedded frames.');
  check('ADA','tab-order','Positive tabindex',!info.positive,info.positive+' elements with positive tabindex.','Keep logical DOM order and use tabindex="0" or "-1" where appropriate.');
  add('ADA','interaction','Keyboard, contrast & screen reader','review','Rendered interactions and visual contrast were not measured.','Run axe/Lighthouse and manually test search, menu, swatches, upsells, cart and modals.');
  const size=bytes(html);
  add('Performance','html-size','HTML source weight',size>800000?'warn':'pass',Math.round(size/1024)+' KiB uncompressed HTML. Threshold: 800 KiB.','Reduce oversized markup, duplicated elements and embedded data.');
  add('Performance','response','Server response timing',elapsed>1500?'warn':'pass',elapsed+' ms from audit server to response headers; threshold 1,500 ms.','Investigate repeated slow responses. This is not browser TTFB or field data.');
  add('Performance','scripts','Script loading',info.syncScripts>10?'warn':'pass',info.scripts+' external script tags; '+info.syncScripts+' without async/defer/module; '+info.external+' off-origin.','Review potentially blocking scripts, tracking and unused app integrations.');
  add('Performance','lazy','Image lazy loading',info.imgs>8&&info.lazy===0?'warn':'pass',info.lazy+' / '+info.imgs+' source images marked loading="lazy".','Lazy-load below-the-fold images; keep the LCP image eager.');
  check('Performance','dimensions','Image dimensions',info.dims.length===0,info.dims.length+' / '+info.imgs+' img tags omit width or height attributes; CSS may reserve space.','Reserve aspect ratio with dimensions or CSS to limit layout shifts.');
  add('Performance','first-image','First source image loading','review',info.firstImageLazy?'First image in HTML is lazy-loaded; not necessarily the LCP image.':'First source image is not lazy-loaded; verify actual LCP.','Inspect the LCP element in Lighthouse and avoid lazy-loading it.');
  add('Performance','video','Eager video hints',info.autoVideo?'warn':'pass',info.autoVideo+' of '+info.videos+' videos use autoplay or preload="auto".','Defer noncritical video loading until visible or requested.');
  add('Performance','vitals','Core Web Vitals','review','No browser or real-user data collected by HTTP scan.','Import a Lighthouse JSON report or use PageSpeed Insights; check field LCP, INP, CLS.');
  out.metrics={title,description,htmlKB:Math.round(size/1024),responseMs:elapsed,images:info.imgs,lazyImages:info.lazy,scripts:info.scripts,structuredData:[...types],productLinks:info.productLinks.size};
  out.links=[...info.links].filter(x=>/^\/(products|collections|pages|blogs)\//.test(x)).slice(0,200);
  return out;
}

function sitemapLocs(xml){
  return [...xml.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)].map(m=>m[1].trim().replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&apos;/g,"'"));
}
function publicSitemapUrl(value,site){try{return target(value,site)}catch{return null}}
export async function discover(opts={}){
  const site=storefront(opts.site).id;
  const deadline=opts.signal??AbortSignal.timeout(47_000);
  const options={...opts,signal:deadline,timeoutMs:10_000,accept:'application/xml,text/xml'};
  const {r}=await getPage('/sitemap.xml',options);
  if(!r.ok){await r.body?.cancel();throw Error('Sitemap returned HTTP '+r.status)}
  const root=sitemapLocs(await readBounded(r,MAX_XML_BYTES)).filter(x=>publicSitemapUrl(x,site));
  const children=[...new Set(root.filter(x=>/\.xml(?:\?|$)/i.test(x)))].slice(0,5);
  const pages=root.filter(x=>!/^.*\.xml(?:\?|$)/i.test(x));let failed=0;
  for(const child of children){
    try{deadline.throwIfAborted();const {r}=await getPage(child,options);if(!r.ok){await r.body?.cancel();failed++;continue}pages.push(...sitemapLocs(await readBounded(r,MAX_XML_BYTES)).filter(x=>publicSitemapUrl(x,site)))}catch{failed++}
  }
  return {site,paths:[...new Set(pages.map(x=>publicSitemapUrl(x,site)?.pathname).filter(Boolean))].filter(x=>!x.endsWith('.xml')).slice(0,500),children:children.length,failed};
}
