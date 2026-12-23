// Slack is optional. No Slack secret, raw HTTP error/body or storefront HTML goes to logs or the browser.
const CATEGORIES=['GEO','ADA','Performance','SEO'];
const MAX_ATTEMPTS=4;
const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
const clip=(s,n)=>String(s??'').replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,n);
export function slackConfig(env=process.env){
  if(env.VERCEL_ENV!=='production'||!env.SLACK_WEBHOOK_URL)return null;
  try{
    const u=new URL(env.SLACK_WEBHOOK_URL.trim());
    if(u.protocol!=='https:'||u.hostname!=='hooks.slack.com'||u.username||u.password||u.port||u.search||u.hash||!/^\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(u.pathname))return null;
    return {webhook:u.href};
  }catch{return null;}
}
const plain=(text)=>({type:'plain_text',text:String(text??'').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g,' ').slice(0,2800),emoji:false});
// Keep URL query parameters (which may contain preview tokens) out of Slack.
const publicPath=p=>clip(String(p??'').split('?')[0],180);
const section=(text)=>({type:'section',text:plain(text)});
const score=items=>{const measured=items.filter(c=>['pass','warn','fail'].includes(c.state));return measured.length?Math.round(100*measured.filter(c=>c.state==='pass').length/measured.length):null;};
const display=n=>n===null?'Not measured':`${n}/100`;
export function buildSlackMessage(run){
  const tasks=Array.isArray(run.tasks)?run.tasks:[];
  const unavailable=tasks.filter(t=>t.result?.error||t.summary?.error||!t.result).length;
  const checks=tasks.flatMap(t=>(Array.isArray(t.result?.checks)?t.result.checks:[]).map(c=>({...c,path:t.path})));
  const flags=checks.filter(c=>['warn','fail'].includes(c.state));
  const failures=flags.filter(c=>c.state==='fail').length;
  const review=checks.filter(c=>c.state==='review').length;
  const unknown=checks.filter(c=>c.state==='unknown').length;
  const title=unavailable?'Auspex scan complete — unavailable assets':flags.length?'Auspex scan complete — anomalies detected':'Auspex scan complete';
  const store=run.site==='woolx'?'Woolx':'Hanks Belts';
  const name=clip(run.name,80),source=run.source==='scheduled'?'Scheduled':'Queue Now';
  const completion=new Date(run.completedAt).toLocaleString('en-US',{timeZone:'America/New_York',dateStyle:'medium',timeStyle:'short'});
  const summary=`${tasks.length-unavailable}/${tasks.length} assets retrieved · ${flags.length} flagged checks (${failures} failed) · ${review} manual review · ${unknown} unavailable checks`;
  const fields=CATEGORIES.map(category=>plain(`${category}\n${display(score(checks.filter(c=>c.category===category)))}`));
  const blocks=[{type:'header',text:plain(title)},section(`${store} · ${name}\n${source} • ${completion} ET\n${summary}\n${unavailable} assets unavailable · Overall source-check score: ${display(score(checks))}`),{type:'section',fields}];
  const top=flags.sort((a,b)=>(a.state==='fail'?0:1)-(b.state==='fail'?0:1)).slice(0,3);
  if(top.length)blocks.push(section('Priority findings\n'+top.map(c=>`• ${c.state==='fail'?'Failed':'Flagged'}: ${clip(c.title||c.id||'Source check',130)} — ${publicPath(c.path)}`).join('\n')));
  if(unavailable)blocks.push(section('Unavailable assets\n'+tasks.filter(t=>t.result?.error||t.summary?.error||!t.result).slice(0,5).map(t=>'• '+publicPath(t.path)).join('\n')+(unavailable>5?`\n…and ${unavailable-5} more.`:'')));
  blocks.push(section('Source-level checks only; manual review and unavailable checks are not scored. Full findings: Scheduled Auspex Scans / Asset Diagnostics.'));
  // Plain-text Block Kit fields prevent schedule names or page text from injecting @mentions or markup.
  return {text:esc(`${title}: ${store} · ${name} (${source}). ${summary}. ${unavailable} assets unavailable.`),mrkdwn:false,unfurl_links:false,unfurl_media:false,blocks};
}
const COMPLETE=`UPDATE hanks_audit.runs r SET completed_at=clock_timestamp() WHERE completed_at IS NULL AND NOT EXISTS (SELECT 1 FROM hanks_audit.tasks t WHERE t.run_id=r.id AND t.done_at IS NULL)`;
// In one statement commit the completed run and its notification. If the optional
// migration is missing/broken, roll back that statement and complete the audits normally.
export async function completeAuditRuns(q,slack,{log=console.warn}={}){
  if(!slack){await q(COMPLETE);return false;}
  try{
    await q(`WITH completed AS (${COMPLETE} RETURNING id) INSERT INTO hanks_audit.slack_notifications(run_id) SELECT id FROM completed ON CONFLICT(run_id) DO NOTHING`);
    return true;
  }catch(e){log('Slack outbox not available; completing audits without notifications.',e?.code||e?.name||'Error');await q(COMPLETE);return false;}
}
async function send(webhook,payload,fetchImpl){
  try{
    const res=await fetchImpl(webhook,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(5000)});
    if(res.status===200){const body=await res.text();return body.trim()==='ok'?{ok:true}:{retry:true,error:'Unexpected Slack response'};}
    // Only status codes are retained; response bodies can include sensitive details.
    if(res.status===429){const seconds=Number(res.headers.get('Retry-After'));return {retry:true,error:'Slack rate limited request',delay:Number.isFinite(seconds)&&seconds>0?Math.max(60,Math.min(86400,seconds)):900};}
    return {retry:res.status>=500,error:`Slack HTTP ${res.status}`};
  }catch{return {retry:true,error:'Slack delivery timed out or failed to connect'};}
}
// Called while the existing single worker holds its database lease. Claiming attempts
// before network I/O prevents a restart from spinning. Ambiguous HTTP delivery can
// occasionally duplicate a message (Slack webhooks have no idempotency key).
export async function flushSlack(q,slack,{fetchImpl=globalThis.fetch,limit=2,log=console.warn}={}){
  if(!slack||limit<1)return {sent:0,failed:0,retry:0};
  const counts={sent:0,failed:0,retry:0};
  try{
    await q(`UPDATE hanks_audit.slack_notifications SET status='failed',last_error='Delivery interrupted after final attempt' WHERE status='pending' AND attempts>=${MAX_ATTEMPTS} AND next_attempt_at<=now()`);
    const notifications=await q(`WITH due AS (SELECT run_id FROM hanks_audit.slack_notifications WHERE status='pending' AND attempts<${MAX_ATTEMPTS} AND next_attempt_at<=now() ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      UPDATE hanks_audit.slack_notifications n SET attempts=attempts+1,next_attempt_at=now()+interval '15 minutes' FROM due WHERE n.run_id=due.run_id RETURNING n.run_id,n.attempts`,[Math.min(2,limit)]);
    if(!notifications.length)return counts;
    const outcomes=await Promise.allSettled(notifications.map(async n=>{
      const [run]=await q(`SELECT r.id,s.site,r.schedule_name AS name,r.source,r.completed_at AS "completedAt",jsonb_agg(jsonb_build_object('path',t.path,'result',t.result,'summary',t.summary) ORDER BY t.path) AS tasks FROM hanks_audit.runs r JOIN hanks_audit.tasks t ON t.run_id=r.id JOIN hanks_audit.schedules s ON s.id=r.schedule_id WHERE r.id=$1::uuid AND r.completed_at IS NOT NULL GROUP BY r.id,s.site`,[n.run_id]);
      const result=run?await send(slack.webhook,buildSlackMessage(run),fetchImpl):{retry:false,error:'Completed audit missing'};
      if(result.ok){await q(`UPDATE hanks_audit.slack_notifications SET status='sent',delivered_at=clock_timestamp(),last_error=NULL WHERE run_id=$1::uuid`,[n.run_id]);counts.sent++;}
      else if(result.retry&&n.attempts<MAX_ATTEMPTS){await q(`UPDATE hanks_audit.slack_notifications SET next_attempt_at=now()+($2::integer*interval '1 second'),last_error=$3 WHERE run_id=$1::uuid`,[n.run_id,result.delay??900,result.error]);counts.retry++;}
      else{await q(`UPDATE hanks_audit.slack_notifications SET status='failed',last_error=$2 WHERE run_id=$1::uuid`,[n.run_id,result.error]);counts.failed++;}
    }));
    for(const outcome of outcomes)if(outcome.status==='rejected')log('Slack delivery bookkeeping failed; the next worker tick will recover.',outcome.reason?.code||outcome.reason?.name||'Error');
  }catch(e){log('Slack notification service unavailable.',e?.code||e?.name||'Error');}
  return counts;
}
