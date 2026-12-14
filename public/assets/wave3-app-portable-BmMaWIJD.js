function Z(a){let e="";for(const t of a){const r=e===""?/^[A-Za-z_$]$/.test(t):/^[A-Za-z0-9_$]$/.test(t);e+=r?t:"_"}return e===""?"_":e}function re(a){if(typeof a!="object"||a===null)return!1;const e=a.type;return e==="call"||e==="output"||e==="done"||e==="crash"||e==="started"||e==="idle"}const se=3e5,ne=/^[A-Za-z_$][A-Za-z0-9_$]*$/,oe=new Set(["tools","ALL_TOOLS","console","text","image","exit","globalThis","store","load"]);function z(a){return a instanceof Error?a.message:String(a)}function M(a){const e={};for(const[t,r]of Object.entries(a??{})){const s=JSON.stringify(r);s!==void 0&&(e[t]=s)}return e}class O extends Error{}function D(a,e){try{return JSON.parse(a)}catch{throw new O(`${e} is not valid JSON`)}}function ie(a){const e=D(a,"store writes");if(!Array.isArray(e))throw new O("store writes are not an array");const t={set:{},delete:[]};for(const r of e){if(!Array.isArray(r)||typeof r[0]!="string"||(r.length===2?typeof r[1]!="string":r.length!==1))throw new O("store writes contain a malformed entry");const[s,n]=r;n===void 0?t.delete.push(s):t.set[s]=D(n,`store value for ${JSON.stringify(s)}`)}return t}function ae(a){const e=D(a,"script error");if(typeof e!="object"||e===null)throw new O("script error is not an object");const{name:t,message:r,stack:s}=e;if(typeof r!="string"||t!==void 0&&typeof t!="string"||s!==void 0&&typeof s!="string")throw new O("script error is malformed");return{kind:"script",name:t,message:r,stack:s}}function $(a){const e=new Set,t=new Set;for(const r of a){const s=r.name.split(".");if(s.length>2||!s.every(n=>ne.test(n))||oe.has(s[0]))throw new Error(`Invalid global name "${r.name}"`);if(e.has(r.name))throw new Error(`Global "${r.name}" is already registered`);s.length===2&&t.add(s[0]),e.add(r.name)}for(const r of t)if(e.has(r))throw new Error(`Global "${r}" conflicts with the namespace "${r}"`)}class W{promise;resolveResult;channel;unsent=[];executors;control;delivered=new Set;signal;timer;output=[];calls=[];pending=new Map;finished=!1;constructor(e){if(this.promise=new Promise(s=>{this.resolveResult=s}),this.executors=e.executors,this.control=e.control,this.signal=e.signal,Number.isFinite(e.timeoutMs)&&(this.timer=setTimeout(()=>{this.finish({kind:"timeout",message:`Execution timed out after ${e.timeoutMs} ms`})},e.timeoutMs)),e.signal&&(e.signal.aborted?this.onAbort():e.signal.addEventListener("abort",this.onAbort,{once:!0})),this.finished)return;const t={code:e.code,tools:e.tools.map(s=>({name:s.name,jsName:s.jsName??Z(s.name),description:s.description??""})),globals:e.globals.map(s=>({name:s.name,spread:s.spread===!0})),memoryLimitBytes:e.memoryLimitBytes,store:e.store,...e.deterministic?{deterministic:e.deterministic}:{}},r={message:s=>this.receive(s),failure:s=>this.finish(s)};new Promise(s=>s(e.launch(t,r))).then(s=>{if(this.finished){s.stop().catch(()=>{});return}this.channel=s;for(const n of this.unsent.splice(0))s.post(n)},s=>{this.finish({kind:"sandbox",message:z(s)})})}deliver(e,t,r,s){if(this.finished)return;if(!Number.isFinite(t))throw new Error(`The clock value of result ${e} is not a finite number`);if(!Number.isInteger(e)||e<1||this.delivered.has(e))throw new Error(`Result number ${e} is not a positive integer used once`);const n=this.pending.get(r);if(n===void 0)throw new Error(`Call ${r} is not waiting for a result`);if(!s.ok&&s.properties!==void 0){const{properties:l}=s;if(typeof l!="object"||l===null||Array.isArray(l))throw new Error(`The properties of result ${e} are not an object`)}const o=s.ok?s.value===void 0?void 0:JSON.stringify(s.value):s.message,i=!s.ok&&s.properties!==void 0?JSON.stringify(s.properties):void 0;this.delivered.add(e),this.pending.delete(r),n.record&&(n.record.status=s.ok?"ok":"error",n.record.durationMs=performance.now()-n.startedAt),this.post({type:"result",id:r,ok:s.ok,payload:o,seq:e,now:t,...i===void 0?{}:{properties:i}})}abort(e){return this.finish({kind:"aborted",message:e}),this.promise}onAbort=()=>{const e=this.signal?.reason;this.finish({kind:"aborted",message:e instanceof Error?e.message:"Execution aborted"})};post(e){this.channel?this.channel.post(e):this.unsent.push(e)}receive(e){try{this.handleMessage(e)}catch(t){this.finish({kind:"sandbox",message:t instanceof O?`Sandbox bridge broken: ${t.message}. The script may have modified built-ins such as a prototype's toJSON.`:`Sandbox host failed: ${z(t)}`})}}handleMessage(e){if(!this.finished){if(!re(e))throw new O("unknown message from the worker");switch(e.type){case"output":this.output.push(e.item);break;case"call":if(this.pending.has(e.id))throw new O(`duplicate call id ${e.id}`);this.control?this.forwardCall(e,this.control):this.handleCall(e);break;case"started":this.control?.onStarted?.(e.fingerprint);break;case"idle":this.control?.onIdle?.(e.seq,e.issued);break;case"done":this.handleDone(e);break;case"crash":this.finish({kind:"sandbox",message:e.message});break}}}handleDone(e){if(!e.ok){this.finish(ae(e.error),void 0,void 0,e.during);return}const t=e.value===void 0?void 0:D(e.value,"return value");this.finish(void 0,t,ie(e.writes),e.during)}forwardCall(e,t){const{id:r,name:s,target:n}=e,o=e.args===void 0?void 0:D(e.args,"call arguments"),i=n==="tool"?{name:s,status:"cancelled",durationMs:0}:void 0;i&&this.calls.push(i),this.pending.set(r,{record:i,startedAt:performance.now(),controller:new AbortController}),t.onCall({id:r,target:n,name:s,args:o})}async handleCall(e){const{id:t,name:r}=e,s=e.target==="tool",n=s?{name:r,status:"cancelled",durationMs:0}:void 0;n&&this.calls.push(n);const o={record:n,startedAt:performance.now(),controller:new AbortController};this.pending.set(t,o);let i,l;try{const u=(s?this.executors.tools:this.executors.globals).get(r);if(!u)throw new Error(`Unknown ${s?"tool":"global"} "${r}"`);const c=e.args===void 0?void 0:JSON.parse(e.args),d=await u.execute(c,{signal:o.controller.signal});l={type:"result",id:t,ok:!0,payload:d===void 0?void 0:JSON.stringify(d)},i="ok"}catch(u){l={type:"result",id:t,ok:!1,payload:z(u)},i="error"}this.pending.delete(t)&&(n&&(n.status=i,n.durationMs=performance.now()-o.startedAt),this.post(l))}finish(e,t,r,s){if(this.finished)return;this.finished=!0,clearTimeout(this.timer),this.signal?.removeEventListener("abort",this.onAbort);const n=performance.now();for(const l of this.pending.values())l.record&&(l.record.durationMs=n-l.startedAt),l.controller.abort();this.pending.clear(),this.unsent=[];const o=s===void 0?{}:{during:{seq:s.seq,issued:s.issued}},i=e?{ok:!1,error:e,output:this.output,calls:this.calls,...o}:{ok:!0,value:t,output:this.output,calls:this.calls,storeWrites:r??{set:{},delete:[]},...o};if(!this.channel){this.resolveResult(i);return}this.channel.stop().catch(()=>{}).then(()=>this.resolveResult(i))}}class le{toolsByName=new Map;globalsByName=new Map;timeoutMs;memoryLimitBytes;launch;running=new Set;closed=!1;constructor(e,t){this.timeoutMs=e.timeoutMs??se,this.memoryLimitBytes=e.memoryLimitBytes,this.launch=t;for(const r of e.tools??[])this.registerTool(r);$(e.globals??[]);for(const r of e.globals??[])this.globalsByName.set(r.name,r)}registerTool(e){if(this.toolsByName.has(e.name))throw new Error(`Tool "${e.name}" is already registered`);this.toolsByName.set(e.name,e)}unregisterTool(e){return this.toolsByName.delete(e)}get tools(){return[...this.toolsByName.values()]}get globals(){return[...this.globalsByName.values()]}execute(e,t={}){if(this.closed)return Promise.reject(new Error("Sandbox is closed"));const r=new Map(this.toolsByName),s=new W({code:e,tools:[...r.values()],globals:[...this.globalsByName.values()],executors:{tools:r,globals:this.globalsByName},timeoutMs:t.timeoutMs??this.timeoutMs,signal:t.signal,memoryLimitBytes:this.memoryLimitBytes,store:M(t.store),launch:this.launch});return this.running.add(s),s.promise.finally(()=>this.running.delete(s))}start(e,t){if(this.closed)throw new Error("Sandbox is closed");if(!Number.isFinite(t.startedAt)||t.startedAt<0)throw new Error("startedAt must be a non-negative number of milliseconds since the epoch");if(!Number.isInteger(t.seed)||t.seed<0||t.seed>4294967295)throw new Error("seed must be a 32-bit unsigned integer");const r=t.tools??[];if(new Set(r.map(l=>l.name)).size!==r.length)throw new Error("Tool names must be unique");const s=r.map(l=>l.jsName??Z(l.name));if(new Set(s).size!==r.length)throw new Error("Tool script names must be unique");const n=t.globals??[];$(n);const o=new W({code:e,tools:r,globals:n,executors:{tools:new Map,globals:new Map},timeoutMs:t.timeoutMs??Number.POSITIVE_INFINITY,signal:t.signal,memoryLimitBytes:this.memoryLimitBytes,store:M(t.store),deterministic:{startedAt:t.startedAt,seed:t.seed},control:{onStarted:t.onStarted,onCall:t.onCall,onIdle:t.onIdle},launch:this.launch});return this.running.add(o),{result:o.promise.finally(()=>this.running.delete(o)),deliver:(l,u,c,d)=>o.deliver(l,u,c,d),get finished(){return o.finished}}}async close(){this.closed=!0,await Promise.all([...this.running].map(e=>e.abort("Sandbox closed")))}}function ce(a){return{clock_time_get(o,i,l){const u=a(),c=new DataView(u.buffer);if(o===0||o===1){const d=BigInt(Date.now())*1000000n;return c.setBigUint64(l,d,!0),0}return 52},fd_write(o,i,l,u){const c=a(),d=new DataView(c.buffer),m=new Uint8Array(c.buffer);let _=0;if(o!==1&&o!==2)return 8;for(let h=0;h<l;h++){const w=d.getUint32(i+h*8,!0),P=d.getUint32(i+h*8+4,!0),E=m.slice(w,w+P),y=new TextDecoder().decode(E);o===1?typeof process<"u"&&process.stdout?process.stdout.write(y):console.log(y):typeof process<"u"&&process.stderr?process.stderr.write(y):console.error(y),_+=P}return d.setUint32(u,_,!0),0},fd_close(o){return 52},fd_fdstat_get(o,i){const l=a(),u=new DataView(l.buffer);return o===1||o===2?(u.setUint8(i,2),u.setUint16(i+2,0,!0),u.setBigUint64(i+8,0n,!0),u.setBigUint64(i+16,0n,!0),0):8},fd_seek(o,i,l,u){return 52},random_get(o,i){const l=a(),u=new Uint8Array(l.buffer,o,i);if(typeof crypto<"u"&&crypto.getRandomValues)crypto.getRandomValues(u);else for(let c=0;c<i;c++)u[c]=Math.floor(Math.random()*256);return 0}}}const ue=new TextDecoder;function de(a,e){const t=new Uint8Array(a.buffer);let r=e;for(;t[r]!==0;)r++;if(r===e)return{};const s=ue.decode(t.slice(e,r)),n={};for(const o of s.split(`
`)){const i=o.indexOf("=");i>0&&(n[o.slice(0,i)]=o.slice(i+1))}return n}function fe(a,e){const t=`qjs_ext_${a.name.replace(/-/g,"_")}_versions`,r=a.instance.exports[t];if(typeof r!="function")return;const s=r();if(s!==0)return de(e,s)}function N(a,e){let t=0,r=0;for(;e.value<a.length;){const s=a[e.value++];if(t|=(s&127)<<r,!(s&128))break;r+=7}return t}function pe(a){const e=WebAssembly.Module.customSections(a,"dylink.0");if(e.length===0)return null;const t=new Uint8Array(e[0]),r={value:0},s={memorySize:0,memoryAlignment:0,tableSize:0,tableAlignment:0,needed:[]};for(;r.value<t.length;){const n=N(t,r),o=N(t,r),i=r.value+o;if(n===1)s.memorySize=N(t,r),s.memoryAlignment=N(t,r),s.tableSize=N(t,r),s.tableAlignment=N(t,r);else if(n===2){const l=N(t,r);for(let u=0;u<l;u++){const c=N(t,r),d=new TextDecoder().decode(t.slice(r.value,r.value+c));r.value+=c,s.needed.push(d)}}r.value=i}return s}async function Y(a,e,t,r,s,n){let o;a.wasm instanceof WebAssembly.Module?o=a.wasm:o=await WebAssembly.compile(a.wasm);const i=pe(o);if(!i)throw new Error(`Extension "${a.name}" is not a WASM shared library (missing dylink.0 section)`);const l=e.memory,u=e.__indirect_function_table,c=e.__stack_pointer,d=e.malloc;if(!l)throw new Error("Main module does not export memory");if(!u)throw new Error("Main module does not export __indirect_function_table");if(!d)throw new Error("Main module does not export malloc");let m,_;if(n)m=n.memoryBase,_=n.tableBase;else if(i.memorySize>0){if(m=d(i.memorySize),m===0)throw new Error(`Failed to allocate ${i.memorySize} bytes for extension "${a.name}"`);new Uint8Array(l.buffer,m,i.memorySize).fill(0)}else m=0;n?(_=n.tableBase,_+i.tableSize>u.length&&u.grow(_+i.tableSize-u.length)):(_=u.length,i.tableSize>0&&u.grow(i.tableSize));const h=WebAssembly.Module.imports(o),w={env:{},"GOT.mem":{},"GOT.func":{}};if(h.some(p=>p.module==="wasi_snapshot_preview1")){const p=a.wasi&&s?a.wasi(s):void 0;w.wasi_snapshot_preview1={...t,...p,...r}}const E=new Set(WebAssembly.Module.exports(o).filter(p=>p.kind==="function").map(p=>p.name)),y=new Set;for(const p of h)if(p.module==="env"){if(p.name==="memory"&&p.kind==="memory")w.env.memory=l;else if(p.name==="__indirect_function_table"&&p.kind==="table")w.env.__indirect_function_table=u;else if(p.name==="__memory_base"&&p.kind==="global")w.env.__memory_base=new WebAssembly.Global({value:"i32",mutable:!1},m);else if(p.name==="__table_base"&&p.kind==="global")w.env.__table_base=new WebAssembly.Global({value:"i32",mutable:!1},_);else if(p.name==="__stack_pointer"&&p.kind==="global")w.env.__stack_pointer=c;else if(p.kind==="function"){const v=e[p.name];v&&typeof v=="function"?w.env[p.name]=v:(y.add(p.name),w.env[p.name]=()=>{throw new Error(`Extension "${a.name}" called unresolved symbol: env.${p.name}`)})}else if(p.kind==="global"){const v=e[p.name];v instanceof WebAssembly.Global?w.env[p.name]=v:w.env[p.name]=new WebAssembly.Global({value:"i32",mutable:!0},0)}}else if(p.module==="GOT.mem"&&p.kind==="global")w["GOT.mem"][p.name]=new WebAssembly.Global({value:"i32",mutable:!0},0);else if(p.module==="GOT.func"&&p.kind==="global"){const v=e[p.name];if(v&&typeof v=="function"){const I=u.length;u.grow(1),u.set(I,v),w["GOT.func"][p.name]=new WebAssembly.Global({value:"i32",mutable:!0},I)}else w["GOT.func"][p.name]=new WebAssembly.Global({value:"i32",mutable:!0},0)}const g=[...y].filter(p=>E.has(p)),x={};for(const p of g){const v={target:null};x[p]=v,w.env[p]=(...I)=>{if(!v.target)throw new Error(`Extension "${a.name}" called unresolved symbol during init: env.${p}`);return v.target(...I)}}const j=await WebAssembly.instantiate(o,w),b=j.exports;for(const p of g){const v=b[p];typeof v=="function"&&(x[p].target=v)}typeof b.__wasm_apply_data_relocs=="function"&&b.__wasm_apply_data_relocs(),typeof b.__wasm_call_ctors=="function"&&b.__wasm_call_ctors();const q=a.initFn??`qjs_ext_${a.name.replace(/-/g,"_")}_init`,S={name:a.name,module:o,instance:j,dylink:i,memoryBase:m,tableBase:_,initFn:q};return S.versions=fe(S,l),S}function he(a,e){const t=a.instance.exports[a.initFn];if(typeof t!="function")throw new Error(`Extension "${a.name}" does not export init function "${a.initFn}"`);const r=e.qjs_get_context_ptr(),s=e.qjs_get_runtime_ptr(),n=t(r,s);if(n!==0)throw new Error(`Extension "${a.name}" init function returned error code ${n}`)}async function me(a,e,t,r,s,n){const o=[];for(const i of e){const l=a.find(c=>c.name===i.name);if(!l)throw new Error(`Extension "${i.name}" required by snapshot but not provided`);const u=await Y(l,t,r,s,n,{memoryBase:i.memoryBase,tableBase:i.tableBase});u.initFn=i.initFn,o.push(u)}return o}const ge="3.6.2";var A=function(a,e,t){if(e!=null){if(typeof e!="object"&&typeof e!="function")throw new TypeError("Object expected.");var r,s;if(t){if(!Symbol.asyncDispose)throw new TypeError("Symbol.asyncDispose is not defined.");r=e[Symbol.asyncDispose]}if(r===void 0){if(!Symbol.dispose)throw new TypeError("Symbol.dispose is not defined.");r=e[Symbol.dispose],t&&(s=r)}if(typeof r!="function")throw new TypeError("Object not disposable.");s&&(r=function(){try{s.call(this)}catch(n){return Promise.reject(n)}}),a.stack.push({value:e,dispose:r,async:t})}else t&&a.stack.push({async:!0});return e},T=function(a){return function(e){function t(o){e.error=e.hasError?new a(o,e.error,"An error was suppressed during disposal."):o,e.hasError=!0}var r,s=0;function n(){for(;r=e.stack.pop();)try{if(!r.async&&s===1)return s=0,e.stack.push(r),Promise.resolve().then(n);if(r.dispose){var o=r.dispose.call(r.value);if(r.async)return s|=2,Promise.resolve(o).then(n,function(i){return t(i),n()})}else s|=1}catch(i){t(i)}if(s===1)return e.hasError?Promise.reject(e.error):Promise.resolve();if(e.hasError)throw e.error}return n()}}(typeof SuppressedError=="function"?SuppressedError:function(a,e,t){var r=new Error(t);return r.name="SuppressedError",r.error=a,r.suppressed=e,r});const F=512*1024,_e={ALL:4294967295},L=1363825491,H=2,R=24;class k{exports;module;instance;encoder=new TextEncoder;decoder=new TextDecoder;disposed=!1;hostCallbacks=new Map;nextInternalId=1;interruptHandler=null;unhandledRejectionHandler=null;moduleNormalizeHandler=null;moduleLoadHandler=null;timezoneOffsetHandler=null;_global=null;_versions=null;_undefined=null;_null=null;_true=null;_false=null;_ownedHandles=new Set;_activeScope=null;loadedExtensions=[];constructor(e){this.module=e,this.instance=null,this.exports=null}setInstance(e){this.instance=e,this.exports=e.exports}get versions(){if(this.assertNotDisposed(),!this._versions){const e={"quickjs-wasi":ge,quickjs:this.readCString(this.exports.qjs_get_quickjs_version())};for(const t of this.loadedExtensions)t.versions&&Object.assign(e,t.versions);this._versions=e}return this._versions}get global(){return this._global||(this._global=new f(this,this.exports.qjs_get_global(),!0)),this._global}get undefined(){return this._undefined||(this._undefined=new f(this,this.exports.qjs_get_undefined(),!0)),this._undefined}get null(){return this._null||(this._null=new f(this,this.exports.qjs_get_null(),!0)),this._null}get true(){return this._true||(this._true=new f(this,this.exports.qjs_get_true(),!0)),this._true}get false(){return this._false||(this._false=new f(this,this.exports.qjs_get_false(),!0)),this._false}static async create(e){const t=k.normalizeOptions(e),r=await k.resolveModule(t.wasm),s=new k(r),{instance:n,wasiBuiltins:o,wasiUserOverrides:i,memoryProxy:l}=await k.instantiate(r,s,t.wasi);if(s.setInstance(n),s.exports._initialize(),(t.intrinsics!==void 0?s.exports.qjs_init2(t.intrinsics):s.exports.qjs_init())!==0)throw new Error("Failed to initialize QuickJS runtime");if(t.extensions){const c=n.exports;for(const d of t.extensions){const m=await Y(d,c,o,i,l);s.loadedExtensions.push(m),he(m,c)}}return k.applyLimits(s,t),s}static async restore(e,t){const r=k.normalizeOptions(t),s=await k.resolveModule(r.wasm),n=new k(s),{instance:o,wasiBuiltins:i,wasiUserOverrides:l,memoryProxy:u}=await k.instantiate(s,n,r.wasi);n.setInstance(o);const c=o.exports,d=n.exports.memory,m=d.buffer.byteLength/65536,_=Math.ceil(e.memory.byteLength/65536);if(_>m&&d.grow(_-m),e.extensions.length>0){const w=r.extensions??[];n.loadedExtensions=await me(w,e.extensions,c,i,l,u)}return new Uint8Array(d.buffer).set(e.memory),n.exports.qjs_set_runtime_and_context(e.runtimePtr,e.contextPtr),n.exports.__stack_pointer.value=e.stackPointer,k.applyLimits(n,r),n}static serializeSnapshot(e){const t=new TextEncoder;let r=4;const s=[],n=[];for(const d of e.extensions){const m=t.encode(d.name),_=t.encode(d.initFn);s.push(m),n.push(_),r+=4+m.length+4+4+4+_.length}const o=R+r+e.memory.byteLength,i=new ArrayBuffer(o),l=new DataView(i),u=new Uint8Array(i);l.setUint32(0,L,!1),l.setUint8(4,H),l.setUint32(8,e.memory.byteLength,!0),l.setUint32(12,e.stackPointer,!0),l.setUint32(16,e.runtimePtr,!0),l.setUint32(20,e.contextPtr,!0);let c=R;l.setUint32(c,e.extensions.length,!0),c+=4;for(let d=0;d<e.extensions.length;d++){const m=e.extensions[d],_=s[d],h=n[d];l.setUint32(c,_.length,!0),c+=4,u.set(_,c),c+=_.length,l.setUint32(c,m.memoryBase,!0),c+=4,l.setUint32(c,m.tableBase,!0),c+=4,l.setUint32(c,h.length,!0),c+=4,u.set(h,c),c+=h.length}return u.set(e.memory,c),u}static deserializeSnapshot(e){if(e.length<R)throw new Error("Invalid snapshot: too small");const t=new DataView(e.buffer,e.byteOffset,e.byteLength),r=t.getUint32(0,!1);if(r!==L)throw new Error(`Invalid snapshot: bad magic (expected 0x${L.toString(16)}, got 0x${r.toString(16)})`);const s=t.getUint8(4);if(s!==H&&s!==1)throw new Error(`Unsupported snapshot version: ${s} (expected ${H})`);const n=t.getUint32(8,!0),o=t.getUint32(12,!0),i=t.getUint32(16,!0),l=t.getUint32(20,!0);let u=[],c=R;if(s>=2){const _=t.getUint32(24,!0);let h=28;const w=new TextDecoder;for(let P=0;P<_;P++){const E=t.getUint32(h,!0);h+=4;const y=w.decode(e.slice(h,h+E));h+=E;const g=t.getUint32(h,!0);h+=4;const x=t.getUint32(h,!0);h+=4;const j=t.getUint32(h,!0);h+=4;const b=w.decode(e.slice(h,h+j));h+=j,u.push({name:y,memoryBase:g,tableBase:x,initFn:b})}c=h}const d=c+n;if(e.length<d)throw new Error(`Invalid snapshot: expected ${d} bytes, got ${e.length}`);return{memory:e.slice(c,c+n),stackPointer:o,runtimePtr:i,contextPtr:l,extensions:u}}static normalizeOptions(e){if(!e)return{wasm:void 0};if(e instanceof WebAssembly.Module)return{wasm:e};if(typeof e=="object"&&("wasm"in e||"wasi"in e||"memoryLimit"in e||"maxStackSize"in e||"interruptHandler"in e||"onUnhandledRejection"in e||"moduleLoader"in e||"intrinsics"in e||"extensions"in e||"timezoneOffset"in e)){const t=e;if(t.maxStackSize!==void 0&&(!Number.isInteger(t.maxStackSize)||t.maxStackSize<0||t.maxStackSize>F))throw new RangeError(`maxStackSize must be an integer between 0 and ${F}`);return t}return{wasm:e}}static applyLimits(e,t){t.memoryLimit!==void 0&&e.exports.qjs_set_memory_limit(t.memoryLimit),t.maxStackSize!==void 0&&e.exports.qjs_set_max_stack_size(t.maxStackSize),t.interruptHandler&&(e.interruptHandler=t.interruptHandler,e.exports.qjs_set_interrupt_handler(1)),t.onUnhandledRejection&&(e.unhandledRejectionHandler=t.onUnhandledRejection,e.exports.qjs_set_promise_rejection_handler(1)),t.moduleLoader&&(e.moduleLoadHandler=t.moduleLoader.load,e.moduleNormalizeHandler=t.moduleLoader.normalize??null,e.exports.qjs_set_module_loader(1));const r=t.timezoneOffset;if(typeof r=="function")e.timezoneOffsetHandler=s=>-r(s)*60;else if(typeof r=="number"){const s=-r*60;e.timezoneOffsetHandler=()=>s}else e.timezoneOffsetHandler=s=>-new Date(s*1e3).getTimezoneOffset()*60}static async resolveModule(e){if(e instanceof WebAssembly.Module)return e;if(e)return WebAssembly.compile(e);throw new TypeError("QuickJS: `wasm` option is required. Provide WASM bytes or a compiled `WebAssembly.Module`. The binary is shipped at `quickjs-wasi/quickjs.wasm` and can be loaded via your environment's preferred mechanism (e.g. `fetch()`, `node:fs/promises`, or a bundler import like Vite's `?url`).")}static async instantiate(e,t,r){let s=null;const n=new Proxy({},{get(y,g){return s[g]}}),o=ce(()=>s),i=r?r(n):void 0,l={...o,...i},u=(y,g,x,j,b)=>t.handleHostCall(y,g,x,j,b),c=()=>t.interruptHandler&&t.interruptHandler()?1:0,d=(y,g,x)=>{if(!t.unhandledRejectionHandler){t.exports.qjs_free_value(y),t.exports.qjs_free_value(g);return}const j=new f(t,y),b=new f(t,g);try{t.unhandledRejectionHandler(j,b,x!==0)}finally{j.dispose(),b.dispose()}},m=y=>{const g=t.newError(y instanceof Error?y:String(y));t.exports.qjs_throw(g.ptr),g.dispose()},_=(y,g)=>{if(typeof y=="string")return y;const x=y!==null&&typeof y=="object"&&typeof y.then=="function"?"a Promise":`type ${typeof y}`;throw new TypeError(`moduleLoader.${g} must synchronously return a string (got ${x}). Async module loading is not supported. Pre-fetch module sources instead (see the "ES Modules" section of the quickjs-wasi README).`)},h=(y,g)=>{if(!t.moduleNormalizeHandler){const b=t.readCString(g);return t.writeString(b).ptr}const x=t.readCString(y),j=t.readCString(g);try{const b=_(t.moduleNormalizeHandler(x,j),"normalize");return t.writeString(b).ptr}catch(b){return m(b),0}},w=(y,g)=>{if(!t.moduleLoadHandler)return 0;const x=t.readCString(y);try{const j=_(t.moduleLoadHandler(x),"load"),{ptr:b,len:q}=t.writeString(j);return new Uint32Array(t.exports.memory.buffer,g,1)[0]=q,b}catch(j){return m(j),0}},P=(y,g)=>{const x=Number(BigInt(y)<<32n|BigInt(g>>>0));return t.timezoneOffsetHandler?t.timezoneOffsetHandler(x):0},E=await WebAssembly.instantiate(e,{env:{host_call:u,host_interrupt:c,host_promise_rejection:d,host_module_normalize:h,host_module_load:w,host_get_timezone_offset:P},wasi_snapshot_preview1:l});return s=E.exports.memory,{instance:E,wasiBuiltins:o,wasiUserOverrides:i,memoryProxy:n}}handleHostCall(e,t,r,s,n){const o=this.decoder.decode(new Uint8Array(this.exports.memory.buffer,e,t)),i=this.hostCallbacks.get(o);if(!i){const c=this.newError(`Host callback "${o}" is not registered: it was unregistered, its ephemeral function handle was disposed, or it was never re-registered after a snapshot restore.`);return this.exports.qjs_throw(c.ptr),c.dispose(),0}const l=new f(this,r,!1,!0),u=[];if(s>0&&n!==0){const c=new DataView(this.exports.memory.buffer);for(let d=0;d<s;d++){const m=c.getUint32(n+d*4,!0);u.push(new f(this,m,!1,!0))}}try{const c=i.call(l,...u);return this.exports.qjs_dup_value(c.ptr)}catch(c){const d=this.newError(c instanceof Error?c:String(c));return this.exports.qjs_throw(d.ptr),d.dispose(),0}}writeString(e){const t=be(e),r=this.exports.wasm_malloc(t.length+1);if(r===0)throw new Error("wasm_malloc failed");const s=new Uint8Array(this.exports.memory.buffer);return s.set(t,r),s[r+t.length]=0,{ptr:r,len:t.length}}readCString(e){const t=new Uint8Array(this.exports.memory.buffer);let r=e;for(;t[r]!==0;)r++;return this.decoder.decode(t.slice(e,r))}throwIfException(e){if(this.exports.qjs_is_exception(e.ptr)!==0){const t=this.getException();throw e.dispose(),this._ownedHandles.add(t),new C(t)}return e}evalCode(e,t="<eval>",r=0){this.assertNotDisposed();const s=this.writeString(e),n=this.writeString(t),o=this.exports.qjs_eval(s.ptr,s.len,n.ptr,r);return this.exports.wasm_free(s.ptr),this.exports.wasm_free(n.ptr),this.throwIfException(new f(this,o))}compile(e,t="<compile>",r=0,s=0){this.assertNotDisposed();const n=this.writeString(e),o=this.writeString(t),i=this.exports.wasm_malloc(4),l=this.exports.qjs_compile(n.ptr,n.len,o.ptr,r,s,i);if(this.exports.wasm_free(n.ptr),this.exports.wasm_free(o.ptr),l===0){this.exports.wasm_free(i);const d=this.getException();throw new Error(`Compilation error: ${d.toString()}`)}const u=new Uint32Array(this.exports.memory.buffer,i,1)[0];this.exports.wasm_free(i);const c=new Uint8Array(this.exports.memory.buffer,l,u).slice();return this.exports.wasm_free(l),c}evalBytecode(e){this.assertNotDisposed();const t=this.exports.wasm_malloc(e.byteLength);new Uint8Array(this.exports.memory.buffer,t,e.byteLength).set(e);const r=this.exports.qjs_eval_bytecode(t,e.byteLength);return this.exports.wasm_free(t),this.throwIfException(new f(this,r))}executePendingJobs(){this.assertNotDisposed();let e=0;for(;this.exports.qjs_is_job_pending();){if(this.exports.qjs_execute_pending_job()<0){const r=this.getException();throw new Error(`Job execution error: ${r.toString()}`)}e++}return e}runGC(){this.assertNotDisposed(),this.exports.qjs_run_gc()}get gcThreshold(){return this.assertNotDisposed(),this.exports.qjs_get_gc_threshold()}set gcThreshold(e){this.assertNotDisposed(),this.exports.qjs_set_gc_threshold(e)}getMemoryUsage(){this.assertNotDisposed();const e=this.exports.wasm_malloc(26*8);this.exports.qjs_compute_memory_usage(e);const t=new BigInt64Array(this.exports.memory.buffer,e,26),r={mallocSize:Number(t[0]),mallocLimit:Number(t[1]),memoryUsedSize:Number(t[2]),mallocCount:Number(t[3]),memoryUsedCount:Number(t[4]),atomCount:Number(t[5]),atomSize:Number(t[6]),strCount:Number(t[7]),strSize:Number(t[8]),objCount:Number(t[9]),objSize:Number(t[10]),propCount:Number(t[11]),propSize:Number(t[12]),shapeCount:Number(t[13]),shapeSize:Number(t[14]),jsFuncCount:Number(t[15]),jsFuncSize:Number(t[16]),jsFuncCodeSize:Number(t[17]),jsFuncPc2lineCount:Number(t[18]),jsFuncPc2lineSize:Number(t[19]),cFuncCount:Number(t[20]),arrayCount:Number(t[21]),fastArrayCount:Number(t[22]),fastArrayElements:Number(t[23]),binaryObjectCount:Number(t[24]),binaryObjectSize:Number(t[25])};return this.exports.wasm_free(e),r}getGlobal(){return this.assertNotDisposed(),new f(this,this.exports.qjs_get_global())}newString(e){this.assertNotDisposed();const{ptr:t,len:r}=this.writeString(e),s=this.exports.qjs_new_string(t,r);return this.exports.wasm_free(t),new f(this,s)}newNumber(e){return this.assertNotDisposed(),new f(this,this.exports.qjs_new_number(e))}newBigInt(e){this.assertNotDisposed();const t=Number(e&0xffffffffn),r=Number(e>>32n&0xffffffffn);return new f(this,this.exports.qjs_new_big_int64(t,r))}newObject(){return this.assertNotDisposed(),new f(this,this.exports.qjs_new_object())}newArray(){return this.assertNotDisposed(),new f(this,this.exports.qjs_new_array())}newSymbolFor(e){this.assertNotDisposed();const{ptr:t,len:r}=this.writeString(e),s=new f(this,this.exports.qjs_new_symbol(t,r,1));return this.exports.wasm_free(t),s}newArrayBuffer(e){this.assertNotDisposed();const t=e instanceof ArrayBuffer?new Uint8Array(e):e,r=this.exports.wasm_malloc(t.length);if(r===0)throw new Error("wasm_malloc failed");new Uint8Array(this.exports.memory.buffer).set(t,r);const s=new f(this,this.exports.qjs_new_array_buffer(r,t.length));return this.exports.wasm_free(r),s}newUint8Array(e){this.assertNotDisposed();const t=this.exports.wasm_malloc(e.length);if(t===0)throw new Error("wasm_malloc failed");new Uint8Array(this.exports.memory.buffer).set(e,t);const r=new f(this,this.exports.qjs_new_uint8_array(t,e.length));return this.exports.wasm_free(t),r}getUndefined(){return this.assertNotDisposed(),new f(this,this.exports.qjs_get_undefined())}getNull(){return this.assertNotDisposed(),new f(this,this.exports.qjs_get_null())}getTrue(){return this.assertNotDisposed(),new f(this,this.exports.qjs_get_true())}getFalse(){return this.assertNotDisposed(),new f(this,this.exports.qjs_get_false())}newFunction(e,t){if(this.assertNotDisposed(),this.hostCallbacks.has(e))throw new Error(`Host callback with name "${e}" is already registered`);this.hostCallbacks.set(e,t);const{ptr:r,len:s}=this.writeString(e),n=this.exports.qjs_new_host_function(r,s,0);return this.exports.wasm_free(r),new f(this,n)}withScope(e){this.assertNotDisposed();const t=this._activeScope,r=new Set;this._activeScope=r;const s={escape:n=>(r.delete(n),t?.add(n),n)};try{return e(s)}finally{this._activeScope=t;for(const n of r)n.dispose()}}exportHandle(e){if(this.assertNotDisposed(),e.vm!==this)throw new Error("exportHandle: handle belongs to a different VM");if(e.disposed)throw new Error("exportHandle: handle is disposed");if(e._isBorrowed)throw new Error("exportHandle: cannot export a borrowed handle (host-callback this/argument); its box is freed when the callback returns. dup() it and export the duplicate.");return e.ptr}importHandle(e){if(this.assertNotDisposed(),!Number.isInteger(e)||e<=0||e>=this.exports.memory.buffer.byteLength)throw new Error(`importHandle: invalid token ${e}`);return new f(this,this.exports.qjs_dup_value(e))}newEphemeralFunction(e){this.assertNotDisposed();const t=`__ephemeral:${this.nextInternalId++}`;this.hostCallbacks.set(t,e);const{ptr:r,len:s}=this.writeString(t),n=this.exports.qjs_new_host_function(r,s,0);this.exports.wasm_free(r);const o=new f(this,n);return o._onDispose=()=>{this.hostCallbacks.delete(t)},o}unregisterHostCallback(e){return this.hostCallbacks.delete(e)}newInternalFunction(e,t){this.hostCallbacks.set(e,t);const{ptr:r,len:s}=this.writeString(e),n=this.exports.qjs_new_host_function(r,s,0);return this.exports.wasm_free(r),new f(this,n)}newPromise(){this.assertNotDisposed();const e=this.exports.wasm_malloc(4),t=this.exports.wasm_malloc(4),r=this.exports.qjs_new_promise(e,t),s=new DataView(this.exports.memory.buffer),n=s.getUint32(e,!0),o=s.getUint32(t,!0);this.exports.wasm_free(e),this.exports.wasm_free(t);const i=new f(this,r),l=new f(this,n),u=new f(this,o),c=this;c._ownedHandles.add(l),c._ownedHandles.add(u);let d=null;return{handle:i,get settled(){if(!d){let m;d=new Promise(w=>{m=w});const _=`__settle:${c.nextInternalId++}`,h=c.newInternalFunction(_,()=>(m(),c.hostCallbacks.delete(_),c.undefined));c.promiseThenRaw(i,h,h).dispose(),h.dispose()}return d},resolve(m){c.callFunctionRaw(l,c.undefined,m).dispose(),c._ownedHandles.delete(l),l.dispose()},reject(m){c.callFunctionRaw(u,c.undefined,m).dispose(),c._ownedHandles.delete(u),u.dispose()}}}resolvePromise(e){if(this.assertNotDisposed(),!this.exports.qjs_is_promise(e.ptr))return Promise.resolve({value:e.dup()});const t=this.exports.qjs_promise_state(e.ptr);return t===1?Promise.resolve({value:new f(this,this.exports.qjs_promise_result(e.ptr))}):t===2?Promise.resolve({error:new f(this,this.exports.qjs_promise_result(e.ptr))}):new Promise(r=>{const s=this.nextInternalId++,n=`__onFulfilled:${s}`,o=`__onRejected:${s}`,i=this.newInternalFunction(n,(...u)=>{const c=u[0]?.dup()??this.undefined;return this.hostCallbacks.delete(n),this.hostCallbacks.delete(o),r({value:c}),this.undefined}),l=this.newInternalFunction(o,(...u)=>{const c=u[0]?.dup()??this.undefined;return this.hostCallbacks.delete(n),this.hostCallbacks.delete(o),r({error:c}),this.undefined});this.promiseThenRaw(e,i,l).dispose(),i.dispose(),l.dispose()})}promiseThenRaw(e,t,r){return new f(this,this.exports.qjs_promise_then(e.ptr,t.ptr,r.ptr))}markPromiseHandled(e){this.assertNotDisposed(),this.exports.qjs_promise_mark_as_handled(e.ptr)}callFunction(e,t,...r){return this.throwIfException(this.callFunctionRaw(e,t,...r))}construct(e,...t){this.assertNotDisposed();const r=t.length;let s=0;if(r>0){s=this.exports.wasm_malloc(r*4);const o=new DataView(this.exports.memory.buffer);for(let i=0;i<r;i++)o.setUint32(s+i*4,t[i].ptr,!0)}const n=this.exports.qjs_call_constructor(e.ptr,r,s);return s&&this.exports.wasm_free(s),this.throwIfException(new f(this,n))}callFunctionRaw(e,t,...r){this.assertNotDisposed();const s=r.length;let n=0;if(s>0){n=this.exports.wasm_malloc(s*4);const i=new DataView(this.exports.memory.buffer);for(let l=0;l<s;l++)i.setUint32(n+l*4,r[l].ptr,!0)}const o=this.exports.qjs_call(e.ptr,t.ptr,s,n);return n&&this.exports.wasm_free(n),new f(this,o)}setProp(e,t,r){if(this.assertNotDisposed(),typeof t=="string"){const{ptr:s}=this.writeString(t);this.exports.qjs_set_prop_string(e.ptr,s,r.ptr),this.exports.wasm_free(s)}else this.exports.qjs_set_prop_value(e.ptr,t.ptr,r.ptr)}defineProp(e,t,r,s){this.assertNotDisposed();let n=0;if(s?.configurable&&(n|=1),s?.writable&&(n|=2),s?.enumerable&&(n|=4),typeof t=="string"){const{ptr:o}=this.writeString(t);this.exports.qjs_define_prop_string(e.ptr,o,r.ptr,n),this.exports.wasm_free(o)}else this.exports.qjs_define_prop_value(e.ptr,t.ptr,r.ptr,n)}getProp(e,t){return this.assertNotDisposed(),new f(this,this.exports.qjs_get_prop_value(e.ptr,t.ptr))}getException(){return this.assertNotDisposed(),new f(this,this.exports.qjs_get_exception())}newError(e){this.assertNotDisposed();const t=this.exports.qjs_new_error(),r=new f(this,t);if(typeof e=="string"){const s=this.newString(e);r.setProp("message",s),s.dispose()}else{const s=this.newString(e.message);if(r.setProp("message",s),s.dispose(),e.name){const n=this.newString(e.name);r.setProp("name",n),n.dispose()}if(e.stack){const n=this.newString(e.stack);r.setProp("stack",n),n.dispose()}}return r}typeof(e){this.assertNotDisposed();const t=this.exports;return t.qjs_is_undefined(e.ptr)?"undefined":t.qjs_is_null(e.ptr)?"object":t.qjs_is_bool(e.ptr)?"boolean":t.qjs_is_number(e.ptr)?"number":t.qjs_is_big_int(e.ptr)?"bigint":t.qjs_is_string(e.ptr)?"string":t.qjs_is_symbol(e.ptr)?"symbol":t.qjs_is_function(e.ptr)?"function":t.qjs_is_object(e.ptr)?"object":"unknown"}dump(e){return this.assertNotDisposed(),this._dump(e,new Map)}_dump(e,t){const r=this.exports;if(!r.qjs_is_undefined(e.ptr)){if(r.qjs_is_null(e.ptr))return null;if(r.qjs_is_bool(e.ptr))return r.qjs_get_bool(e.ptr)!==0;if(r.qjs_is_number(e.ptr))return r.qjs_get_float64(e.ptr);if(r.qjs_is_string(e.ptr))return e.toString();if(r.qjs_is_big_int(e.ptr))return e.toBigInt();if(r.qjs_is_symbol(e.ptr)){const s=r.wasm_malloc(4),n=r.qjs_get_symbol_description(e.ptr,s),i=new DataView(r.memory.buffer).getUint32(s,!0);if(r.wasm_free(s),n===1){const l=new f(this,i),u=l.toString();return l.dispose(),Symbol.for(u)}else if(n===2){new f(this,i).dispose();return}return}if(r.qjs_is_array_buffer(e.ptr))return e.toArrayBuffer();if(r.qjs_is_exception(e.ptr)){const s=this.getException(),n=s.toString();return s.dispose(),new Error(n)}if(!r.qjs_is_function(e.ptr)){if(r.qjs_is_object(e.ptr)){const s=r.qjs_get_value_ptr(e.ptr);if(s){const n=t.get(s);if(n!==void 0)return n}}if(r.qjs_is_object(e.ptr)){const s=r.wasm_malloc(4),n=r.wasm_malloc(4),o=r.wasm_malloc(4),i=r.qjs_get_typed_array_buffer(e.ptr,s,n,o),l=new f(this,i);if(r.qjs_is_exception(l.ptr)===0){const u=new DataView(r.memory.buffer),c=u.getUint32(s,!0),d=u.getUint32(n,!0),m=u.getUint32(o,!0);r.wasm_free(s),r.wasm_free(n),r.wasm_free(o);const _=r.wasm_malloc(4),h=r.qjs_get_array_buffer(l.ptr,_);if(r.wasm_free(_),l.dispose(),h!==0){const w=new Uint8Array(r.memory.buffer,h+c,d).slice();switch(m){case 1:return w;case 2:return new Uint16Array(w.buffer);case 4:return new Uint32Array(w.buffer);case 8:return new Float64Array(w.buffer);default:return w}}}else l.dispose(),r.wasm_free(s),r.wasm_free(n),r.wasm_free(o)}if(r.qjs_is_array(e.ptr)){const s=e.getProp("length"),n=r.qjs_get_float64(s.ptr);s.dispose();const o=[],i=r.qjs_get_value_ptr(e.ptr);i&&t.set(i,o);for(let l=0;l<n;l++){const u=r.qjs_get_prop_uint32(e.ptr,l),c=new f(this,u);o.push(this._dump(c,t)),c.dispose()}return o}if(r.qjs_is_error(e.ptr)){const s=e.getProp("name"),n=e.getProp("message"),o=e.getProp("stack"),i=s.isUndefined?"Error":s.toString(),l=n.isUndefined?"":n.toString(),u=o.isUndefined?void 0:o.toString();s.dispose(),n.dispose(),o.dispose();const c=new Error(l);return c.name=i,u!==void 0&&(c.stack=u),c}if(r.qjs_is_object(e.ptr)){const s=r.qjs_get_own_property_names(e.ptr),n=new f(this,s);if(r.qjs_is_exception(n.ptr)!==0)return n.dispose(),{};const o=n.getProp("length"),i=r.qjs_get_float64(o.ptr);o.dispose();const l={},u=r.qjs_get_value_ptr(e.ptr);u&&t.set(u,l);for(let c=0;c<i;c++){const d=r.qjs_get_prop_uint32(n.ptr,c),m=new f(this,d),_=m.toString();m.dispose();const h=e.getProp(_);l[_]=this._dump(h,t),h.dispose()}return n.dispose(),l}}}}hostToHandle(e){if(this.assertNotDisposed(),e===void 0)return this.undefined;if(e===null)return this.null;if(e===!0)return this.true;if(e===!1)return this.false;if(typeof e=="number")return this.newNumber(e);if(typeof e=="string")return this.newString(e);if(typeof e=="bigint")return this.newBigInt(e);if(typeof e=="symbol"){const t=Symbol.keyFor(e);if(t!==void 0)return this.newSymbolFor(t);throw new Error("Cannot convert local symbol to QuickJS handle. Use Symbol.for() for cross-boundary symbols.")}if(e instanceof Promise){const t=this.newPromise();return e.then(r=>{t.resolve(this.hostToHandle(r)),this.executePendingJobs()},r=>{t.reject(this.hostToHandle(r)),this.executePendingJobs()}),t.handle}if(e instanceof Error)return this.newError(e);if(e instanceof ArrayBuffer)return this.newArrayBuffer(e);if(e instanceof Uint8Array)return this.newUint8Array(e);if(ArrayBuffer.isView(e))return this.newArrayBuffer(new Uint8Array(e.buffer,e.byteOffset,e.byteLength));if(Array.isArray(e)){const t=this.newArray();for(let r=0;r<e.length;r++){const s=this.hostToHandle(e[r]);this.exports.qjs_set_prop_uint32(t.ptr,r,s.ptr),s.dispose()}return t}if(typeof e=="object"&&e!==null){const t=this.newObject();for(const[r,s]of Object.entries(e)){const n=this.hostToHandle(s);t.setProp(r,n),n.dispose()}return t}return this.undefined}snapshot(){return this.assertNotDisposed(),{memory:new Uint8Array(this.exports.memory.buffer).slice(),stackPointer:this.exports.__stack_pointer.value,runtimePtr:this.exports.qjs_get_runtime_ptr(),contextPtr:this.exports.qjs_get_context_ptr(),extensions:this.loadedExtensions.map(e=>({name:e.name,memoryBase:e.memoryBase,tableBase:e.tableBase,initFn:e.initFn}))}}registerHostCallback(e,t){this.hostCallbacks.set(e,t)}dispose(){this.disposed||(this.disposed=!0,this._global=null,this._undefined=null,this._null=null,this._true=null,this._false=null,this._ownedHandles.clear(),this.hostCallbacks.clear(),this._activeScope=null,this.exports=null,this.instance=null,this.module=null)}[Symbol.dispose](){this.dispose()}assertNotDisposed(){if(this.disposed)throw new Error("QuickJS instance has been disposed")}_getExports(){return this.exports}_getMemory(){return this.exports.memory}_writeString(e){return this.writeString(e)}_readCString(e){return this.readCString(e)}}function U(a){return a.includes("\0")||Q.test(a)}const we=new TextDecoder,ye=new TextEncoder,Q=/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;function be(a){if(!Q.test(a))return ye.encode(a);const e=[];for(let t=0;t<a.length;t++){const r=a.charCodeAt(t);if(r<128)e.push(r);else if(r<2048)e.push(192|r>>6,128|r&63);else if(r>=55296&&r<=56319&&t+1<a.length){const s=a.charCodeAt(t+1);if(s>=56320&&s<=57343){const n=65536+(r-55296<<10)+(s-56320);e.push(240|n>>18,128|n>>12&63,128|n>>6&63,128|n&63),t++;continue}e.push(224|r>>12,128|r>>6&63,128|r&63)}else e.push(224|r>>12,128|r>>6&63,128|r&63)}return new Uint8Array(e)}function xe(a){let e=!1;for(let s=0;s<a.length-1;s++)if(a[s]===237&&a[s+1]>=160&&a[s+1]<=191){e=!0;break}if(!e)return we.decode(a);let t="",r=0;for(;r<a.length;){const s=a[r];if(s<128)t+=String.fromCharCode(s),r+=1;else if(s<224)t+=String.fromCharCode((s&31)<<6|a[r+1]&63),r+=2;else if(s<240)t+=String.fromCharCode((s&15)<<12|(a[r+1]&63)<<6|a[r+2]&63),r+=3;else{const n=(s&7)<<18|(a[r+1]&63)<<12|(a[r+2]&63)<<6|a[r+3]&63;t+=String.fromCodePoint(n),r+=4}}return t}class C extends Error{handle;#e;#t;#r;constructor(e){const t={stack:[],error:void 0,hasError:!1};try{super(),this.handle=e,delete this.stack;const r=A(t,e.getProp("message"),!1);this.#e=e.getProp("name").consume(s=>s.isUndefined?"Error":s.toString()),this.#t=r.isUndefined?e.toString():r.toString(),this.#r=e.getProp("stack").consume(s=>s.isUndefined?void 0:s.toString())}catch(r){t.error=r,t.hasError=!0}finally{T(t)}}get name(){return this.#e}set name(e){this.#e=e}get message(){return this.#t}set message(e){this.#t=e}get stack(){return this.#r}set stack(e){this.#r=e}dispose(){this.handle.dispose()}[Symbol.dispose](){this.handle.dispose()}}class f{vm;ptr;disposed_=!1;singleton;borrowed;_onDispose;constructor(e,t,r=!1,s=!1){this.vm=e,this.ptr=t,this.singleton=r,this.borrowed=s,!r&&!s&&e._activeScope?.add(this)}get _isBorrowed(){return this.borrowed}get disposed(){return this.disposed_}get isUndefined(){return this.vm._getExports().qjs_is_undefined(this.ptr)!==0}get isNull(){return this.vm._getExports().qjs_is_null(this.ptr)!==0}get isBool(){return this.vm._getExports().qjs_is_bool(this.ptr)!==0}get isNumber(){return this.vm._getExports().qjs_is_number(this.ptr)!==0}get isString(){return this.vm._getExports().qjs_is_string(this.ptr)!==0}get isSymbol(){return this.vm._getExports().qjs_is_symbol(this.ptr)!==0}get isBigInt(){return this.vm._getExports().qjs_is_big_int(this.ptr)!==0}get isObject(){return this.vm._getExports().qjs_is_object(this.ptr)!==0}get isArray(){return this.vm._getExports().qjs_is_array(this.ptr)!==0}get isFunction(){return this.vm._getExports().qjs_is_function(this.ptr)!==0}get isError(){return this.vm._getExports().qjs_is_error(this.ptr)!==0}get isPromise(){return this.vm._getExports().qjs_is_promise(this.ptr)!==0}get isArrayBuffer(){return this.vm._getExports().qjs_is_array_buffer(this.ptr)!==0}get isProxy(){return this.vm._getExports().qjs_is_proxy(this.ptr)!==0}get isMap(){return this.vm._getExports().qjs_is_map(this.ptr)!==0}get isSet(){return this.vm._getExports().qjs_is_set(this.ptr)!==0}get isDate(){return this.vm._getExports().qjs_is_date(this.ptr)!==0}get isRegExp(){return this.vm._getExports().qjs_is_regexp(this.ptr)!==0}get isWeakRef(){return this.vm._getExports().qjs_is_weak_ref(this.ptr)!==0}get isWeakMap(){return this.vm._getExports().qjs_is_weak_map(this.ptr)!==0}get isWeakSet(){return this.vm._getExports().qjs_is_weak_set(this.ptr)!==0}get isDataView(){return this.vm._getExports().qjs_is_data_view(this.ptr)!==0}get identity(){return this.vm._getExports().qjs_get_value_ptr(this.ptr)}toBoolean(){return this.vm._getExports().qjs_get_bool(this.ptr)!==0}get classId(){return this.vm._getExports().qjs_get_class_id(this.ptr)}get className(){const e=new f(this.vm,this.vm._getExports().qjs_get_class_name(this.ptr));if(this.vm._getExports().qjs_is_exception(e.ptr)!==0)throw e.dispose(),new C(this.vm.getException());try{return e.isUndefined?void 0:e.toString()}finally{e.dispose()}}get promiseState(){return this.vm._getExports().qjs_promise_state(this.ptr)}get typeof(){return this.vm.typeof(this)}get length(){const e=this.getProp("length"),t=e.toNumber();return e.dispose(),t}get constructorName(){const e=this.getProp("constructor");if(e.isUndefined||e.isNull){e.dispose();return}const t=e.getProp("name");if(e.dispose(),t.isUndefined||t.isNull){t.dispose();return}const r=t.toString();return t.dispose(),r}keys(){const e=this.vm._getExports(),t=e.qjs_get_own_property_names(this.ptr),r=new f(this.vm,t);if(e.qjs_is_exception(r.ptr)!==0)return r.dispose(),[];const s=r.getProp("length"),n=e.qjs_get_float64(s.ptr);s.dispose();const o=[];for(let i=0;i<n;i++){const l=e.qjs_get_prop_uint32(r.ptr,i),u=new f(this.vm,l);o.push(u.toString()),u.dispose()}return r.dispose(),o}getOwnPropertyNames(){const e=this.vm._getExports(),t=e.qjs_get_own_property_names_all(this.ptr),r=new f(this.vm,t);if(e.qjs_is_exception(r.ptr)!==0)return r.dispose(),[];const s=r.getProp("length"),n=e.qjs_get_float64(s.ptr);s.dispose();const o=[];for(let i=0;i<n;i++){const l=e.qjs_get_prop_uint32(r.ptr,i),u=new f(this.vm,l);o.push(u.toString()),u.dispose()}return r.dispose(),o}getOwnPropertyKeys(){const e=this.vm._getExports(),t=e.qjs_get_own_property_keys(this.ptr),r=new f(this.vm,t);if(e.qjs_is_exception(r.ptr)!==0)return r.dispose(),[];const s=r.getProp("length"),n=e.qjs_get_float64(s.ptr);s.dispose();const o=[];for(let i=0;i<n;i++){const l=e.qjs_get_prop_uint32(r.ptr,i),u=new f(this.vm,l);u.isSymbol?o.push(u):(o.push(u.toString()),u.dispose())}return r.dispose(),o}getOwnPropertyDescriptor(e){const t={stack:[],error:void 0,hasError:!1};try{const r=this.vm._getExports();let s,n;typeof e=="string"?(s=this.vm.newString(e),n=s.ptr):n=e.ptr;const o=r.qjs_get_own_property_descriptor(this.ptr,n);if(s?.dispose(),o===0)return;const i=A(t,new f(this.vm,o),!1);if(r.qjs_is_exception(i.ptr)!==0)throw new C(this.vm.getException());const l=i.getProp("enumerable").consume(c=>r.qjs_get_bool(c.ptr)!==0),u=i.getProp("configurable").consume(c=>r.qjs_get_bool(c.ptr)!==0);return i.hasOwnProperty("value")?{value:i.getProp("value"),writable:i.getProp("writable").consume(c=>r.qjs_get_bool(c.ptr)!==0),enumerable:l,configurable:u}:{get:i.getProp("get"),set:i.getProp("set"),enumerable:l,configurable:u}}catch(r){t.error=r,t.hasError=!0}finally{T(t)}}hasOwnProperty(e){if(U(e)){const s={stack:[],error:void 0,hasError:!1};try{const n=A(s,this.vm.newString(e),!1);return this.vm._getExports().qjs_has_own_property_value(this.ptr,n.ptr)===1}catch(n){s.error=n,s.hasError=!0}finally{T(s)}}const{ptr:t}=this.vm._writeString(e),r=this.vm._getExports().qjs_has_own_property(this.ptr,t);return this.vm._getExports().wasm_free(t),r===1}propertyIsEnumerable(e){if(U(e)){const s={stack:[],error:void 0,hasError:!1};try{const n=A(s,this.vm.newString(e),!1);return this.vm._getExports().qjs_property_is_enumerable_value(this.ptr,n.ptr)===1}catch(n){s.error=n,s.hasError=!0}finally{T(s)}}const{ptr:t}=this.vm._writeString(e),r=this.vm._getExports().qjs_property_is_enumerable(this.ptr,t);return this.vm._getExports().wasm_free(t),r===1}getPrototypeOf(){const e=this.vm._getExports().qjs_get_prototype_of(this.ptr);return new f(this.vm,e)}getProxyTarget(){const e=this.vm._getExports().qjs_get_proxy_target(this.ptr),t=new f(this.vm,e);if(this.vm._getExports().qjs_is_exception(t.ptr)!==0)throw t.dispose(),new C(this.vm.getException());return t}getProxyHandler(){const e=this.vm._getExports().qjs_get_proxy_handler(this.ptr),t=new f(this.vm,e);if(this.vm._getExports().qjs_is_exception(t.ptr)!==0)throw t.dispose(),new C(this.vm.getException());return t}getProp(e){if(U(e)){const s={stack:[],error:void 0,hasError:!1};try{const n=A(s,this.vm.newString(e),!1);return this.vm.getProp(this,n)}catch(n){s.error=n,s.hasError=!0}finally{T(s)}}const{ptr:t}=this.vm._writeString(e),r=this.vm._getExports().qjs_get_prop_string(this.ptr,t);return this.vm._getExports().wasm_free(t),new f(this.vm,r)}setProp(e,t){if(U(e)){const s={stack:[],error:void 0,hasError:!1};try{const n=A(s,this.vm.newString(e),!1);this.vm.setProp(this,n,t);return}catch(n){s.error=n,s.hasError=!0}finally{T(s)}}const{ptr:r}=this.vm._writeString(e);this.vm._getExports().qjs_set_prop_string(this.ptr,r,t.ptr),this.vm._getExports().wasm_free(r)}defineProp(e,t,r){let s=0;if(r?.configurable&&(s|=1),r?.writable&&(s|=2),r?.enumerable&&(s|=4),typeof e=="string"){if(U(e)){const o={stack:[],error:void 0,hasError:!1};try{const i=A(o,this.vm.newString(e),!1);this.vm._getExports().qjs_define_prop_value(this.ptr,i.ptr,t.ptr,s);return}catch(i){o.error=i,o.hasError=!0}finally{T(o)}}const{ptr:n}=this.vm._writeString(e);this.vm._getExports().qjs_define_prop_string(this.ptr,n,t.ptr,s),this.vm._getExports().wasm_free(n)}else this.vm._getExports().qjs_define_prop_value(this.ptr,e.ptr,t.ptr,s)}toNumber(){return this.vm._getExports().qjs_get_float64(this.ptr)}toBigInt(){const e=this.vm._getExports(),t=e.wasm_malloc(4),r=e.wasm_malloc(4);if(e.qjs_get_big_int64(this.ptr,t,r)!==0)throw e.wasm_free(t),e.wasm_free(r),new Error("Failed to convert value to BigInt");const n=new DataView(e.memory.buffer),o=n.getUint32(t,!0),i=n.getInt32(r,!0);return e.wasm_free(t),e.wasm_free(r),BigInt(i)<<32n|BigInt(o)}toArrayBuffer(){const e=this.vm._getExports(),t=e.wasm_malloc(4);if(e.qjs_is_array_buffer(this.ptr)){const _=e.qjs_get_array_buffer(this.ptr,t);if(_===0)throw e.wasm_free(t),new Error("Failed to get ArrayBuffer data");const w=new DataView(e.memory.buffer).getUint32(t,!0);return e.wasm_free(t),new Uint8Array(e.memory.buffer,_,w).slice().buffer}e.wasm_free(t);const r=e.wasm_malloc(4),s=e.wasm_malloc(4),n=e.wasm_malloc(4),o=e.qjs_get_typed_array_buffer(this.ptr,r,s,n),i=new f(this.vm,o);if(this.vm._getExports().qjs_is_exception(i.ptr)!==0)throw i.dispose(),e.wasm_free(r),e.wasm_free(s),e.wasm_free(n),new Error("Value is not an ArrayBuffer or typed array");const l=new DataView(e.memory.buffer),u=l.getUint32(r,!0),c=l.getUint32(s,!0);e.wasm_free(r),e.wasm_free(s),e.wasm_free(n);const d=e.wasm_malloc(4),m=e.qjs_get_array_buffer(i.ptr,d);if(e.wasm_free(d),i.dispose(),m===0)throw new Error("Failed to get ArrayBuffer data from typed array");return new Uint8Array(e.memory.buffer,m+u,c).slice().buffer}toUint8Array(){return new Uint8Array(this.toArrayBuffer())}toString(){const e=this.vm._getExports(),t=e.wasm_malloc(4);if(t===0)throw new Error("wasm_malloc failed");try{const r=e.qjs_get_string_len(this.ptr,t);if(r===0)return"<null>";const s=new DataView(e.memory.buffer).getUint32(t,!0),n=new Uint8Array(e.memory.buffer,r,s),o=xe(n);return e.qjs_free_cstring(r),o}finally{e.wasm_free(t)}}consume(e){try{return e(this)}finally{this.dispose()}}dup(){return new f(this.vm,this.vm._getExports().qjs_dup_value(this.ptr))}dispose(){if(!(this.singleton||this.borrowed)&&!this.disposed_){this.disposed_=!0,this._onDispose?.(),this._onDispose=void 0;const e=this.vm._getExports();e&&e.qjs_free_value(this.ptr)}}[Symbol.dispose](){this.dispose()}}const G=256*1024,J=1024*1024,V=16*1024*1024,K=1e5,B='image expects a non-empty image URL string, an object with image_url, or an image block { type: "image", data, mimeType }',ee=`(function (bridge, toolsJson, globalsJson, storeJson) {
	"use strict";

	// Freeze every object reachable from the built-in globals, plus the intrinsics that are only
	// reachable from instances (iterator and generator prototypes, %TypedArray%).
	//
	// Freezing alone breaks ordinary code through the "override mistake": a data property that is
	// read-only on a prototype cannot be assigned on an instance either, so
	// this.name = "MyError" in an Error subclass would throw. Commonly overridden properties
	// become accessors whose setter defines an own property on the instance instead.
	(function lockdown() {
		const OVERRIDABLE = new Set(["constructor", "name", "message", "toString", "toLocaleString", "valueOf", "toJSON"]);
		const seen = new Set([globalThis]);
		const queue = [];
		const add = (value) => {
			if ((typeof value === "object" && value !== null) || typeof value === "function") {
				if (!seen.has(value)) {
					seen.add(value);
					queue.push(value);
				}
			}
		};

		// Accessors from an object literal have no own prototype object, unlike function expressions,
		// whose prototype.constructor would be converted again without end.
		function allowOverride(object, key, value, enumerable) {
			const { get, set } = Object.getOwnPropertyDescriptor(
				{
					get accessor() {
						return value;
					},
					set accessor(next) {
						if (this === object) {
							throw new TypeError("Cannot assign to read only property '" + String(key) + "' of a built-in");
						}
						if ((typeof this !== "object" || this === null) && typeof this !== "function") return;
						Object.defineProperty(this, key, { value: next, writable: true, enumerable: true, configurable: true });
					},
				},
				"accessor",
			);
			Object.defineProperty(object, key, { get, set, enumerable, configurable: false });
			add(get);
			add(set);
		}

		for (const key of Reflect.ownKeys(globalThis)) {
			const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
			add(descriptor.value);
			add(descriptor.get);
			add(descriptor.set);
			if ("value" in descriptor && descriptor.configurable) {
				Object.defineProperty(globalThis, key, { writable: false, configurable: false });
			}
		}
		add(Object.getPrototypeOf(function* () {}));
		add(Object.getPrototypeOf(async function () {}));
		add(Object.getPrototypeOf(async function* () {}));
		add(Object.getPrototypeOf(Int8Array));
		add(Object.getPrototypeOf([][Symbol.iterator]()));
		add(Object.getPrototypeOf(new Map()[Symbol.iterator]()));
		add(Object.getPrototypeOf(new Set()[Symbol.iterator]()));
		add(Object.getPrototypeOf(""[Symbol.iterator]()));
		add(Object.getPrototypeOf(/a/[Symbol.matchAll]("")));
		if (typeof Iterator === "function") {
			if (typeof Iterator.prototype.map === "function") add(Object.getPrototypeOf([].values().map((x) => x)));
			if (typeof Iterator.from === "function") add(Object.getPrototypeOf(Iterator.from({ next() {} })));
		}

		while (queue.length > 0) {
			const object = queue.pop();
			add(Object.getPrototypeOf(object));
			const descriptors = Object.getOwnPropertyDescriptors(object);
			for (const key of Reflect.ownKeys(descriptors)) {
				const descriptor = descriptors[key];
				if ("value" in descriptor) {
					add(descriptor.value);
					if (
						descriptor.writable &&
						descriptor.configurable &&
						(object === Object.prototype || OVERRIDABLE.has(key))
					) {
						allowOverride(object, key, descriptor.value, descriptor.enumerable);
					}
				} else {
					add(descriptor.get);
					add(descriptor.set);
				}
			}
			Object.freeze(object);
		}
	})();
	const stringify = JSON.stringify;
	const parse = JSON.parse;
	const promiseThen = Promise.prototype.then;
	const ErrorCtor = Error;
	const TypeErrorCtor = TypeError;
	const RangeErrorCtor = RangeError;
	const pending = new Map();
	let nextId = 1;
	let finished = false;
	// Thrown by exit() to unwind the script after it already reported success.
	const EXIT = Object.freeze({});

	function done(ok, payload, writes) {
		if (finished) return;
		finished = true;
		bridge("done", ok, payload, writes);
	}

	function serialize(value) {
		return value === undefined ? undefined : stringify(value);
	}

	// QuickJS stacks list frames only. Prefix "Name: message" like V8 so the
	// text reads the same as a Node error, and drop this prelude's frames.
	function errorText(error) {
		const head = error.message ? error.name + ": " + error.message : String(error.name);
		const frames =
			typeof error.stack === "string"
				? error.stack.split("\\n").filter((line) => line.trim() && !line.includes("codemode-prelude.js"))
				: [];
		return [head, ...frames].join("\\n");
	}

	function format(value) {
		if (typeof value === "string") return value;
		if (value instanceof ErrorCtor) return errorText(value);
		// JSON.stringify turns NaN and Infinity into "null".
		if (typeof value === "number") return String(value);
		try {
			const json = stringify(value);
			return json === undefined ? String(value) : json;
		} catch {
			return String(value);
		}
	}

	// The host requires string fields. A script can set an error's name or message to anything, so
	// they are coerced, and a value whose coercion throws gets a placeholder.
	function describeError(error) {
		try {
			if (error instanceof ErrorCtor) {
				return stringify({ name: String(error.name), message: String(error.message), stack: errorText(error) });
			}
			return stringify({ message: String(format(error)) });
		} catch {
			return stringify({ message: "The script threw a value that cannot be described" });
		}
	}

	function caller(kind, name, spread) {
		return (...args) =>
			new Promise((resolve, reject) => {
				let json;
				try {
					json = serialize(spread ? args : args[0]);
				} catch (error) {
					reject(error);
					return;
				}
				const id = nextId++;
				pending.set(id, { resolve, reject });
				bridge(kind, id, name, json);
			});
	}

	const tools = Object.create(null);
	const allTools = [];
	for (const { name, jsName, description } of parse(toolsJson)) {
		const fn = caller("call", name);
		// The first tool wins when two names normalize to the same identifier.
		if (!(jsName in tools)) {
			tools[jsName] = fn;
			allTools.push(Object.freeze({ name: jsName, description }));
		}
		if (!(name in tools)) tools[name] = fn;
	}
	Object.freeze(tools);
	Object.freeze(allTools);

	// Reading a member that does not exist throws an error that names the close matches, instead of
	// a later "not a function". \`in\` checks still work.
	const comparable = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
	function guard(target, label, names, hint) {
		return new Proxy(target, {
			get(object, property, receiver) {
				if (typeof property !== "string" || property in object || property in Object.prototype || property === "then" || property === "toJSON") {
					return Reflect.get(object, property, receiver);
				}
				const wanted = comparable(property);
				const exact = names.filter((name) => comparable(name) === wanted);
				const close = exact.length > 0 ? exact : names.filter((name) => wanted && (comparable(name).includes(wanted) || wanted.includes(comparable(name))));
				let message = label + "." + property + " does not exist.";
				if (close.length > 0) message += " Did you mean " + close.slice(0, 5).map((name) => label + "." + name).join(", ") + "?";
				else if (names.length <= 20) message += " Available: " + names.join(", ") + ".";
				if (hint) message += " " + hint;
				message += ' Check for a member with "' + property + '" in ' + label + ".";
				throw new TypeErrorCtor(message);
			},
		});
	}
	const toolsProxy = guard(
		tools,
		"tools",
		allTools.map((tool) => tool.name),
		"ALL_TOOLS lists every tool; searchTools(query) finds tools by topic.",
	);

	const namespaces = new Map();
	for (const { name, spread } of parse(globalsJson)) {
		const fn = caller("global", name, spread);
		const dot = name.indexOf(".");
		if (dot === -1) {
			Object.defineProperty(globalThis, name, { value: fn, enumerable: true });
			continue;
		}
		const namespace = name.slice(0, dot);
		if (!namespaces.has(namespace)) namespaces.set(namespace, Object.create(null));
		namespaces.get(namespace)[name.slice(dot + 1)] = fn;
	}
	for (const [namespace, members] of namespaces) {
		Object.freeze(members);
		const value = guard(members, namespace, Object.keys(members));
		Object.defineProperty(globalThis, namespace, { value, enumerable: true });
	}

	// key -> JSON text. Sizes count key and JSON characters.
	const stored = new Map(Object.entries(parse(storeJson)));
	const writes = new Map();
	let storedChars = 0;
	for (const [key, json] of stored) storedChars += key.length + json.length;

	const STORE_HINT =
		"store() is for small state such as IDs or summaries. Show images with image(), keep large data in variables, or write it to a file with a tool.";

	function checkKey(name, key) {
		if (typeof key !== "string") throw new TypeError(name + "() key must be a string");
	}

	function store(key, value) {
		checkKey("store", key);
		const previous = stored.has(key) ? key.length + stored.get(key).length : 0;
		if (value === undefined) {
			stored.delete(key);
			storedChars -= previous;
			writes.set(key, undefined);
			return;
		}
		let json;
		try {
			json = stringify(value);
		} catch (error) {
			throw new TypeError("store(" + stringify(key) + ") value is not JSON-serializable: " + format(error));
		}
		if (json === undefined) {
			throw new TypeError("store(" + stringify(key) + ") value is not JSON-serializable");
		}
		if (json.length > ${G}) {
			throw new RangeError(
				"store(" + stringify(key) + ") value has " + json.length + " characters of JSON, more than the limit of ${G}. " +
					STORE_HINT,
			);
		}
		const next = storedChars - previous + key.length + json.length;
		if (next > ${J}) {
			throw new RangeError(
				"store is full: stored values would exceed ${J} characters of JSON. Delete keys with store(key, undefined). " +
					STORE_HINT,
			);
		}
		stored.set(key, json);
		storedChars = next;
		writes.set(key, json);
	}

	function load(key) {
		checkKey("load", key);
		const json = stored.get(key);
		return json === undefined ? undefined : parse(json);
	}

	function serializeWrites() {
		const entries = [];
		for (const [key, json] of writes) entries.push(json === undefined ? [key] : [key, json]);
		return stringify(entries);
	}

	Object.defineProperty(globalThis, "store", { value: store, enumerable: true });
	Object.defineProperty(globalThis, "load", { value: load, enumerable: true });

	let outputChars = 0;
	let outputItems = 0;

	// Past the output limits the script fails: done() reports the error, so catching it does not
	// resume output, and the host ends the script.
	function output(kind, data, mimeType) {
		if (finished) return;
		outputChars += data.length;
		outputItems++;
		if (outputChars > ${V} || outputItems > ${K}) {
			const error = new RangeErrorCtor(
				"script output exceeded the limit of ${V} characters or ${K} text(), image(), and console calls. " +
					"Print a summary instead, or write large data to a file with a tool.",
			);
			done(false, describeError(error));
			throw error;
		}
		bridge("output", kind, data, mimeType);
	}

	// Primitives become their string form, everything else JSON.
	function outputText(value) {
		if (value === undefined || value === null || typeof value !== "object" && typeof value !== "function") {
			return String(value);
		}
		const json = stringify(value);
		return json === undefined ? String(value) : json;
	}

	function text(value) {
		let rendered;
		try {
			rendered = outputText(value);
		} catch (error) {
			throw new TypeErrorCtor(error instanceof ErrorCtor ? error.message : String(error));
		}
		output("text", rendered);
	}

	function imageUrl(value) {
		if (typeof value === "string") return value;
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new TypeErrorCtor(${JSON.stringify(B)});
		}
		if (value.image_url !== undefined) {
			if (typeof value.image_url !== "string") throw new TypeErrorCtor(${JSON.stringify(B)});
			return value.image_url;
		}
		if (typeof value.type !== "string") throw new TypeErrorCtor(${JSON.stringify(B)});
		if (value.type !== "image") {
			throw new TypeErrorCtor('image only accepts image blocks, got "' + value.type + '"');
		}
		if (typeof value.data !== "string" || value.data === "") throw new TypeErrorCtor("image expected image block data");
		if (value.data.toLowerCase().startsWith("data:")) return value.data;
		return "data:;base64," + value.data;
	}

	// Base64 of the signatures of the formats providers accept inline (PNG, JPEG except
	// JPEG-LS, GIF, "RIFF....WEBP"). Signatures start at byte 0, so their encodings are prefixes.
	const IMAGE_SIGNATURES = [
		["image/png", /^iVBORw0KGg/],
		["image/jpeg", /^[/]9j[/](?!9)/],
		["image/gif", /^R0lGOD[dl]h/],
		["image/webp", /^UklG.{8}RUJQ/],
	];

	function image(value) {
		const url = imageUrl(value);
		if (url === "") throw new TypeErrorCtor(${JSON.stringify(B)});
		const colon = url.indexOf(":");
		const scheme = colon === -1 ? "" : url.slice(0, colon).toLowerCase();
		if (scheme === "http" || scheme === "https") {
			throw new TypeErrorCtor("remote image URLs are not supported in tool outputs. Pass a base64 data URI instead");
		}
		const comma = url.indexOf(",");
		const header = comma === -1 ? [] : url.slice(colon + 1, comma).split(";");
		if (scheme !== "data" || comma === -1 || header.slice(1).every((part) => part.toLowerCase() !== "base64")) {
			throw new TypeErrorCtor("invalid image output. Pass a base64 data URI instead");
		}
		// Providers reject the whole request on a bad image, and a persisted image block would be
		// resent on every later turn. Line breaks from wrapped base64 are dropped. The declared type
		// is ignored in favor of the detected one, as providers also reject mismatches.
		const data = url.slice(comma + 1).replace(/\\s+/g, "");
		if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
			throw new TypeErrorCtor("invalid image output. The image data is not valid base64 (truncated or corrupted?)");
		}
		const head = data.slice(0, 16);
		const signature = IMAGE_SIGNATURES.find(([, pattern]) => pattern.test(head));
		if (!signature) {
			throw new TypeErrorCtor("invalid image output. The image data is not a PNG, JPEG, GIF, or WebP image");
		}
		output("image", data, signature[0]);
	}

	function exit() {
		let writesJson;
		try {
			writesJson = serializeWrites();
		} catch (error) {
			done(false, describeError(error));
			throw EXIT;
		}
		done(true, undefined, writesJson);
		throw EXIT;
	}

	const console = {};
	for (const level of ["log", "info", "warn", "error", "debug"]) {
		console[level] = (...args) => {
			output("console", args.map(format).join(" "));
		};
	}
	Object.freeze(console);

	Object.defineProperty(globalThis, "tools", { value: toolsProxy, enumerable: true });
	Object.defineProperty(globalThis, "ALL_TOOLS", { value: allTools, enumerable: true });
	Object.defineProperty(globalThis, "console", { value: console, enumerable: true });
	Object.defineProperty(globalThis, "text", { value: text, enumerable: true });
	Object.defineProperty(globalThis, "image", { value: image, enumerable: true });
	Object.defineProperty(globalThis, "exit", { value: exit, enumerable: true });

	return {
		settle(id, ok, payload, propertiesJson) {
			const entry = pending.get(id);
			if (!entry) return;
			pending.delete(id);
			if (!ok) {
				const error = new ErrorCtor(payload);
				if (propertiesJson !== undefined) {
					const properties = parse(propertiesJson);
					for (const key of Object.keys(properties)) {
						if (key === "name" || key === "message" || key === "stack") continue;
						Object.defineProperty(error, key, { value: properties[key], writable: true, enumerable: true, configurable: true });
					}
				}
				entry.reject(error);
				return;
			}
			let value;
			try {
				value = payload === undefined ? undefined : parse(payload);
			} catch (error) {
				entry.reject(error);
				return;
			}
			entry.resolve(value);
		},
		run(fn) {
			let promise;
			try {
				promise = fn();
			} catch (error) {
				done(false, describeError(error));
				return;
			}
			promiseThen.call(
				promise,
				(value) => {
					let json;
					try {
						json = serialize(value);
					} catch (error) {
						done(false, describeError(error));
						return;
					}
					done(true, json, serializeWrites());
				},
				(error) => {
					done(false, describeError(error));
				},
			);
		},
		stalled() {
			if (finished || pending.size > 0) return false;
			done(
				false,
				stringify({
					name: "Error",
					message:
						"The script is waiting on a promise that can never settle: no tool call is pending, and timers do not exist here.",
				}),
			);
			return true;
		},
	};
})`,je=1;function ve(a){let e=2166136261;for(let t=0;t<a.length;t++)e^=a.charCodeAt(t),e=Math.imul(e,16777619);return(e>>>0).toString(16).padStart(8,"0")}const Ee=ve(ee);function Se(a){let e=a>>>0;return()=>{e=e+1831565813>>>0;let t=Math.imul(e^e>>>15,1|e);return t=t+Math.imul(t^t>>>7,61|t)^t,(t^t>>>14)>>>0}}function ke(a){const e=Se(a.seed^2654435769);return t=>({...te(t),clock_time_get(r,s,n){let o;return a.creating?o=r===0?BigInt(a.seed+1)*1000n:0n:r===0?o=BigInt(Math.round(a.now))*1000000n:o=BigInt(Math.round(a.now-a.startedAt))*1000000n,new DataView(t.buffer).setBigUint64(n,o,!0),0},random_get(r,s){const n=new Uint8Array(t.buffer,r,s);for(let o=0;o<s;o+=4){const i=e();for(let l=0;l<4&&o+l<s;l++)n[o+l]=i>>>l*8}return 0}})}function te(a){return{fd_write(e,t,r,s){const n=new DataView(a.buffer);let o=0;for(let i=0;i<r;i++)o+=n.getUint32(t+i*8+4,!0);return n.setUint32(s,o,!0),0}}}function Pe(a){const e=a.message?`${a.name}: ${a.message}`:a.name,t=a.stack?.trimEnd();return JSON.stringify({name:a.name,message:a.message,stack:t?`${e}
${t}`:e})}const qe=50;function X(a){return{type:"crash",message:a instanceof Error?`${a.name}: ${a.message}`:String(a)}}async function Ne(a){const{data:e,post:t}=a,r=a.maxStackSize??F,s=e.deterministic,n=s&&{creating:!0,startedAt:s.startedAt,now:s.startedAt,seed:s.seed>>>0},o=await k.create({wasm:a.wasm,memoryLimit:e.memoryLimitBytes,maxStackSize:r,interruptHandler:a.shouldInterrupt,wasi:n?ke(n):te,...n?{timezoneOffset:0,intrinsics:_e.ALL&-513}:{}});n&&(n.creating=!1);let i=!1,l=0,u=1,c=0;const d=new Map,m=g=>{o.withScope(()=>{o.callFunction(w,h,o.newNumber(g.id),g.ok?o.true:o.false,g.payload===void 0?o.undefined:o.newString(g.payload),g.properties===void 0?o.undefined:o.newString(g.properties))}),y()},_={deliver(g){if(!i)try{if(!n){m(g);return}const{seq:x}=g;if(x===void 0||!Number.isInteger(x)||x<u||d.has(x))throw new Error(`Result ${g.id} has sequence number ${x}, expected ${u} or later, once`);d.set(x,g);for(let j=d.get(u);j!==void 0;j=d.get(u))d.delete(u),j.now!==void 0&&Number.isFinite(j.now)&&(n.now=Math.max(n.now,j.now)),c=u,m(j),t({type:"idle",seq:u,issued:l}),u++}catch(x){t(X(x))}},dispose(){i||(i=!0,o.dispose())}};let h,w,P;const E=o._getExports(),y=()=>{let g=0;for(;E.qjs_is_job_pending();){if(E.qjs_execute_pending_job()<0)throw new Error("Promise job failed");if(++g%qe===0&&a.shouldInterrupt())throw new Error("Execution interrupted")}o.callFunction(P,h).dispose()};try{const g=o.newFunction("bridge",(b,q,S,p)=>{switch(b.toString()){case"call":case"global":l++,t({type:"call",id:q.toNumber(),target:b.toString()==="call"?"tool":"global",name:S.toString(),args:p===void 0||p.isUndefined?void 0:p.toString()});break;case"output":t({type:"output",item:q.toString()==="image"?{type:"image",data:S.toString(),mimeType:p.toString()}:q.toString()==="console"?{type:"text",text:S.toString(),console:!0}:{type:"text",text:S.toString()}});break;case"done":{const v=n?{during:{seq:c,issued:l}}:{};q.toBoolean()?t({type:"done",ok:!0,value:S===void 0||S.isUndefined?void 0:S.toString(),writes:p.toString(),...v}):t({type:"done",ok:!1,error:S.toString(),...v});break}}return o.undefined});h=o.withScope(b=>b.escape(o.callFunction(o.evalCode(ee,"codemode-prelude.js"),o.undefined,g,o.newString(JSON.stringify(e.tools)),o.newString(JSON.stringify(e.globals)),o.newString(JSON.stringify(e.store))))),w=h.getProp("settle");const x=h.getProp("run");if(P=h.getProp("stalled"),n){const b=o.versions,q=a.interruptBudget??"none";t({type:"started",fingerprint:`quickjs-wasi ${b["quickjs-wasi"]}, quickjs ${b.quickjs}, prelude ${Ee}, deterministic ${je}, stack ${r}, heap ${e.memoryLimitBytes??"none"}, budget ${q}`})}let j;try{j=o.evalCode(`(async () => {${e.code}
})`,"codemode.js")}catch(b){if(!(b instanceof C))throw b;return t({type:"done",ok:!1,error:Pe(b)}),_}o.callFunction(x,h,j).dispose(),j.dispose(),y(),n&&t({type:"idle",seq:0,issued:l})}catch(g){t(X(g))}return _}const Oe=1e5,Ae=256*1024;function Te(a,e=Oe){return async(t,r)=>{let s;try{s=await a}catch(c){throw new Error(`Failed to load QuickJS: ${z(c)}`)}let n=!1,o=!1,i=0,l=!1;const u=await Ne({data:t,wasm:s,maxStackSize:Ae,interruptBudget:e,shouldInterrupt:()=>n||o||l?!0:++i<=e?!1:(l=!0,!0),post:c=>{const d=c.type==="done"||c.type==="crash";d&&o||(d&&(o=!0),queueMicrotask(()=>{if(!n){if(l&&(c.type==="done"||c.type==="crash")){r.failure({kind:"timeout",message:`Execution exceeded its interrupt budget of ${e}`});return}r.message(c)}}))}});return{post:c=>{n||u.deliver(c)},stop:async()=>{n||(n=!0,u.dispose())}}}}class Ce extends le{constructor(e){super(e,Te(e.wasm,e.interruptBudget))}}export{le as CodemodeSandboxBase,Oe as DEFAULT_INTERRUPT_BUDGET,Ce as InlineCodemodeSandbox,V as MAX_OUTPUT_CHARS,K as MAX_OUTPUT_ITEMS,J as MAX_STORE_TOTAL_CHARS,G as MAX_STORE_VALUE_CHARS,Z as toCodemodeIdentifier};
