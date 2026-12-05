/**
 * Contract: ExecutionBackend
 * -----------------------------------------------------------------------------
 * 接口契约（冻结）。后续四组实现只准按本接口**消费**，不得修改字段/签名。
 *
 * 纯前端红线：所有 `ExecutionBackend` 实现都必须在浏览器内运行——WebContainer
 * （Node）、Pyodide（Python）、QuickJS / codemode（受限 JS）。**不得**实现为
 * Cloudflare Sandbox / E2B / Daytona 或任何服务端沙箱；浏览器关闭即停止。
 *
 * 纯类型模块：不 import 任何运行时依赖。
 */

/** 允许的后端类别。实现只能落在这几类里（见全前端红线）。 */
export type ExecutionBackendKind =
  | "webcontainer" // 浏览器内 Node 运行时
  | "pyodide" // 浏览器内 Python（WASM）
  | "codemode" // QuickJS / 受限 JS 执行
  | "noop"; // 测试/占位：不真正执行

export interface RunOptions {
  /** 工作目录（VFS 内路径）。 */
  cwd?: string;
  /** 附加环境变量（合并到后端默认环境）。 */
  env?: Record<string, string>;
  /** 超时（毫秒）。到点应终止进程并把 timedOut 置 true。 */
  timeoutMs?: number;
  /** 取消信号；触发后应尽快终止并以非零/超时态返回。 */
  signal?: AbortSignal;
  /** 喂给进程的标准输入。 */
  stdin?: string;
  /**
   * 单流输出截断上限（字节）。实现必须**保留尾部**并标记 truncated=true，
   * 避免一次性把巨量输出塞进上下文。
   */
  maxOutputBytes?: number;
}

/** 截断来源：帮助调用方判断是否还能请求/恢复完整输出。 */
export type TruncationReason = "cap" | "backend" | "quota";

/** 截断标记：区分「原始输出」与「被裁剪后返回的输出」。 */
export interface TruncationInfo {
  stdout: boolean;
  stderr: boolean;
  /** 每流实际丢弃的字节数（便于审计/报告）。 */
  stdoutDroppedBytes: number;
  stderrDroppedBytes: number;
  /** 有截断时说明原因；旧的自定义后端可省略，表示未知。 */
  reason?: TruncationReason;
}

/**
 * `run()` 的返回值。stdout/stderr 已按 `maxOutputBytes` 截断（尾部保留）；
 * exitCode 在正常退出时为进程码；超时使用 shell 惯例 124，调用方取消使用
 * 130。由运行时报告的信号退出码（128+n）原样保留。
 */
export type TerminationReason = "timeout" | "cancelled";

export interface RunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: TruncationInfo;
  timedOut: boolean;
  /** 取消信号是否导致终止。 */
  cancelled: boolean;
  /** 非正常终止的机器可读原因；正常退出时省略。 */
  terminationReason?: TerminationReason;
  /** 墙钟耗时（毫秒）。 */
  durationMs: number;
}

/** 执行后端。一个后端实例在会话内唯一、按 id 复用。 */
export interface ExecutionBackend {
  /** 稳定标识，如 "wc-main"、"py-1"。用于日志与租约。 */
  readonly id: string;
  readonly kind: ExecutionBackendKind;
  /** 后端是否可用（例如 WebContainer 是否已 boot、Pyodide 是否已加载）。 */
  readonly ready: boolean;

  /**
   * 执行一条命令并返回截断后的结果。
   * 约定：
   *   - 绝不抛异常表示「命令失败」——失败走 exitCode≠0 / isError，只有后端
   *     本身不可恢复（未 boot、崩溃）才 reject。
   *   - 必须尊重 `signal` 与 `timeoutMs`。
   *   - 必须按 `maxOutputBytes` 做尾部截断并如实填 `truncated`。
   */
  run(cmd: string, opts?: RunOptions): Promise<RunResult>;

  /** 可选：预启动/预热（boot WebContainer、加载 Pyodide）。幂等。 */
  boot?(): Promise<void>;

  /** 可选：销毁后端、释放资源。 */
  dispose?(): Promise<void>;
}