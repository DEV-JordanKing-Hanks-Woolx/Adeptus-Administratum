import test from 'node:test';
import assert from 'node:assert/strict';
import scanEntrypoint from '../api/scan.js';
import discoverEntrypoint from '../api/discover.js';
import {makeEndpoint} from '../lib/endpoints.js';
import {ORIGIN,parseSource,target,readBounded,SizeLimitError} from '../lib/audit.js';

const product=String.raw`<!doctype html><html lang="en"><head>
<title>Work Belt &amp; Leather</title><meta name="description" content="A genuine product page">
<link rel="canonical" href="https://www.hanksbelts.com/products/test-belt">
<meta property="og:image" content="https://cdn.example.com/belt.jpg">
<meta name="robots" content="index,follow">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Product"},{"@type":"Organization"}]}</script>
<script type="application/ld+json">{"bad":</script>
<script src="/theme.js" defer></script><script src="https://cdn.example.com/app.js"></script>
<script>const fake = "<img src=bad.jpg><h1>fake</h1>";</script></head>
<body><main><h1>Work Belt</h1><img src="/belt.jpg" width="600" height="400" alt="Belt">
<img src="/missing.jpg" loading="lazy"><div id="duplicate"></div><div id="duplicate"></div>
<label for="size">Size</label><select id="size"><option>36</option></select>
<input name="search"><iframe src="https://cdn.example.com/frame"></iframe>
<button tabindex="1">Test</button><a href="http://hanksbelts.com/pages/contact">Contact</a>
<video preload="auto"></video>
<template><img src="/inert.jpg"><a href="/products/fake">Fake product</a></template>
<!-- <h1>fake heading</h1> -->
</main></body></html>`;
const collection=String.raw`<!doctype html><html lang=en><head><title>Belts</title>
<link rel="canonical" href="https://www.hanksbelts.com/collections/mens-belts">
<link rel="next" href="?page=2"><meta name="description" content="Belts"></head><main><h1>Belts</h1>
<a href="/products/belt-1">One</a><a href="/collections/mens-belts/products/belt-1">Duplicate route</a>
<a href="/products/belt-2?variant=40">Two</a><a href="?page=2" rel="next">Next</a>
<template><a href="/products/not-actually-listed">Inactive</a></template></main></html>`;
const htmlResponse=(text,status=200,headers={})=>new Response(text,{status,headers:{'Content-Type':'text/html; charset=utf-8',...headers}});
const xmlResponse=text=>new Response(text,{headers:{'Content-Type':'application/xml'}});
const request=(route,path)=>new Request('https://internal.example'+route+(path!==undefined?'?path='+encodeURIComponent(path):''));
const pick=(r,id)=>r.checks.find(c=>c.id===id);

test('production scan entrypoint parses HTML, measures all four areas, and uses exact page path',async t=>{
 const calls=[];
 t.mock.method(globalThis,'fetch',async (url,opts)=>{calls.push({url,opts});return htmlResponse(product)});
 const response=await scanEntrypoint.fetch(request('/api/scan','/products/test-belt'));
 assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
 const r=await response.json();
 assert.equal(calls.length,1);assert.equal(calls[0].url,ORIGIN+'/products/test-belt');
 assert.equal(calls[0].opts.method,'GET');assert.equal(calls[0].opts.redirect,'manual');assert.equal(calls[0].opts.headers.Cookie,undefined);
 assert.equal(r.status,200);assert.equal(r.type,'Product');assert.equal(r.metrics.title,'Work Belt & Leather');
 assert.deepEqual(new Set(r.checks.map(c=>c.category)),new Set(['GEO','ADA','Performance','SEO']));
 assert.equal(pick(r,'product-schema').state,'pass');
 assert.equal(pick(r,'schema-invalid').state,'warn');
 assert.equal(pick(r,'headings').state,'pass');
 assert.equal(pick(r,'alt').state,'warn');assert.match(pick(r,'alt').evidence,/1 of 2/);
 assert.equal(pick(r,'ids').state,'warn');assert.equal(pick(r,'forms').state,'review');
 assert.equal(pick(r,'iframes').state,'warn');assert.equal(pick(r,'tab-order').state,'warn');
 assert.equal(pick(r,'dimensions').state,'warn');assert.equal(pick(r,'video').state,'warn');
 assert.equal(pick(r,'https-links').state,'warn');assert.equal(pick(r,'canonical').state,'pass');
 assert.equal(pick(r,'vitals').state,'review');assert.equal(r.metrics.images,2);assert.equal(r.metrics.scripts,2);
 assert.ok(r.checks.every(c=>typeof c.evidence==='string'&&c.fix));
});
test('collection URLs, product handle deduplication and next-page links',async()=>{
 const endpoint=makeEndpoint('scan',{fetchImpl:async()=>htmlResponse(collection)});
 const r=await (await endpoint(request('/api/scan','/collections/mens-belts'))).json();
 assert.equal(r.type,'Collection');assert.equal(r.metrics.productLinks,2);
 assert.equal(pick(r,'product-links').state,'pass');assert.equal(pick(r,'pagination').state,'pass');
 assert.ok(r.links.includes('/collections/mens-belts?page=2'));
 assert.ok(!r.links.includes('/products/not-actually-listed'));
});
test('collection-scoped product and query variant remain product assets',async()=>{
 const endpoint=makeEndpoint('scan',{fetchImpl:async()=>htmlResponse(product)});
 const r=await (await endpoint(request('/api/scan','/collections/mens-belts/products/test-belt?variant=36'))).json();
 assert.equal(r.type,'Product');assert.equal(pick(r,'product-schema').state,'pass');
 assert.equal(r.requested,ORIGIN+'/collections/mens-belts/products/test-belt?variant=36');
});
test('input validation rejects unrelated hosts, credentials, insecure and private or mutating routes without fetching',async()=>{
 let count=0;const endpoint=makeEndpoint('scan',{fetchImpl:async()=>{count++;throw Error('Must not fetch')}});
 for(const path of ['http://hanksbelts.com/','https://evil.example/','https://hanksbelts.com.evil.example/','https://secret@hanksbelts.com/','https://hanksbelts.com:8080/','//169.254.169.254/latest','/admin','/en-us/account/login','/cart/add.js','/cart/12345:1','/cart/update.json','/%61ccount','/%2561ccount','/x%2Fadmin','/checkout','/apps/private']){
  const res=await endpoint(request('/api/scan',path));assert.equal(res.status,400,path);
 }
 assert.equal(count,0);
 assert.equal(target('/products/test?variant=42').href,ORIGIN+'/products/test?variant=42');
});
test('safe redirects are followed and cross-domain/private redirects are blocked',async()=>{
 const seen=[];const endpoint=makeEndpoint('scan',{fetchImpl:async url=>{seen.push(url);return seen.length===1?new Response(null,{status:301,headers:{Location:'/products/test-belt'}}):htmlResponse(product)}});
 const r=await (await endpoint(request('/api/scan','/products/old'))).json();
 assert.deepEqual(seen,[ORIGIN+'/products/old',ORIGIN+'/products/test-belt']);assert.equal(r.final,ORIGIN+'/products/test-belt');
 for(const location of ['https://evil.example/','/cart/add.js']){
  let requests=0;const reject=makeEndpoint('scan',{fetchImpl:async()=>{requests++;return new Response(null,{status:302,headers:{Location:location}})}});
  const res=await reject(request('/api/scan','/products/test'));assert.equal(res.status,502);assert.equal(requests,1);
 }
});
test('blocked, non-HTML and broken storefront responses are not presented as successful audits',async()=>{
 for(const response of [htmlResponse('<html><title>Just a moment</title></html>'),htmlResponse('<html>Not found</html>',404),new Response('{"id":42}',{headers:{'Content-Type':'application/json'}}),htmlResponse('Busy',429)]){
  const endpoint=makeEndpoint('scan',{fetchImpl:async()=>response});
  const r=await(await endpoint(request('/api/scan','/products/test'))).json();assert.ok(r.error);
  assert.equal(r.checks.filter(c=>c.id!=='http').length,0);
 }
});
test('response caps are enforced on declared and streaming bytes',async()=>{
 const tooLarge=new Response('small',{headers:{'Content-Type':'text/html','Content-Length':'7000001'}});
 const ep=makeEndpoint('scan',{fetchImpl:async()=>tooLarge});
 assert.match((await(await ep(request('/api/scan','/'))).json()).error,/size limit/);
 const stream=new ReadableStream({start(c){c.enqueue(new Uint8Array(3));c.enqueue(new Uint8Array(4));c.close()}});
 await assert.rejects(()=>readBounded(new Response(stream),5),SizeLimitError);
});
test('production sitemap entrypoint gathers bounded child results and excludes external, private and XML URLs',async t=>{
 const calls=[];t.mock.method(globalThis,'fetch',async url=>{
  calls.push(url);
  if(url===ORIGIN+'/sitemap.xml')return xmlResponse(`<sitemapindex><sitemap><loc>${ORIGIN}/sitemap_products_1.xml?a=1&amp;b=2</loc></sitemap><sitemap><loc>${ORIGIN}/sitemap_collections_1.xml</loc></sitemap><sitemap><loc>https://other.example/sitemap.xml</loc></sitemap></sitemapindex>`);
  if(url.includes('sitemap_products_1'))return xmlResponse(`<urlset><url><loc>${ORIGIN}/products/test-belt</loc></url><url><loc>${ORIGIN}/products/second</loc></url><url><loc>${ORIGIN}/account</loc></url><url><loc>https://evil.example/</loc></url></urlset>`);
  return new Response('error',{status:503});
 });
 const res=await discoverEntrypoint.fetch(request('/api/discover'));assert.equal(res.status,200);
 const r=await res.json();assert.deepEqual(r.paths,['/products/test-belt','/products/second']);
 assert.equal(r.children,2);assert.equal(r.failed,1);assert.equal(calls.length,3);
 assert.ok(calls[1].includes('a=1&b=2'));assert.ok(calls.every(x=>x.startsWith(ORIGIN)));
});
test('methods other than GET are rejected without executing scan or discovery',async()=>{
 for(const endpoint of [scanEntrypoint,discoverEntrypoint]){
  const res=await endpoint.fetch(new Request('https://internal.example/api/scan',{method:'POST'}));
  assert.equal(res.status,405);assert.equal(res.headers.get('allow'),'GET');
 }
});
test('timeout is reported clearly',async()=>{
 const controller=new AbortController();controller.abort(new DOMException('Timed out','TimeoutError'));
 const endpoint=makeEndpoint('scan',{signal:controller.signal,fetchImpl:async()=>assert.fail('Do not fetch')});
 assert.equal((await endpoint(request('/api/scan','/'))).status,504);
});
test('source parser ignores script text and inert templates; handles entities and quoted > characters',()=>{
 const x=parseSource('<html lang="en"><title>A &amp; B</title><main role="main"><img src="x>y" alt=""><script>const x="<img>";</script><template><h1>Ignore</h1></template><h1>Real</h1></main></html>',ORIGIN+'/');
 assert.equal(x.title,'A & B');assert.equal(x.main,1);assert.equal(x.imgs,1);assert.equal(x.h1,1);assert.equal(x.alt.length,0);
});
