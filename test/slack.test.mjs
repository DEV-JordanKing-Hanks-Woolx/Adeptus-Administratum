import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { slackConfig, buildSlackMessage, flushSlack } from '../lib/slack.js';
import { dispatch, putSchedule } from '../lib/scheduling.js';

let db,q;const WEBHOOK='https://hooks.slack.com/services/fixture/team/not-a-real-secret';const slack=slackConfig({VERCEL_ENV:'production',SLACK_WEBHOOK_URL:WEBHOOK});
const schedule={name:'Test homepage <!channel>',enabled:false,cadence:'daily',weekday:0,localTime:'03:00',paths:['/']};
const scan=async()=>({checkedAt:new Date().toISOString(),status:200,checks:[{category:'SEO',state:'pass',title:'Metadata'},{category:'ADA',state:'warn',title:'Alt text'},{category:'GEO',state:'review',title:'Citation review'}]});
const success=async()=>new Response('ok',{status:200});
async function queue(){const [s]=await q('SELECT id FROM hanks_audit.schedules LIMIT 1');const [r]=await q('SELECT hanks_audit.enqueue_now($1::uuid,clock_timestamp()) AS id',[s.id]);return r.id;}
const outbox=async id=>(await q('SELECT * FROM hanks_audit.slack_notifications WHERE run_id=$1::uuid',[id]))[0];
async function due(id){await q('UPDATE hanks_audit.slack_notifications SET next_attempt_at=now()-interval \'1 second\' WHERE run_id=$1::uuid',[id]);}
before(async()=>{db=new PGlite();q=async (sql,p=[]) => (await db.query(sql,p)).rows;await db.exec(await readFile(new URL('../db/scheduled-audits.sql',import.meta.url),'utf8'));await db.exec(await readFile(new URL('../db/multi-storefront.sql',import.meta.url),'utf8'));await putSchedule(q,schedule);});
after(async()=>{await db?.close()});
test('Slack configuration is opt-in and production-only, validates destination and rejects redirects in send',()=>{
  assert.equal(slack.webhook,WEBHOOK);assert.equal(slackConfig({VERCEL_ENV:'preview',SLACK_WEBHOOK_URL:WEBHOOK}),null);assert.equal(slackConfig({VERCEL_ENV:'production'}),null);
  for(const url of ['https://hooks.slack.com.evil.test/services/a/b/c','http://hooks.slack.com/services/a/b/c','https://hooks.slack.com/services/a/b/c?secret=x','https://hooks.slack.com@evil.test/services/a/b/c','https://hooks.slack.com/other'])assert.equal(slackConfig({VERCEL_ENV:'production',SLACK_WEBHOOK_URL:url}),null);
});
test('message uses actual weighted measured checks, separates unavailable, and prevents mention markup',()=>{
  const m=buildSlackMessage({name:'<!channel> <b>',source:'scheduled',completedAt:'2026-12-23T08:00:00Z',tasks:[{path:'/',result:{checks:[{category:'SEO',state:'pass'},{category:'SEO',state:'warn',title:'Bad SEO'},{category:'ADA',state:'review'}]}},{path:'/missing?token=SENSITIVE',result:{error:'bad',checks:[]}}]});
  assert.equal(m.mrkdwn,false);assert.ok(m.text.includes('&lt;!channel&gt;'));assert.ok(m.text.includes('1/2 assets'));assert.ok(m.text.includes('1 assets unavailable'));assert.ok(m.blocks.find(b=>b.fields).fields.some(f=>f.text==='SEO\n50/100'));assert.ok(m.blocks.find(b=>b.fields).fields.some(f=>f.text==='ADA\nNot measured'));assert.equal(m.blocks[1].text.type,'plain_text');assert.ok(!JSON.stringify(m).includes('SENSITIVE'));
});
test('optional migration missing does not stop completion; old runs are not replayed',async()=>{
  const id=await queue();await dispatch(q,{scan,slack,slackFetch:async()=>{throw Error('must not post');}});const [run]=await q('SELECT completed_at FROM hanks_audit.runs WHERE id=$1',[id]);assert.ok(run.completed_at);
  const migration=await readFile(new URL('../db/slack-notifications.sql',import.meta.url),'utf8');await db.exec(migration);await db.exec(migration);assert.equal((await q('SELECT * FROM hanks_audit.slack_notifications')).length,0);
});
test('successful Queue Now run sends one summary and marks persisted delivery; future ticks do not repeat',async()=>{
  const id=await queue();const payloads=[];const fetch=async(url,opts)=>{assert.equal(url,WEBHOOK);assert.equal(opts.redirect,'error');payloads.push(JSON.parse(opts.body));return success();};
  const first=await dispatch(q,{scan,slack,slackFetch:fetch});assert.equal(first.slack.sent,1);assert.equal(payloads.length,1);assert.match(payloads[0].text,/Queue Now/);const row=await outbox(id);assert.equal(row.status,'sent');assert.equal(row.attempts,1);assert.ok(row.delivered_at);await dispatch(q,{scan,slack,slackFetch:fetch});assert.equal(payloads.length,1);
});
test('notification off means no outbox row, no old run replay after activation',async()=>{
  const id=await queue();await dispatch(q,{scan});assert.equal(await outbox(id),undefined);const f=await flushSlack(q,slack,{fetchImpl:async()=>{throw Error('unexpected');}});assert.equal(f.sent,0);
});
test('rate limit is retried only when due, recovery does not re-scan results',async()=>{
  const id=await queue();const r=await dispatch(q,{scan,slack,slackFetch:async()=>new Response('rate limited',{status:429,headers:{'Retry-After':'120'}})});assert.equal(r.slack.retry,1);let row=await outbox(id);assert.equal(row.status,'pending');assert.equal(row.attempts,1);assert.ok(Date.parse(row.next_attempt_at)>Date.now());let calls=0;await dispatch(q,{scan:async()=>{throw Error('should not scan again');},slack,slackFetch:async()=>{calls++;return success();}});assert.equal(calls,0);await due(id);await dispatch(q,{scan,slack,slackFetch:async()=>{calls++;return success();}});row=await outbox(id);assert.equal(calls,1);assert.equal(row.status,'sent');assert.equal(row.attempts,2);
});
test('permanent rejection and exhausted retry do not interfere with audit results',async()=>{
  let id=await queue();await dispatch(q,{scan,slack,slackFetch:async()=>new Response('secret omitted',{status:403})});let row=await outbox(id);assert.equal(row.status,'failed');assert.equal(row.last_error,'Slack HTTP 403');assert.equal(row.attempts,1);
  id=await queue();await dispatch(q,{scan,slack,slackFetch:async()=>new Response('bad',{status:500})});await q('UPDATE hanks_audit.slack_notifications SET attempts=3 WHERE run_id=$1',[id]);await due(id);await flushSlack(q,slack,{fetchImpl:async()=>new Response('bad',{status:500})});row=await outbox(id);assert.equal(row.attempts,4);assert.equal(row.status,'failed');const [run]=await q('SELECT completed_at FROM hanks_audit.runs WHERE id=$1',[id]);assert.ok(run.completed_at);
});

test('busy dispatch defers notification; next tick delivers without rescanning',async()=>{
  const id=await queue();let clock=0,calls=0;const result=await dispatch(q,{scan:async()=>{clock=50_000;return scan();},slack,slackFetch:async()=>{calls++;return success();},now:()=>clock,maxTasks:1});assert.equal(result.slack,undefined);assert.equal((await outbox(id)).status,'pending');assert.equal(calls,0);
  await dispatch(q,{scan:async()=>{throw Error('Completed scan must not repeat');},slack,slackFetch:async()=>{calls++;return success();}});assert.equal(calls,1);assert.equal((await outbox(id)).status,'sent');
});
