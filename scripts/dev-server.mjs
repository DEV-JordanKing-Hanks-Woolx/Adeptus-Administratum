import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import scan from '../api/scan.js';
import discover from '../api/discover.js';
import schedules from '../api/schedules.js';
const html=await readFile(new URL('../public/index.html',import.meta.url),'utf-8');
const port=Number(process.env.PORT||3000);
const host='127.0.0.1';
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Robots-Tag':'noindex, nofollow'};
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url||'/',`http://${host}:${port}`);
    const handler=url.pathname==='/api/scan'?scan:url.pathname==='/api/discover'?discover:url.pathname==='/api/schedules'?schedules:null;
    if(handler){
      const method=req.method||'GET';
      const request=new Request(url,{method,headers:req.headers,...(!['GET','HEAD'].includes(method)?{body:req,duplex:'half'}:{})});
      const response=await handler.fetch(request);
      res.writeHead(response.status,{...headers,...Object.fromEntries(response.headers)});
      res.end(Buffer.from(await response.arrayBuffer()));return;
    }
    if(req.method==='GET'&&(url.pathname==='/'||url.pathname==='/index.html')){
      res.writeHead(200,{...headers,'Content-Type':'text/html; charset=utf-8'});res.end(html);return;
    }
    res.writeHead(404,headers);res.end('Not found');
  }catch{res.writeHead(500,headers);res.end('Local server error');}
});
server.listen(port,host,()=>console.log(`Hanks Site Health running at http://${host}:${port}/ (live requests only when you scan or discover URLs)`));
