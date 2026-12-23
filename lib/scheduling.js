import { neon } from '@neondatabase/serverless';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { audit, target, storefront, AuditInputError } from './audit.js';
import { completeAuditRuns, flushSlack } from './slack.js';

export const ZONE='America/New_York';
const CATS=['GEO','ADA','Performance','SEO'];
const ID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function settings(env=process.env){
  return {configured:!!env.DATABASE_URL && (env.DASHBOARD_ACCESS_KEY||'').length>=24,
    active:env.ENABLE_SCHEDULED_AUDITS==='true' && env.VERCEL_ENV==='production'};
}
export function dbQuery(env=process.env){const sql=neon(env.DATABASE_URL);return (q,p=[])=>sql.query(q,p,{fetchOptions:{signal:AbortSignal.timeout(12_000)}});}
export function authorized(request,key){
  const supplied=request.headers.get('authorization')||'';
  if(!key||key.length<24)return false;
  const a=Buffer.from(supplied),b=Buffer.from('Bearer '+key);
  return a.length===b.length&&timingSafeEqual(a,b);
}
export function validateSchedule(body,site='hanks'){
  const store=storefront(site);
  if(!body||typeof body!=='object')throw Error('Invalid schedule.');
  const name=typeof body.name==='string'?body.name.trim():'';
  if(!name||name.length>80)throw Error('Enter a schedule name (1–80 characters).');
  if(!['daily','weekly'].includes(body.cadence)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.localTime)||!Number.isInteger(body.weekday)||body.weekday<0||body.weekday>6||typeof body.enabled!=='boolean')throw Error('Choose a valid frequency, weekday, time and enabled status.');
  if(!Array.isArray(body.paths)||body.paths.length<1||body.paths.length>30)throw Error('Select 1–30 registered assets.');
  const paths=[...new Set(body.paths.map(p=>{if(typeof p!=='string'||!p.startsWith('/')||p.startsWith('//')||p.length>2048)throw Error(`Select public ${store.name} storefront paths only.`);const u=target(p,site);return u.pathname+u.search;}))];
  if(body.id!=null&&(!ID.test(body.id)||!Number.isInteger(body.revision)||body.revision<1))throw Error('Invalid schedule revision. Refresh first.');
  return {id:body.id??null,revision:body.revision??null,name,cadence:body.cadence,weekday:body.weekday,localTime:body.localTime,enabled:body.enabled,paths};
}
const viewCols="id,name,enabled,cadence,weekday,to_char(local_time,'HH24:MI') AS \"localTime\",paths,next_run_at AS \"nextRunAt\",revision";
export async function putSchedule(q,s,site='hanks'){
  storefront(site);
  const [{status}]=await q('SELECT hanks_audit.save_site_schedule($1,$2::uuid,$3::integer,$4,$5,$6,$7,$8::time,$9::jsonb) AS status',[site,s.id??null,s.revision??null,s.name,s.enabled,s.cadence,s.weekday,s.localTime,JSON.stringify(s.paths)]);
  if(status==='limit')throw new Conflict('Maximum six schedules per storefront. Remove an unused schedule first.');
  if(status==='paths')throw new Conflict('Schedules can monitor up to 30 distinct URLs per storefront. Remove unused URLs from another schedule.');
  if(status!=='ok')throw new Conflict('Schedule changed in another session. Refresh and try again.');
}
class Conflict extends Error{}
function score(checks){const measured=checks.filter(c=>['pass','warn','fail'].includes(c.state));return measured.length?Math.round(100*measured.filter(c=>c.state==='pass').length/measured.length):null;}
export function summarize(r){const list=r.checks||[];return {time:r.checkedAt,http:r.status??null,error:!!r.error,scores:Object.fromEntries(CATS.map(c=>[c,score(list.filter(x=>x.category===c))])),flagged:list.filter(c=>['warn','fail'].includes(c.state)).length,failed:list.filter(c=>c.state==='fail').length,manual:list.filter(c=>c.state==='review').length,unavailable:list.filter(c=>c.state==='unknown').length,checks:list.length,passed:list.filter(c=>c.state==='pass').length};}
export async function dashboardData(q,site='hanks'){
  storefront(site);
  const [schedules,runs,latest,snapshots,worker]=await Promise.all([
    q(`SELECT ${viewCols} FROM hanks_audit.schedules WHERE NOT deleted AND site=$1 ORDER BY name,id`,[site]),
    q(`SELECT r.id,r.schedule_id AS "scheduleId",r.schedule_name AS name,r.source,r.scheduled_for AS "scheduledFor",r.created_at AS "createdAt",r.completed_at AS "completedAt",count(*)::int AS total,
      count(t.done_at)::int AS done,count(*) FILTER(WHERE t.summary->>'error'='true')::int AS unavailable,
      COALESCE(sum((t.summary->>'flagged')::int),0)::int AS flagged,
      COALESCE(sum((t.summary->>'passed')::int),0)::int AS passed
      FROM hanks_audit.runs r JOIN hanks_audit.tasks t ON t.run_id=r.id JOIN hanks_audit.schedules s ON s.id=r.schedule_id WHERE s.site=$1 GROUP BY r.id ORDER BY r.completed_at IS NULL DESC,r.created_at DESC LIMIT 50`,[site]),
    q(`SELECT DISTINCT ON(t.path) t.path,t.result FROM hanks_audit.tasks t JOIN hanks_audit.runs r ON r.id=t.run_id JOIN hanks_audit.schedules s ON s.id=r.schedule_id WHERE s.site=$1 AND t.done_at IS NOT NULL AND t.path IN (SELECT jsonb_array_elements_text(paths) FROM hanks_audit.schedules WHERE NOT deleted AND site=$1) ORDER BY t.path,t.done_at DESC`,[site]),
    q(`SELECT path,summary FROM (SELECT t.path,t.summary,row_number() OVER(PARTITION BY t.path ORDER BY t.done_at DESC) AS rn FROM hanks_audit.tasks t JOIN hanks_audit.runs r ON r.id=t.run_id JOIN hanks_audit.schedules s ON s.id=r.schedule_id WHERE s.site=$1 AND t.done_at IS NOT NULL AND t.path IN (SELECT jsonb_array_elements_text(paths) FROM hanks_audit.schedules WHERE NOT deleted AND site=$1)) x WHERE rn<=30 ORDER BY path,rn DESC`,[site]),
    q('SELECT last_tick AS "lastTick",last_finished AS "lastFinished" FROM hanks_audit.worker WHERE singleton')
  ]);
  return {site,schedules,runs:runs.map(r=>({...r,score:r.passed+r.flagged?Math.round(100*r.passed/(r.passed+r.flagged)):null})),latest,snapshots,worker:worker[0]??{}};
}
function json(data,status=200){return Response.json(data,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});}
async function readBody(request){const reader=request.body?.getReader();if(!reader)throw Error('JSON body required.');const chunks=[];let len=0;try{while(true){const {done,value}=await reader.read();if(done)break;len+=value.length;if(len>100_000){await reader.cancel();throw Error('Request is too large.');}chunks.push(Buffer.from(value));}return JSON.parse(Buffer.concat(chunks).toString('utf8'));}finally{reader.releaseLock();}}
export function makeScheduleEndpoint({env=process.env,query}={}){return async request=>{
  const config=settings(env);
  let site;try{site=storefront(new URL(request.url).searchParams.get('site')??'hanks').id;}catch(e){return json({error:e.message},400);}
  if(!config.configured)return json({...config,site,setupRequired:true});
  if(!authorized(request,env.DASHBOARD_ACCESS_KEY))return json({configured:true,site,active:config.active,error:'Enter your dashboard access key.'},401);
  if(!['GET','POST'].includes(request.method))return json({error:'GET or POST required.'},405);
  try{
    const q=query||dbQuery(env);
    if(request.method==='GET')return json({...config,...await dashboardData(q,site)});
    let body;try{body=await readBody(request);}catch{return json({error:'Invalid or oversized JSON request.'},400);}
    if(body?.action==='save'){
      let s;try{s=validateSchedule(body.schedule,site);}catch(e){return json({error:e.message},400);}
      await putSchedule(q,s,site);
    }else if(body?.action==='delete'){
      if(!ID.test(body.id)||!Number.isInteger(body.revision))return json({error:'Invalid schedule revision.'},400);
      const rows=await q('UPDATE hanks_audit.schedules SET deleted=true,enabled=false,next_run_at=NULL,revision=revision+1 WHERE id=$1::uuid AND revision=$2 AND site=$3 AND NOT deleted RETURNING id',[body.id,body.revision,site]);
      if(!rows.length)throw new Conflict('Schedule changed. Refresh first.');
    }else if(body?.action==='queue'){
      if(!config.active)return json({error:'Enable the production scheduler first.'},409);
      if(!ID.test(body.id))return json({error:'Invalid schedule.'},400);
      const [row]=await q('SELECT hanks_audit.enqueue_now(s.id,now()) AS id FROM hanks_audit.schedules s WHERE s.id=$1::uuid AND s.site=$2 AND NOT s.deleted',[body.id,site]);const id=row?.id;
      if(!id)throw new Conflict('A run is already queued or the schedule was removed.');
    }else return json({error:'Unknown action.'},400);
    return json({...config,...await dashboardData(q,site)});
  }catch(e){if(e instanceof Conflict)return json({error:e.message},409);console.error('Scheduled audit database operation failed:',e?.code||e?.name||'Error');return json({configured:true,site,active:config.active,error:'Database unavailable. Verify DATABASE_URL and run db/scheduled-audits.sql and db/multi-storefront.sql in Neon.'},503);}
};}

// A five-minute DB lease exceeds the 120-second function lifetime. The next tick
// resumes unfinished work after interruption; existing result rows are never rescanned.
export async function dispatch(q,{scan=audit,budgetMs=65_000,maxTasks=30,now=()=>Date.now(),slack=null,slackFetch=globalThis.fetch}={}){
  const token=randomUUID();const acquired=await q(`UPDATE hanks_audit.worker SET lease_token=$1::uuid,lease_until=clock_timestamp()+interval '5 minutes',last_tick=clock_timestamp() WHERE singleton AND (lease_until IS NULL OR lease_until<clock_timestamp()) RETURNING singleton`,[token]);
  if(!acquired.length)return {busy:true,processed:0};
  const start=now();let processed=0;let slackResults=null;
  try{
    await q('SELECT hanks_audit.enqueue_due(now())');
    while(processed<maxTasks && now()-start<budgetMs){
      const tasks=await q(`WITH todo AS (SELECT t.run_id,t.path,s.site FROM hanks_audit.tasks t JOIN hanks_audit.runs r ON r.id=t.run_id JOIN hanks_audit.schedules s ON s.id=r.schedule_id WHERE t.done_at IS NULL ORDER BY r.created_at,t.path LIMIT $1 FOR UPDATE OF t SKIP LOCKED)
        UPDATE hanks_audit.tasks t SET attempts=attempts+1 FROM todo WHERE t.run_id=todo.run_id AND t.path=todo.path RETURNING t.run_id,t.path,t.attempts,todo.site`,[Math.min(2,maxTasks-processed)]);
      if(!tasks.length)break;
      const outcomes=await Promise.allSettled(tasks.map(async t=>{
        let result;try{if(t.attempts>2)throw Error('Previous attempts were interrupted.');result=await scan(t.path,{site:storefront(t.site).id,signal:AbortSignal.timeout(24_000)});}
        catch{result={site:t.site,checkedAt:new Date().toISOString(),status:null,error:'Scheduled storefront scan unavailable. Retry or inspect the page manually.',checks:[]};}
        // Store checks/evidence/metrics but not unbounded link lists; the UI does not need links for scheduled diagnostics.
        result.site=t.site;
        delete result.links;
        await q(`UPDATE hanks_audit.tasks SET result=$3::jsonb,summary=$4::jsonb,done_at=clock_timestamp() WHERE run_id=$1::uuid AND path=$2 AND done_at IS NULL`,[t.run_id,t.path,JSON.stringify(result),JSON.stringify(summarize(result))]);
      }));
      const failed=outcomes.find(o=>o.status==='rejected');if(failed)throw failed.reason;
      processed+=tasks.length;
    }
    const notificationReady=await completeAuditRuns(q,slack);
    // Bound retained server history to 90 days and 30 completed runs per schedule.
    await q(`DELETE FROM hanks_audit.runs WHERE id IN (SELECT id FROM (SELECT id,completed_at,row_number() OVER(PARTITION BY schedule_id ORDER BY completed_at DESC) AS rn FROM hanks_audit.runs WHERE completed_at IS NOT NULL) r WHERE rn>30 OR completed_at<now()-interval '90 days')`);
    await q(`DELETE FROM hanks_audit.schedules s WHERE deleted AND NOT EXISTS(SELECT 1 FROM hanks_audit.runs r WHERE r.schedule_id=s.id)`);
    // Complete and retain audit data first. Fast runs notify immediately. On a
    // busy tick, the durable outbox waits for a later tick with enough budget.
    if(notificationReady && now()-start<45_000)slackResults=await flushSlack(q,slack,{fetchImpl:slackFetch});
    return {processed,...(slackResults?{slack:slackResults}:{})};
  }finally{await q(`UPDATE hanks_audit.worker SET lease_token=NULL,lease_until=NULL,last_finished=clock_timestamp() WHERE singleton AND lease_token=$1::uuid`,[token]);}
}
