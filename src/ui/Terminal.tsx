/**
 * xterm-style terminal panel.
 *
 * Renders an append-only output buffer (stdout/stderr/system/command lines) and
 * a command input. Output can be pushed chunk-by-chunk while a command runs, so
 * the user sees test output live rather than only on exit — `runStreamingToBuffer`
 * drains any async chunk source into the buffer.
 *
 * The read-only history area is never editable; the only way to run something is
 * the input, and (when an ApprovalController is supplied) the command is gated
 * through it before `onSubmit` runs.
 *
 * We use a lightweight styled <pre> buffer rather than xterm.js: xterm.js (MIT)
 * is a full VT-emulator dependency and this P0 panel only needs line output with
 * stream coloring. See the report for the trade-off.
 *
 * Ownership: UI group.
 */

import { useCallback, useState, useSyncExternalStore } from "react";
import type { ReactElement } from "react";

import type { ExecutionBackend } from "../contracts/execution-backend.ts";
import { ApprovalController } from "./Approval.tsx";

export type TerminalStream = "stdout" | "stderr" | "system" | "command";

export interface TerminalLine {
  id: number;
  stream: TerminalStream;
  text: string;
}

export interface TerminalChunk {
  stream: Exclude<TerminalStream, "command">;
  chunk: string;
}

export class TerminalBuffer {
  private seq = 0;
  private lines: TerminalLine[] = [];
  private readonly listeners = new Set<() => void>();
  private cache: TerminalLine[] = [];

  append(stream: TerminalStream, text: string): void {
    for (const piece of text.split("\n")) {
      if (piece.length === 0) continue;
      this.lines.push({ id: ++this.seq, stream, text: piece });
    }
    this.refresh();
  }

  pushLine(stream: TerminalStream, text: string): void {
    this.lines.push({ id: ++this.seq, stream, text });
    this.refresh();
  }

  snapshot(): TerminalLine[] {
    return this.cache;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  text(): string {
    return formatTerminalLines(this.lines);
  }

  clear(): void {
    this.lines = [];
    this.refresh();
  }

  private refresh(): void {
    this.cache = this.lines.slice();
    for (const listener of this.listeners) listener();
  }
}

export function formatTerminalLines(lines: TerminalLine[]): string {
  return lines.map((line) => line.text).join("\n");
}

/** Drain an async chunk source into the buffer as output arrives. */
export async function runStreamingToBuffer(
  source: AsyncIterable<TerminalChunk>,
  buffer: TerminalBuffer,
): Promise<void> {
  for await (const item of source) buffer.append(item.stream, item.chunk);
}

/** Gate a command behind approval, then run it. Returns whether it ran. */
export async function runCommandWithApproval(
  controller: ApprovalController | undefined,
  command: string,
  run: (command: string) => void | Promise<void>,
): Promise<boolean> {
  if (controller) {
    const approved = await controller.request({
      kind: "command",
      target: command,
      reason: "shell 命令需审批",
    });
    if (!approved) return false;
  }
  await run(command);
  return true;
}

export interface TerminalProps {
  buffer: TerminalBuffer;
  /** When set, typed commands are gated through this controller. */
  approval?: ApprovalController;
  /** Called with an approved command. */
  onSubmit?: (command: string) => void | Promise<void>;
  title?: string;
  placeholder?: string;
  disabled?: boolean;
}

export function Terminal(props: TerminalProps): ReactElement {
  const { buffer, approval, onSubmit, title = "Terminal", placeholder = "输入命令（需审批）", disabled = false } = props;
  const subscribe = useCallback((listener: () => void) => buffer.subscribe(listener), [buffer]);
  const getSnapshot = useCallback(() => buffer.snapshot(), [buffer]);
  const lines = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const command = value.trim();
    if (!command || disabled || busy) return;
    setValue("");
    buffer.pushLine("command", `$ ${command}`);
    setBusy(true);
    try {
      const ran = await runCommandWithApproval(approval, command, async (cmd) => {
        await onSubmit?.(cmd);
      });
      if (!ran) buffer.pushLine("system", "✗ 命令未获批准，未执行。");
    } catch (error) {
      buffer.pushLine("stderr", error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section data-testid="terminal" style={styles.root}>
      <header style={styles.header}>
        <span style={styles.dot} />
        <h3 style={styles.title}>{title}</h3>
        <span style={styles.muted} data-testid="terminal-count">
          {lines.length} line{lines.length === 1 ? "" : "s"}
        </span>
        <button type="button" style={styles.button} onClick={() => buffer.clear()} disabled={busy}>
          Clear
        </button>
      </header>

      <pre data-testid="terminal-history" style={styles.screen} aria-readonly="true">
        {lines.length === 0 ? (
          <span style={styles.muted}>（尚无输出）</span>
        ) : (
          lines.map((line) => (
            <div key={line.id} data-testid="terminal-line" data-stream={line.stream} style={styles.line}>
              <span style={styles.prompt}>{line.stream === "command" ? "$" : line.stream === "stderr" ? "!" : " "}</span>
              <span
                style={{
                  ...styles.text,
                  ...(line.stream === "stderr"
                    ? styles.stderr
                    : line.stream === "system"
                      ? styles.system
                      : line.stream === "command"
                        ? styles.command
                        : styles.stdout),
                }}
              >
                {line.text}
              </span>
            </div>
          ))
        )}
      </pre>

      <div style={styles.inputRow}>
        <span style={styles.prompt}>$</span>
        <input
          aria-label="Command"
          data-testid="terminal-input"
          value={value}
          disabled={disabled || busy}
          placeholder={placeholder}
          style={styles.input}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void submit();
            }
          }}
        />
        <button type="button" data-testid="terminal-run" style={styles.primary} onClick={() => void submit()} disabled={disabled || busy}>
          {busy ? "Running…" : "Run"}
        </button>
      </div>
    </section>
  );
}

/**
 * Convenience: run one command through an ExecutionBackend and print the result
 * into the buffer. Streaming backends (webcontainer/pyodide) can push chunks via
 * onUpdate; this helper at least surfaces the final stdout/stderr.
 */
export async function runCommandToBuffer(
  backend: ExecutionBackend,
  command: string,
  buffer: TerminalBuffer,
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<void> {
  buffer.pushLine("command", `$ ${command}`);
  // 懒启动后端（契约里的可选 boot()）：首次执行时才拉起运行时
  // （Pyodide 首次要从 /proxy/pyodide 拉 5+ 个资源，不能阻塞首屏）。
  if (!backend.ready && backend.boot) {
    buffer.pushLine("system", `backend ${backend.id} 首次执行，正在启动运行时…`);
    await backend.boot();
  }
  if (!backend.ready) {
    buffer.pushLine("system", `backend ${backend.id} 尚未就绪`);
    return;
  }
  const result = await backend.run(command, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  if (result.stdout) buffer.append("stdout", result.stdout);
  if (result.stderr) buffer.append("stderr", result.stderr);
  if (result.truncated.stdout || result.truncated.stderr) {
    const reason = result.truncated.reason === "backend" ? "运行时安全上限" :
      result.truncated.reason === "quota" ? "存储配额" : "输出上限";
    buffer.pushLine("system", `（输出已截断，原因：${reason}，保留尾部）`);
  }
  // 超时/取消必须可见，并保留可对账的退出码。
  if (result.timedOut) {
    buffer.pushLine("stderr", `超时：执行超过 ${options.timeoutMs ?? "后端默认"} ms，已终止运行时（退出码 124，部分输出保留）`);
  } else if (result.cancelled) {
    buffer.pushLine("stderr", "已取消：执行被中止，运行时已终止（退出码 130）");
  }
  buffer.pushLine("system", `exit ${result.exitCode ?? "null"} · ${result.durationMs}ms`);
}

const styles = {
  root: { font: "13px/1.45 ui-monospace, monospace", border: "1px solid var(--oa-border-strong,#b8b8b8)", borderRadius: 8, overflow: "hidden", background: "var(--oa-code-bg,#ececec)", color: "var(--oa-code-text,#262626)" } as const,
  header: { display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", background: "var(--oa-surface-3,#dedede)", borderBottom: "1px solid var(--oa-border-strong,#b8b8b8)" } as const,
  dot: { width: 10, height: 10, borderRadius: 5, background: "var(--oa-success,#476b4f)", display: "inline-block" } as const,
  title: { margin: 0, fontSize: 13, flex: 1 } as const,
  muted: { color: "var(--oa-text-muted,#5c5c5c)", fontSize: 12 } as const,
  screen: { margin: 0, minHeight: 160, maxHeight: 320, overflow: "auto", padding: "8px 10px", fontFamily: "ui-monospace, monospace", fontSize: 12 } as const,
  line: { display: "flex", gap: 6, whiteSpace: "pre-wrap" as const } as const,
  prompt: { color: "var(--oa-text-muted,#5c5c5c)", userSelect: "none" as const } as const,
  // Long one-line payloads (tool JSON, eval reports) wrap instead of forcing
  // the terminal into horizontal scrolling.
  text: { flex: 1, minWidth: 0, overflowWrap: "anywhere" as const, wordBreak: "break-word" as const } as const,
  stdout: { color: "var(--oa-code-text,#262626)" } as const,
  stderr: { color: "var(--oa-error,#7c4a4a)" } as const,
  system: { color: "var(--oa-accent,#4f6f6a)" } as const,
  command: { color: "var(--oa-success,#476b4f)" } as const,
  inputRow: { display: "flex", alignItems: "center", gap: 6, padding: "6px 10px", background: "var(--oa-surface-3,#dedede)", borderTop: "1px solid var(--oa-border-strong,#b8b8b8)" } as const,
  input: { flex: 1, minWidth: 0, padding: "5px 8px", borderRadius: 6, border: "1px solid var(--oa-border-strong,#b8b8b8)", background: "var(--oa-code-bg,#ececec)", color: "inherit", font: "inherit" } as const,
  button: { padding: "4px 8px", borderRadius: 6, border: "1px solid var(--oa-border-strong,#b8b8b8)", background: "transparent", color: "inherit", cursor: "pointer", font: "inherit" } as const,
  primary: { padding: "4px 10px", borderRadius: 6, border: "1px solid var(--oa-accent-border,#b5c1be)", background: "var(--oa-accent-bg,#e7eded)", color: "var(--oa-accent,#4f6f6a)", cursor: "pointer", font: "inherit" } as const,
};

export default Terminal;