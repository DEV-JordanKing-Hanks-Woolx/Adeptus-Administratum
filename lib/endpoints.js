import { audit, discover, target, storefront, AuditInputError, SizeLimitError } from './audit.js';

function json(value,status=200,extra={}){
  return Response.json(value,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',...extra}});
}
// Vercel web-standard fetch handlers. Shared logic is outside the /api directory.
export function makeEndpoint(kind,overrides={}){
  return async function handle(request){
    if(request.method!=='GET')return json({error:'GET requests only.'},405,{Allow:'GET'});
    try{
      const url=new URL(request.url);
      const site=storefront(url.searchParams.get('site')??'hanks').id;
      const opts={...overrides,site,signal:overrides.signal??AbortSignal.timeout(kind==='scan'?24_000:47_000)};
      if(kind==='scan'){
        const path=url.searchParams.get('path')||'/';
        target(path,site); // fail client-supplied invalid inputs before making a network request
        return json(await audit(path,opts));
      }
      if(kind==='discover')return json(await discover(opts));
      return json({error:'Not found.'},404);
    }catch(e){
      if(e instanceof AuditInputError)return json({error:e.message},400);
      if(e?.name==='TimeoutError'||e?.name==='AbortError')return json({error:'Storefront request timed out. Try again later.'},504);
      if(e instanceof SizeLimitError)return json({error:'Storefront response exceeded the audit size limit.'},502);
      return json({error:String(e?.message||'Audit request failed.').slice(0,250)},502);
    }
  };
}
