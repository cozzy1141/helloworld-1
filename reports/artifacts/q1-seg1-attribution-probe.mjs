import { toChatRequest, fromChatRequest, WIRE_RESPONSES } from '/work/newapi-q1-chainmp-20261203/repo/src/protocol_convert.js';
import { WIRE_ANTHROPIC } from '/work/newapi-q1-chainmp-20261203/repo/src/channel_adapter.js';
const r2c = (b) => fromChatRequest(WIRE_ANTHROPIC, toChatRequest(WIRE_RESPONSES, b), {});
const P = (k, v) => console.log(k, '=', JSON.stringify(v));
// ① assistant-first
let o = r2c({ model:'m', input:[{type:'function_call',call_id:'c1',name:'f',arguments:'{}'},{type:'function_call_output',call_id:'c1',output:'ok'}]});
P('1 assistant-first roles', o.messages.map(m=>m.role)); P('1 first content', o.messages[0].content);
// ② reasoning high, max_tokens 4096 path
o = r2c({ model:'m', input:'hi', reasoning:{effort:'high'}, max_output_tokens:4096});
P('2 reasoning high thinking', o.thinking); P('2 max_tokens', o.max_tokens);
o = r2c({ model:'m', input:'hi', reasoning:{effort:'low'}, max_output_tokens:4096});
P('2 reasoning low thinking', o.thinking);
// ③ parallel_tool_calls false
o = r2c({ model:'m', input:'hi', parallel_tool_calls:false, tools:[{type:'function',name:'f'}]});
P('3 tool_choice', o.tool_choice); P('3 disable_parallel_tool_use', o.disable_parallel_tool_use); P('3 top-level keys', Object.keys(o));
// ④ empty params
o = r2c({ model:'m', input:'hi', tools:[{type:'function',name:'f',parameters:{}}]});
P('4 parameters:{} input_schema', o.tools[0].input_schema ?? o.tools[0].function?.parameters ?? o.tools[0]);
o = r2c({ model:'m', input:'hi', tools:[{type:'function',name:'f'}]});
P('4 parameters absent input_schema', o.tools[0].input_schema ?? o.tools[0].function?.parameters ?? o.tools[0]);
// ⑤ top-level oneOf
const schema = { oneOf:[{type:'object',properties:{a:{type:'string'}}},{type:'object',properties:{b:{type:'number'}}}] };
o = r2c({ model:'m', input:'hi', tools:[{type:'function',name:'f',parameters:schema}]});
P('5 oneOf input_schema', o.tools[0].input_schema ?? o.tools[0].function?.parameters ?? o.tools[0]);
// tool shape key check
P('tool keys', Object.keys(o.tools[0]));
