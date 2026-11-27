/**
 * Contract: Tool
 * -----------------------------------------------------------------------------
 * 接口契约（冻结）。后续四组实现只准按本接口**消费**，不得修改字段/签名。
 * 形状对齐 pi-agent-core@1.6.1 的 `AgentTool`（name/label/description/
 * paramsSchema/execute），并叠加上本仓库 bundle 的文本工具调用协议
 * （`{type:"toolCall",id,name,arguments}`，见 prompts/tool-call-format.md）。
 *
 * 纯类型模块：不 import 任何运行时依赖。
 */

/** 允许出现在 JSON Schema 中的原始 JSON 值。 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * 参数校验用的 JSON Schema（结构子集）。
 * 这是「契约层」的最小表示；具体校验器由实现组接入，但**工具声明的 schema
 * 必须能被序列化进 provider 的 tools 字段**（OpenAI `parameters` / Anthropic
 * `input_schema`），因此这里只描述 JSON Schema 对象本身。
 */
export interface ParamsSchema {
  type: "object";
  properties?: Record<string, JsonValue>;
  required?: string[];
  additionalProperties?: boolean;
  [key: string]: JsonValue | undefined;
}

/** 工具结果的文本块（模型可读）。 */
export interface ToolResultText {
  type: "text";
  text: string;
}

/**
 * 工具执行结果。`details` 为结构化旁路数据（用于 UI / 记账 / 压缩清单），
 * 不进入模型上下文正文。
 */
export interface ToolResult {
  content: ToolResultText[];
  /** 结构化细节（可选）：如 path/bytes/行号/truncated 等，供宿主读取。 */
  details?: Record<string, JsonValue>;
  /** true 表示工具失败；运行时会以 isError 回灌模型。 */
  isError?: boolean;
  /** true 表示本轮到此终止（不再继续 agentLoop）。 */
  terminate?: boolean;
}

/** 流式中间态回调载荷：实现可增量上报（如命令输出分段）。 */
export interface ToolUpdate {
  content?: ToolResultText[];
  details?: Record<string, JsonValue>;
}

/**
 * 工具定义。`execute` 的第 1 个参数是 toolCallId（provider 侧调用 id），
 * 与 `ToolCallBlock.id` 对应；`signal` 用于取消；`onUpdate` 用于流式更新。
 */
export interface Tool<TParams = Record<string, JsonValue>> {
  /** provider 用这个名字发起调用（全局唯一，小写）。 */
  name: string;
  /** 人类可读标签（UI 展示，如「读取文件」）。 */
  label: string;
  /** 给模型看的工具说明。 */
  description: string;
  /** 参数 JSON Schema。 */
  paramsSchema: ParamsSchema;
  execute(
    toolCallId: string,
    params: TParams,
    signal?: AbortSignal,
    onUpdate?: (update: ToolUpdate) => void,
  ): Promise<ToolResult>;
}

/**
 * 统一工具调用块（assistant 内容块）。序列化到各 provider 时：
 *   - OpenAI 兼容：`tool_calls[].function = { name, arguments: JSON.stringify(arguments) }`
 *   - Anthropic：`{ type:"tool_use", id, name, input: arguments }`
 *   - 文本协议：`<tool_call>{"name":...,"arguments":...}</tool_call>`
 */
export interface ToolCallBlock {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, JsonValue>;
}

/** 工具结果回灌块（对应 provider 的 tool_result）。 */
export interface ToolResultBlock {
  type: "toolResult";
  toolCallId: string;
  content: ToolResultText[];
  isError?: boolean;
  details?: Record<string, JsonValue>;
}