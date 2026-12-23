import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { makeEndpoint } from '../lib/endpoints.js';
import { makeScheduleEndpoint, dispatch } from '../lib/scheduling.js';
import { buildSlackMessage } from '../lib/slack.js';

const request=(type,site,path='/')=>new Request('https://dashboard.test/api/'+type+'?site='+encodeURIComponent(site)+'&path='+encodeURIComponent(path));
test('Woolx manual scans use their own host, links, canonical and brand checks',async()=>{
 const calls=[];
 const scan=makeEndpoint('scan',{fetchImpl:async url=>{
  calls.push(url);return new Response('<html lang="en"><head><title>Woolx</title><link rel="canonical" href="https://www.woolx.com/collections/test"></head><body><main><h1>Merino</h1><a href="/products/wool">Wool</a><a href="https://www.hanksbelts.com/products/belt">Belt</a></main></body></html>',{headers:{'Content-Type':'text/html'}});
 }});
 const response=await scan(request('scan','woolx','/collections/test'));assert.equal(response.status,200);
 const r=await response.json();assert.equal(r.site,'woolx');assert.deepEqual(calls,['https://www.woolx.com/collections/test']);
 assert.equal(r.checks.find(x=>x.id==='canonical').state,'pass');
 assert.equal(r.checks.find(x=>x.id==='brand').state,'review');
 assert.deepEqual(r.links,['/products/wool']);assert.equal(r.metrics.productLinks,1);
 for(const [site,path] of [['woolx','https://www.hanksbelts.com/'],['hanks','https://www.woolx.com/'],['constructor','/'],['woolx','/en-us/cart/add.js']])assert.equal((await scan(request('scan',site,path))).status,400);
 assert.equal(calls.length,1);
 const redirect=makeEndpoint('scan',{fetchImpl:async()=>new Response(null,{status:302,headers:{Location:'https://www.hanksbelts.com/'}})});
 assert.equal((await redirect(request('scan','woolx'))).status,502);
});
test('Woolx discovery excludes Hanks sitemap locations',async()=>{
 const calls=[];const discover=makeEndpoint('discover',{fetchImpl:async url=>{
  calls.push(url);const xml=url.endsWith('/sitemap.xml')?'<sitemapindex><sitemap><loc>https://www.woolx.com/child.xml</loc></sitemap><sitemap><loc>https://www.hanksbelts.com/child.xml</loc></sitemap></sitemapindex>':'<urlset><url><loc>https://www.woolx.com/products/wool</loc></url><url><loc>https://www.hanksbelts.com/products/belt</loc></url></urlset>';
  return new Response(xml,{headers:{'Content-Type':'application/xml'}});
 }});
 const response=await discover(request('discover','woolx'));assert.equal(response.status,200);
 assert.deepEqual((await response.json()).paths,['/products/wool']);
 assert.deepEqual(calls,['https://www.woolx.com/sitemap.xml','https://www.woolx.com/child.xml']);
});

test('migration retains Hanks schedules and queued runs; Woolx has isolated CRUD, results, snapshots and Slack labels',async()=>{
 const db=new PGlite();
 try{
  const q=async(sql,params=[])=> (await db.query(sql,params)).rows;
  const migration=async name=>db.exec(await readFile(new URL('../db/'+name,import.meta.url),'utf8'));
  await migration('scheduled-audits.sql');await migration('slack-notifications.sql');
  const [old]=await q("INSERT INTO hanks_audit.schedules(name,enabled,cadence,weekday,local_time,paths) VALUES('Existing Hanks',false,'daily',1,'03:00','[\"/\"]'::jsonb) RETURNING id,revision");
  const [{id:runId}]=await q('SELECT hanks_audit.enqueue_now($1::uuid,now()) AS id',[old.id]);assert.ok(runId);
  await migration('multi-storefront.sql');await migration('multi-storefront.sql');
  const key='test-key-12345678901234567890';
  const env={DATABASE_URL:'test',DASHBOARD_ACCESS_KEY:key,ENABLE_SCHEDULED_AUDITS:'true',VERCEL_ENV:'production'};
  const handle=makeScheduleEndpoint({env,query:q});
  const call=(site,body)=>handle(new Request('https://dashboard.test/api/schedules?site='+site,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+key,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})}));
  const data=async(site,body)=>{const res=await call(site,body);const d=await res.json();assert.equal(res.status,200,JSON.stringify(d));assert.equal(d.site,site);return d;};
  const h=await data('hanks');assert.equal(h.schedules[0].id,old.id);assert.equal(h.runs[0].id,runId);
  assert.equal((await data('woolx')).runs.length,0);
  const schedule={name:'Woolx homepage',enabled:false,cadence:'daily',weekday:1,localTime:'03:00',paths:['/']};
  const w=await data('woolx',{action:'save',schedule});const wid=w.schedules[0].id;
  assert.notEqual(wid,old.id);
  for(const body of [{action:'queue',id:old.id},{action:'delete',id:old.id,revision:old.revision},{action:'save',schedule:{...schedule,id:old.id,revision:old.revision}}])assert.equal((await call('woolx',body)).status,409);
  assert.equal((await call('invalid')).status,400);
  await data('woolx',{action:'queue',id:wid});
  const scans=[];
  await dispatch(q,{scan:async(path,{site})=>{
    scans.push(site+path);return {checkedAt:new Date().toISOString(),status:200,checks:[{category:'SEO',state:site==='hanks'?'pass':'warn',title:site}]};
  }});
  assert.deepEqual(scans.sort(),['hanks/','woolx/']);
  for(const [site,id,state] of [['hanks',old.id,'pass'],['woolx',wid,'warn']]){
    const d=await data(site);assert.equal(d.schedules.length,1);assert.equal(d.schedules[0].id,id);
    assert.equal(d.runs.length,1);assert.ok(d.runs[0].completedAt);
    assert.equal(d.latest.length,1);assert.equal(d.latest[0].result.site,site);assert.equal(d.latest[0].result.checks[0].state,state);
    assert.equal(d.snapshots.length,1);assert.equal(d.snapshots[0].summary.scores.SEO,site==='hanks'?100:0);
    assert.match(buildSlackMessage({site,name:'Homepage',source:'scheduled',completedAt:d.runs[0].completedAt,tasks:[]}).text,site==='hanks'?/Hanks Belts/:/Woolx/);
  }
  // The path and schedule quotas apply independently, even with identical paths.
  for(let i=0;i<5;i++)await data('hanks',{action:'save',schedule:{...schedule,name:'Hanks '+i}});
  assert.equal((await call('hanks',{action:'save',schedule})).status,409);
  await data('woolx',{action:'save',schedule:{...schedule,name:'Woolx second'}});
 }finally{await db.close();}
});
