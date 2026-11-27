

## 工具调用协议
本次对话支持以下工具（由运行时真实执行）：
${t.map(
  (n) => `- ${n.name}：${n.description}
  参数：${JSON.stringify(n.parameters)}`,
).join(`
`)}
需要调用时，在回复中输出调用语法（独立成行，可一次输出多个调用）：
<tool_call>{"name":"工具名","arguments":{参数}}</tool_call>
等待工具结果返回后再继续。不要伪造工具结果，也不要在工具结果之外重复编造运行效果。