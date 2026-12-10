'use strict';
// 真实 API 冒烟（不进入 CI）：验证循环熔断不会误杀真实模型的多步/并行工具调用。
// 用法：MOX_API_KEY=... node scripts/live_loop_guard_check.js public/assets/index-<hash>.js
const fs = require('fs'), vm = require('vm');
const JS_PATH = process.argv[2], BUNDLE = fs.readFileSync(JS_PATH, 'utf8');
const KEY = process.env.MOX_API_KEY;
if (!KEY) { console.log(JSON.stringify({fatal:'MOX_API_KEY missing'})); process.exit(2); }
function noop(){}
const storage={getItem:()=>null,setItem:noop,removeItem:noop,clear:noop,key:()=>null,length:0};
const documentMock={getElementById:()=>null,querySelector:()=>null,querySelectorAll:()=>[],createElement:()=>({style:{},append(){},addEventListener:noop,remove(){}}),addEventListener:noop,documentElement:{dataset:{},style:{}},body:{append(){}},visibilityState:'visible'};
const windowMock={addEventListener:noop,removeEventListener:noop,location:{href:'https://agent.stickland.top/',origin:'https://agent.stickland.top',reload:noop},localStorage:storage,sessionStorage:storage,matchMedia:()=>({matches:false,addEventListener:noop}),navigator:{storage:{},sendBeacon:()=>true,userAgent:'node'},crypto:require('crypto').webcrypto,performance:{getEntriesByType:()=>[],now:()=>Date.now()},requestAnimationFrame:()=>0,fetch:()=>Promise.reject(new Error('x')),indexedDB:{open:()=>({onsuccess:null,onerror:null,onupgradeneeded:null})},__piTiktoken:null,MutationObserver:class{observe(){}disconnect(){}takeRecords(){return[]}},ResizeObserver:class{observe(){}unobserve(){}disconnect(){}}};
class ET{} ET.prototype.addEventListener=function(){};ET.prototype.removeEventListener=function(){};ET.prototype.dispatchEvent=function(){return true;};
windowMock.document=documentMock;
const sandbox={console,JSON,Math,Date,Object,Array,String,Number,Boolean,Set,Map,WeakMap,WeakSet,Promise,RegExp,Error,TypeError,RangeError,Symbol,Uint8Array,Uint16Array,Int32Array,ArrayBuffer,DataView,TextEncoder,TextDecoder,structuredClone,parseInt,parseFloat,isNaN,isFinite,encodeURIComponent,decodeURIComponent,URL,URLSearchParams,AbortController,AbortSignal,btoa,atob,setTimeout,clearTimeout,setInterval:()=>0,clearInterval:noop,requestAnimationFrame:()=>0,cancelAnimationFrame:noop,fetch:windowMock.fetch,window:windowMock,document:documentMock,navigator:windowMock.navigator,location:windowMock.location,localStorage:storage,sessionStorage:storage,indexedDB:windowMock.indexedDB,crypto:windowMock.crypto,performance:windowMock.performance,matchMedia:windowMock.matchMedia,MutationObserver:windowMock.MutationObserver,ResizeObserver:windowMock.ResizeObserver,Event:class{constructor(t){this.type=t;}},CustomEvent:class extends Event{},EventTarget:ET,Node:class{},Element:class{},HTMLElement:class{},HTMLButtonElement:class{},addEventListener:noop,removeEventListener:noop,Headers:class{constructor(h){this._h=h||{};}get(k){return this._h[k]||null;}}};
const fetchBridge={impl:()=>Promise.reject(new Error('x'))};sandbox.__fetchBridge=fetchBridge;
let proxyRequests=0;
sandbox.fetch=function(){return fetchBridge.impl.apply(null,arguments);};windowMock.fetch=sandbox.fetch;sandbox.self=sandbox;
vm.createContext(sandbox);
const wrapped='(function(){\n'+BUNDLE+'\n;globalThis.__T={Um:typeof Um!=="undefined"?Um:null,Eg:typeof Eg!=="undefined"?Eg:null,Je:typeof Je!=="undefined"?Je:null,Hi:typeof Hi!=="undefined"?Hi:null};\n})();';
try{vm.runInContext(wrapped,sandbox,{timeout:30000});}catch(e){console.log(JSON.stringify({fatal:'vm: '+(e&&e.stack||e)}));process.exit(3);}
const T=sandbox.__T;sandbox.window.__piLive=null;
vm.runInContext('window.__piRetryCfg={max:1,base:1000,factor:1,cap:1000,jitter:0,ceiling:1000};',sandbox);

const VFS={
  '/workspace/step1.txt':'next: /workspace/step2.txt',
  '/workspace/step2.txt':'next: /workspace/step3.txt',
  '/workspace/step3.txt':'ANSWER=triangle-7319',
  '/workspace/a.txt':'alpha',
  '/workspace/b.txt':'beta',
};
function tools(){
  return [
    {name:'read',description:'Read a file from the workspace.',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']},async execute(id,args){
      const p=String(args&&args.path||''); if(!(p in VFS)) throw new Error('ENOENT '+p); return T.Je(VFS[p]);
    }},
  ];
}
function cfg(){return {format:'openai',baseUrl:'https://jpn.cdn.moxuna.com/v1',model:'deepseek-flash',apiKey:KEY,tools:'native',maxTokens:4096,contextWindow:65536,temperature:0,providerId:'mox',rpm:{},streamMode:'native'};}
fetchBridge.impl=(url,init)=>{
  if(String(url)!=='/api/proxy') return globalThis.fetch(url,init);
  proxyRequests++;
  const p=JSON.parse(init.body);
  const headers=Object.assign({},p.headers||{},{'User-Agent':'curl/8.5.0'});
  return globalThis.fetch(p.url,{method:'POST',headers,body:JSON.stringify(p.body),signal:init.signal});
};
async function run(prompt,label,timeout=90000){
  const events=[];
  const agent=new T.Um({initialState:{messages:[{role:'system',content:'You are a careful coding agent. Use the read tool when needed. When the user asks for a final answer, answer only after you have the information.',timestamp:1},{role:'user',content:prompt,timestamp:2}],tools:tools(),model:T.Hi(cfg()),thinkingLevel:'off'},streamFn:T.Eg(()=>cfg()),toolExecution:'sequential'});
  agent.subscribe(e=>events.push(e));
  proxyRequests=0;
  const t0=Date.now(); let error=null;
  try{await Promise.race([agent.prompt('go'),new Promise((_,rej)=>setTimeout(()=>rej(new Error('timeout')),timeout))]);}catch(e){error=String(e&&e.message||e);}
  const ends=events.filter(e=>e.type==='tool_execution_end');
  const blocked=ends.filter(e=>{const t=e.result&&e.result.content&&e.result.content[0]&&e.result.content[0].text||'';return /检测到循环/.test(t);});
  const last=events.filter(e=>e.type==='message_end').slice(-1)[0];
  const finalText=last&&last.message&&Array.isArray(last.message.content)?last.message.content.filter(c=>c.type==='text').map(c=>c.text).join(''):'';
  const toolNames=events.filter(e=>e.type==='tool_execution_start').map(e=>e.toolName);
  const usage=events.filter(e=>e.type==='message_end'&&e.message&&e.message.usage).map(e=>e.message.usage).slice(-1)[0]||null;
  return {label,elapsed:Date.now()-t0,error,requests:proxyRequests,exec:ends.length,blocked:blocked.length,blockedTerminate:blocked.filter(e=>e.result&&e.result.terminate===true).length,toolNames,agentEnd:events.filter(e=>e.type==='agent_end').length,finalText:finalText.slice(0,1200),usage,stats:sandbox.window.__piLoopGuardStats||null};
}
(async()=>{
  const out=[];
  out.push(await run('Read /workspace/step1.txt. It contains a pointer to the next file. Follow the pointer two more times, then report the final ANSWER exactly as it appears. Do not guess.','sequential-3-reads'));
  out.push(await run('Read /workspace/a.txt and /workspace/b.txt, then report both contents.','parallel-2-reads'));
  console.log(JSON.stringify({out},null,2));
  process.exit(0);
})();
