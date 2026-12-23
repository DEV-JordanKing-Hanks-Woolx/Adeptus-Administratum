import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM, VirtualConsole } from 'jsdom';

const html=await readFile(new URL('../public/index.html',import.meta.url),'utf8');
const hanksKey='hanks-site-health-v1',woolxKey='woolx-site-health-v1';
const data=paths=>JSON.stringify({paths,results:{},history:[],reports:[],triage:{},assetHistory:{}});
function open(query,fetcher,remembered){
 const errors=[];const vc=new VirtualConsole();vc.on('jsdomError',error=>errors.push(error));
 const dom=new JSDOM(html,{runScripts:'dangerously',url:'https://dashboard.test/'+query,virtualConsole:vc,beforeParse(w){
  w.matchMedia=()=>({matches:true});w.scrollTo=()=>{};w.fetch=fetcher||(()=>{throw Error('Unexpected network request')});
  w.localStorage.setItem(hanksKey,data(['/products/legacy-hanks']));
  w.localStorage.setItem(woolxKey,data(['/','/products/woolx-only']));
  if(remembered)w.localStorage.setItem('adeptus-site-active-v1',remembered);
 }});
 return {dom,errors,w:dom.window,d:dom.window.document};
}
test('storefront choice switches dashboard identity, URLs and independent persisted watchlists',()=>{
 for(const [query,remembered,id,host,needle,other] of [
  ['?site=woolx&view=Pages','hanks','woolx','www.woolx.com','/products/woolx-only','/products/legacy-hanks'],
  ['?site=hanks&view=Pages','woolx','hanks','www.hanksbelts.com','/products/legacy-hanks','/products/woolx-only'],
  ['?view=Pages','woolx','woolx','www.woolx.com','/products/woolx-only','/products/legacy-hanks']
 ]){
  const {dom,errors,w,d}=open(query,undefined,remembered);
  try{
   assert.equal(d.getElementById('storeSelector').value,id);assert.equal(d.getElementById('storeHost').textContent,host);
   assert.equal(d.getElementById('storeVisit').href,'https://'+host+'/');
   assert.equal(w.localStorage.getItem('adeptus-site-active-v1'),id);
   assert.ok(d.querySelector('a[href="https://'+host+needle+'"]'));
   assert.ok(!d.getElementById('app').textContent.includes(other));
   assert.deepEqual(JSON.parse(w.localStorage.getItem(hanksKey)).paths,['/products/legacy-hanks']);
   assert.deepEqual(JSON.parse(w.localStorage.getItem(woolxKey)).paths,['/','/products/woolx-only']);
   const form=d.querySelector('#addForm');form.elements.path.value='https://'+(id==='woolx'?'www.hanksbelts.com':'www.woolx.com')+'/products/wrong-store';
   form.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
   assert.match(d.getElementById('app').textContent,/Enter a public/);
   assert.deepEqual(errors,[]);
  }finally{dom.window.close()}
 }
});

test('Woolx manual scan uses the site parameter, locks switch during scan and saves only to Woolx',async()=>{
 let release;const pending=new Promise(r=>release=r);const calls=[];
 const {dom,errors,w,d}=open('?site=woolx&view=Pages',async(url)=>{calls.push(url);await pending;return {ok:true,json:async()=>({site:'woolx',checkedAt:new Date().toISOString(),status:200,checks:[{category:'SEO',id:'test',title:'Fixture',state:'pass',evidence:'Woolx',fix:''}],metrics:{}})}});
 try{
  d.querySelector('[data-scan="0"]').click();
  assert.equal(d.getElementById('storeSelector').disabled,true);assert.deepEqual(calls,['/api/scan?site=woolx&path=%2F']);
  release();await new Promise(r=>setTimeout(r,50));
  assert.equal(d.getElementById('storeSelector').disabled,false);
  assert.equal(JSON.parse(w.localStorage.getItem(woolxKey)).results['/'].site,'woolx');
  assert.deepEqual(JSON.parse(w.localStorage.getItem(hanksKey)).results,{});
  assert.deepEqual(errors,[]);
 }finally{dom.window.close()}
});
