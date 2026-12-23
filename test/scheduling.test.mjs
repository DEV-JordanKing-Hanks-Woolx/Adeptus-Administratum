import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { makeScheduleEndpoint, validateSchedule, dispatch, settings } from '../lib/scheduling.js';

let db, q;
const key='fixture-only-access-key-not-a-real-secret-1234';
const env={DATABASE_URL:'fixture',DASHBOARD_ACCESS_KEY:key,ENABLE_SCHEDULED_AUDITS:'true',VERCEL_ENV:'production'};
let handle;
const req=(body,keyValue=key)=>new Request('https://example.test/api/schedules',{method:body?'POST':'GET',headers:{Authorization:'Bearer '+keyValue,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
const fixture={name:'Daily checks',cadence:'daily',weekday:1,localTime:'03:00',enabled:false,paths:['/','/collections/mens-belts']};
const fakeScan=async path=>({checkedAt:new Date().toISOString(),status:200,checks:[{category:'SEO',state:'pass',title:'Real test fixture',evidence:path},{category:'ADA',state:'warn'}],links:['removed']});
async function data(body){const res=await handle(req(body));const json=await res.json();assert.equal(res.status,200,JSON.stringify(json));return json;}
before(async()=>{db=new PGlite();q=async (sql,params=[]) => (await db.query(sql,params)).rows;await db.exec(await readFile(new URL('../db/scheduled-audits.sql',import.meta.url),'utf8'));await db.exec(await readFile(new URL('../db/multi-storefront.sql',import.meta.url),'utf8'));handle=makeScheduleEndpoint({env,query:q});});
after(async()=>{await db?.close()});

test('misconfigured or unauthorized scheduler fails closed; Preview cannot execute',async()=>{
  const off=makeScheduleEndpoint({env:{}});assert.equal((await (await off(req())).json()).setupRequired,true);
  assert.equal((await handle(req(undefined,'bad-key'))).status,401);
  assert.equal((await handle(req({action:'save',schedule:fixture},'wrong'))).status,401);
  assert.equal(settings({...env,VERCEL_ENV:'preview'}).active,false);
  assert.equal(settings({...env,ENABLE_SCHEDULED_AUDITS:'false'}).active,false);
});
test('rejects unsafe storefront targets, malformed schedules and oversize scope',()=>{
  for(const bad of ['/admin','/cart/add.js','//example.com/','https://evil.invalid/','/account','/collections/%2fadmin'])assert.throws(()=>validateSchedule({...fixture,paths:[bad]}));
  assert.throws(()=>validateSchedule({...fixture,localTime:'25:12'}));assert.throws(()=>validateSchedule({...fixture,paths:[]}));assert.throws(()=>validateSchedule({...fixture,paths:Array(31).fill('/')}));
  assert.deepEqual(validateSchedule({...fixture,paths:['/','/']}).paths,['/']);
});
test('timezone function preserves 03:00 Eastern after DST; weekly Sunday rollover',async()=>{
  const [r]=await q(`SELECT hanks_audit.next_time('daily',1,'03:00','2026-03-07T09:00:00Z') AS spring,hanks_audit.next_time('daily',1,'03:00','2026-10-31T09:00:00Z') AS fall,hanks_audit.next_time('weekly',0,'03:00','2026-12-20T09:00:00Z') AS weekly`);
  assert.equal(new Date(r.spring).toISOString(),'2026-03-08T07:00:00.000Z');assert.equal(new Date(r.fall).toISOString(),'2026-11-01T08:00:00.000Z');assert.equal(new Date(r.weekly).toISOString(),'2026-12-27T08:00:00.000Z');
});
test('create, edit, reject stale revision, pause, and preserve private results',async()=>{
  let d=await data({action:'save',schedule:fixture});let s=d.schedules[0];assert.equal(s.enabled,false);assert.equal(s.nextRunAt,null);assert.equal(d.runs.length,0);
  d=await data({action:'save',schedule:{...s,enabled:true}});assert.ok(d.schedules[0].nextRunAt);
  assert.equal((await handle(req({action:'save',schedule:{...s,name:'Stale'}}))).status,409);
  s=d.schedules[0];d=await data({action:'save',schedule:{...s,enabled:false}});assert.equal(d.schedules[0].nextRunAt,null);
});
test('queue exactly once, process partial batches, preserve results, recover unavailable',async()=>{
  let d=await data();const s=d.schedules[0];d=await data({action:'queue',id:s.id});assert.equal(d.runs[0].done,0);assert.equal(d.runs[0].source,'on-demand');
  assert.equal((await handle(req({action:'queue',id:s.id}))).status,409);
  let called=[];await dispatch(q,{maxTasks:1,scan:async path=>{called.push(path);return fakeScan(path);}});
  d=await data();assert.equal(d.runs[0].done,1);assert.equal(d.runs[0].completedAt,null);assert.equal(d.latest.length,1);assert.equal(d.latest[0].result.links,undefined);
  await dispatch(q,{scan:async path=>{called.push(path);throw Error('simulated failure');}});d=await data();assert.equal(d.runs[0].done,2);assert.ok(d.runs[0].completedAt);assert.equal(d.runs[0].unavailable,1);assert.equal(d.runs[0].score,50);assert.equal(d.latest.length,2);assert.equal(new Set(called).size,2);
  await dispatch(q,{scan:async()=>{throw Error('Already completed tasks must not be repeated');}});assert.equal((await data()).runs.length,1);
});
test('due schedule advances once, ignores duplicates, resumes after worker lease',async()=>{
  let d=await data();const s=d.schedules[0];await data({action:'save',schedule:{...s,enabled:true}});
  await q('UPDATE hanks_audit.schedules SET next_run_at=now()-interval \'1 minute\' WHERE id=$1',[s.id]);
  const first=await q('SELECT hanks_audit.enqueue_due(now()) AS n');assert.equal(first[0].n,1);
  const second=await q('SELECT hanks_audit.enqueue_due(now()) AS n');assert.equal(second[0].n,0);
  await q("UPDATE hanks_audit.worker SET lease_token=gen_random_uuid(),lease_until=now()+interval '1 minute'");
  assert.equal((await dispatch(q,{scan:fakeScan})).busy,true);
  await q("UPDATE hanks_audit.worker SET lease_until=now()-interval '1 minute'");
  await q("UPDATE hanks_audit.tasks SET attempts=2 WHERE done_at IS NULL AND path='/'");
  await dispatch(q,{scan:fakeScan});d=await data();assert.equal(d.runs[0].source,'scheduled');assert.equal(d.runs[0].unavailable,1);assert.equal(d.runs[0].done,2);assert.equal(d.snapshots.length,4);
  await data({action:'delete',id:s.id,revision:d.schedules[0].revision});d=await data();assert.equal(d.schedules.length,0);assert.equal(d.runs.length,2);
});
test('six schedules and 30 unique paths are hard server limits; no work while paused',async()=>{
  const paths=Array.from({length:30},(_,i)=>'/products/item-'+i);
  await data({action:'save',schedule:{...fixture,paths}});
  assert.equal((await handle(req({action:'save',schedule:{...fixture,paths:['/new']}}))).status,409);
  for(let i=0;i<5;i++)await data({action:'save',schedule:{...fixture,name:'Other '+i,paths:[paths[i]]}});
  assert.equal((await handle(req({action:'save',schedule:{...fixture,paths:[paths[0]]}}))).status,409);
  assert.equal((await dispatch(q,{scan:async()=>{throw Error('paused');}})).processed,0);
});
