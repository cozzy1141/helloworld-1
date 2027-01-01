"""Pine 执行层：调 node/run_pine.mjs（PineTS）跑原始 .pine，返回结构化结果。

设计取舍
--------
* **不移植、只翻译**：直接喂 TradingView 原脚本，保真度由 PineTS 负责；
* 走子进程而不是常驻服务：崩溃/超时/OOM 都被进程隔离掉，批跑不会一条坏脚本拖垮全批；
* 每个任务带 ``timeout``（PineTS 0.13.x 没有 setExecutionTimeout，只能靠进程级超时）；
* Pine 语料里已知的运行期缺口在这里做**可审计的替换**（记进 ``shims`` 字段），
  绝不静默改语义 —— 报告里会显示每个策略被动过哪几处。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
NODE_DIR = os.path.join(REPO, "node")
RUNNER = os.path.join(NODE_DIR, "run_pine.mjs")


# --------------------------------------------------------------------------
# 语料预处理：把 PineTS 还不认识的输入函数换成字面量
# --------------------------------------------------------------------------
def _call_end(code: str, open_idx: int) -> int:
    """从左括号出发找配对右括号（跳过字符串字面量），返回下标或 -1。"""
    depth, i, quote = 0, open_idx, None
    while i < len(code):
        ch = code[i]
        if quote:
            if ch == quote and code[i - 1] != "\\":
                quote = None
        elif ch in "\"'":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _split_args(inner: str) -> list[str]:
    """按顶层逗号切参数（括号/字符串内的逗号不算）。"""
    out, buf, depth, quote = [], [], 0, None
    for ch in inner:
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in "\"'":
            quote = ch
            buf.append(ch)
        elif ch in "([{":
            depth += 1
            buf.append(ch)
        elif ch in ")]}":
            depth -= 1
            buf.append(ch)
        elif ch == "," and depth == 0:
            out.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    if buf:
        out.append("".join(buf).strip())
    return [a for a in out if a]


_ARG_RE = re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(.+)$", re.S)


def _literal_arg(args: list[str], names: tuple[str, ...]) -> str | None:
    """取 defval/第一个位置参数的字面量（去引号）。命名参数优先 names 顺序。"""
    named = {}
    positional = []
    for a in args:
        m = _ARG_RE.match(a)
        if m:
            named[m.group(1)] = m.group(2).strip()
        else:
            positional.append(a)
    for n in names:
        if n in named:
            return named[n].strip("\"'")
    if positional:
        return positional[0].strip("\"'")
    return None


def _rewrite_input_call(code: str, fn: str, names: tuple[str, ...],
                        fallback: str | None) -> tuple[str, int]:
    """把 ``input.timeframe(...)`` / ``input.symbol(...)`` 整段替换成字面量。

    只替换**完整调用**：老实现用正则只吃掉 ``input.timeframe("D"`` 就停，
    会把 ``input.timeframe("D", "HTF")`` 改成 ``"D", "HTF")`` —— 直接语法错误，
    然后被记成「PineTS 不支持」的 transpile 桶，等于自己制造的失败。
    """
    out, pos, n = [], 0, 0
    while True:
        i = code.find(fn + "(", pos)
        if i < 0:
            out.append(code[pos:])
            break
        open_idx = i + len(fn)
        end = _call_end(code, open_idx)
        if end < 0:
            out.append(code[pos:])
            break
        lit = _literal_arg(_split_args(code[open_idx + 1:end]), names)
        if not lit and fallback:
            lit = fallback
        out.append(code[pos:i])
        out.append(f'"{lit}"' if lit else "na")
        pos = end + 1
        n += 1
    return "".join(out), n


#: PineTS ``time(timeframe, session)`` 的会话串解析只认 ``HHMM-HHMM[:1234567]``，
#: 且**小时上界必须 ≤2359**。TradingView 允许 ``0000-2400``（=全天），PineTS
#: 会抛 ``Invalid session specification`` —— 全市场最常见的写死默认值。
_SESSION_END_OF_DAY = re.compile(r"\b\d{2}\d{2}-2400\b")


def _fix_session_literal(value: str) -> str:
    """把 Pine 合法但 PineTS 不认的会话串规整掉（``xxyy-2400`` → ``xxyy-2359``）。"""
    return _SESSION_END_OF_DAY.sub(lambda m: m.group(0)[:-4] + "2359", value)


def _rewrite_input_session(code: str) -> tuple[str, int]:
    """把 ``input.session(defval="...")`` 里 PineTS 不认的会话串改写成等价形式。"""
    out, pos, n = [], 0, 0
    fn = "input.session"
    while True:
        i = code.find(fn + "(", pos)
        if i < 0:
            out.append(code[pos:])
            break
        open_idx = i + len(fn)
        end = _call_end(code, open_idx)
        if end < 0:
            out.append(code[pos:])
            break
        seg = code[i:end + 1]
        new = _fix_session_literal(seg)
        if new != seg:
            n += 1
        out.append(code[pos:i])
        out.append(new)
        pos = end + 1
    return "".join(out), n


def preprocess(code: str, chart_tf: str | None = None,
               chart_symbol: str | None = None) -> tuple[str, list[str]]:
    """返回 (改写后的代码, 应用的 shim 列表)。

    ``chart_tf`` / ``chart_symbol`` 用于 ``defval=''``（=跟随图表）的情况：
    空字符串会让 PineTS 的 ``request.security`` 直接报错，必须换成具体值。
    """
    shims: list[str] = []
    for fn, names, fb, label in (
        ("input.timeframe", ("defval",), chart_tf, "input.timeframe→字面量"),
        ("input.symbol", ("defval",), chart_symbol, "input.symbol→字面量"),
    ):
        if fn not in code:
            continue
        code, n = _rewrite_input_call(code, fn, names, fb)
        shims.append(f"{label}×{n}" if n else f"{fn}（未命中）")
    # 全天会话：PineTS 不认 ``2400`` 这个结束点（时间范围的语义完全等价）。
    code, n = _rewrite_input_session(code)
    if n:
        shims.append(f"input.session 全天→2359×{n}")
    return code, shims


def pine_version(code: str) -> int:
    m = re.search(r"//\s*@version\s*=\s*(\d+)", code[:500])
    return int(m.group(1)) if m else 0


def decl_type(code: str) -> str:
    for kw in ("strategy", "indicator", "library"):
        if re.search(rf"^\s*{kw}\s*\(", code, re.M):
            return kw
    return ""


# --------------------------------------------------------------------------
@dataclass
class RunResult:
    script: str
    ok: bool = False
    kind: str = ""          # ok / zero_trades / pine_error / timeout / version_skip
    error: str = ""
    error_kind: str = ""
    error_stack: list[str] = field(default_factory=list)
    bars: int = 0
    trades: list[dict] = field(default_factory=list)
    open_trades: list[dict] = field(default_factory=list)
    pine: dict = field(default_factory=dict)
    plots: dict = field(default_factory=dict)
    shims: list[str] = field(default_factory=list)
    ltf_used: dict = field(default_factory=dict)
    elapsed_ms: int = 0
    version: int = 0

    @property
    def trade_count(self) -> int:
        return len(self.trades)

    @property
    def position(self) -> int:
        """脚本在当前最后一根 bar 上的持仓方向：1 多 / -1 空 / 0 空仓。"""
        if self.open_trades:
            size = self.open_trades[-1].get("size") or 0
            return 1 if size > 0 else (-1 if size < 0 else 0)
        return 0


def node_available() -> bool:
    return shutil.which("node") is not None and os.path.exists(os.path.join(NODE_DIR, "node_modules", "pinets"))


def dump_candles(candles: list[dict], path: str | None = None) -> str:
    """把 K 线序列化到文件，返回路径。

    同一个窗口跑几十个脚本时，重复序列化几 MB 的 JSON 是纯浪费；
    调用方先 dump 一次，再通过 ``candles_file`` 传给 run_pine / run_many。
    """
    if path is None:
        fd, path = tempfile.mkstemp(prefix="pinecandles-", suffix=".json")
        os.close(fd)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(candles, fh, separators=(",", ":"))
    return path


def run_pine(pine_path: str, candles: list[dict], timeout: float = 120.0,
             max_loops: int | None = 10_000_000, with_plots: bool = False,
             min_version: int = 5, lib_dir: str | None = None,
             chart_tf: str | None = None, chart_symbol: str | None = None,
             candles_file: str | None = None,
             ltf: dict[str, list[dict]] | None = None) -> RunResult:
    """跑单个 .pine。任何失败都转成 RunResult，不抛异常。"""
    with open(pine_path, encoding="utf-8", errors="replace") as fh:
        raw = fh.read()
    res = RunResult(script=pine_path, version=pine_version(raw))

    if res.version and res.version < min_version:
        res.kind = "version_skip"
        res.error = f"//@version={res.version}（PineTS 只吃 v5/v6）"
        return res

    code, shims = preprocess(raw, chart_tf=chart_tf, chart_symbol=chart_symbol)
    res.shims = shims

    tmp = tempfile.mkdtemp(prefix="pinejob-")
    try:
        code_path = os.path.join(tmp, "s.pine")
        out_path = os.path.join(tmp, "o.json")
        job_path = os.path.join(tmp, "job.json")
        with open(code_path, "w", encoding="utf-8") as fh:
            fh.write(code)
        # 复用调用方预先 dump 好的 K 线文件，避免每个脚本重复写几 MB
        candles_path = candles_file or os.path.join(tmp, "c.json")
        if not candles_file:
            with open(candles_path, "w", encoding="utf-8") as fh:
                json.dump(candles, fh, separators=(",", ":"))
        job = {"code": code_path, "candles": candles_path, "out": out_path,
               "with_plots": with_plots}
        # 关键：不传 symbol/timeframe 时 PineTS 的 timeframe 与 syminfo.tickerid 是
        # undefined，所有 request.security 都会报 "Invalid value of the 'timeframe'"
        if chart_symbol:
            job["symbol"] = f"BINANCE:{chart_symbol.upper().replace('-', '')}"
        if chart_tf:
            job["timeframe"] = chart_tf
        if ltf:
            # 更低周期的 K 线（如 "5"）：落文件，provider 自己聚合到目标周期
            job["ltf"] = {}
            for tf_key, rows_ in ltf.items():
                p_ltf = os.path.join(tmp, f"ltf_{tf_key}.json")
                with open(p_ltf, "w", encoding="utf-8") as fh:
                    json.dump(rows_, fh, separators=(",", ":"))
                job["ltf"][str(tf_key)] = p_ltf
        if lib_dir:
            job["lib_dir"] = os.path.abspath(lib_dir)
        if max_loops:
            job["max_loops"] = max_loops
        job["timeout_ms"] = int(timeout * 1000 * 0.8)
        with open(job_path, "w", encoding="utf-8") as fh:
            json.dump(job, fh)

        t0 = time.time()
        try:
            proc = subprocess.run(
                ["node", RUNNER, job_path],
                cwd=NODE_DIR, capture_output=True, timeout=timeout,
                env={**os.environ, "NODE_OPTIONS": "--max-old-space-size=2048"},
            )
        except subprocess.TimeoutExpired:
            res.kind = "timeout"
            res.elapsed_ms = int((time.time() - t0) * 1000)
            res.error = f"超过 {timeout:.0f}s 未结束（{len(candles)} 根）"
            return res
        outcome = None
        if os.path.exists(out_path):
            with open(out_path, encoding="utf-8") as fh:     # 别裸 open，句柄会漏
                outcome = json.load(fh)
        if outcome is None:
            res.kind = "pine_error"
            res.error = (proc.stderr or proc.stdout or b"").decode("utf-8", "replace")[-600:]
            res.error_kind = "no_output"
            return res

        res.elapsed_ms = outcome.get("elapsed_ms") or int((time.time() - t0) * 1000)
        res.bars = outcome.get("bars", 0)
        if outcome.get("ltf_used"):
            res.ltf_used = outcome["ltf_used"]
        if outcome.get("ok"):
            res.ok = True
            res.trades = outcome.get("trades") or []
            res.open_trades = outcome.get("open_trades") or []
            res.pine = outcome.get("pine") or {}
            res.plots = outcome.get("plots") or {}
            res.kind = "ok" if res.trades else "zero_trades"
        else:
            res.kind = "pine_error"
            res.error = outcome.get("error", "")[:800]
            res.error_kind = outcome.get("error_kind", "")
            res.error_stack = outcome.get("error_stack") or []
        return res
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def classify_error(msg: str, kind: str) -> str:
    """把 PineTS 的报错压成可聚类的桶名（报告里的"缺口清单"就靠它）。"""
    m = (msg or "").lower()
    if kind == "timeout":
        return "timeout"
    if "import resolver" in m or "imports \"" in m:
        return "needs_lib"
    if "无法提供更低周期" in (msg or ""):
        return "needs_ltf"
    if "无行情数据" in (msg or "") or "无标的元信息" in (msg or ""):
        return "missing_symbol"
    if "transpile" in m or "unexpected token" in m or "unexpected end" in m:
        return "transpile"
    if "session specification" in m:
        return "session"
    if "timeframe" in m:
        return "htf"
    if "maximum loop" in m or "loop budget" in m or "maxloops" in m:
        return "too_heavy"
    if "is not defined" in m:
        return "undefined_ref"
    if "not a function" in m:
        return "unsupported_method"
    return "other"


def run_many(tasks: list[tuple[str, list[dict]]], jobs: int = 4, **kw) -> list[RunResult]:
    """并发跑多个（策略, K 线）。tasks = [(pine_path, candles), ...]。"""
    if not tasks:
        return []
    if not node_available():
        raise RuntimeError("node/pinets 未就绪：先 `cd node && npm install`")
    # 同一个窗口只序列化一次（tasks 里的 candles 通常完全相同）；按内容定位，不按 id()
    cache: dict[tuple, str] = {}
    tmp_files: list[str] = []
    lock = threading.Lock()

    def _key(candles: list[dict]) -> tuple:
        if not candles:
            return (0,)
        # 以前用 candles[0].get("time")：payload 的字段是 openTime，取不到 → 恒为 None，
        # 不同标的/周期只要长度一样就撞同一个缓存文件。
        return (len(candles), candles[0].get("openTime"), candles[-1].get("openTime"),
                candles[0].get("close"), candles[-1].get("close"))

    try:
        def one(t):
            candles = t[1]
            if "candles_file" in kw:
                return run_pine(t[0], candles, **kw)
            key = _key(candles)
            with lock:
                path = cache.get(key)
                if path is None:
                    path = dump_candles(candles)
                    cache[key] = path
                    tmp_files.append(path)
            return run_pine(t[0], candles, candles_file=path, **kw)

        with ThreadPoolExecutor(max_workers=max(1, jobs), thread_name_prefix="pine") as ex:
            return list(ex.map(one, tasks))
    finally:
        for path in tmp_files:
            try:
                os.remove(path)
            except OSError:
                pass
