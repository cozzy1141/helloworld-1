"""验证结果的输入指纹（G1/W2 结果级缓存用）。

照抄 ``validate/stability.py`` 的 ``params_fingerprint`` 模式（sha256 逐项 feed），
只是把「哪些字段算输入」抽成公共函数，供 G1 与 W2 共用；stability 的现有实现
保持原样不动（它有自己的口径，别在这里重构）。

原则：**只有能改变判定结果的输入才纳入指纹**。

* 纳入：策略源码**内容**、数据窗口、图表格口/标的、census 参数、该策略引用的
  社区库内容、执行器版本（``pine_run.py``/node 侧脚本/pinets/node）。
* 不纳入：``jobs``（只影响并行度）、日志、输出路径 —— 它们不改变结果，
  不该让缓存失效。

为什么源码用内容 hash 而不是 mtime：fetch 会重写 ``.pine`` 文件，mtime 变了
内容可能一字未改，用 mtime 会让缓存永久失效。

失效的安全阀是 ``--no-cache``：任何怀疑缓存污染的地方，一键全量重跑。
"""

from __future__ import annotations

import functools
import hashlib
import json
import os
import subprocess

#: 指纹口径版本。**改动本模块的字段取舍时必须 +1**，否则旧缓存会以新口径命中。
FINGERPRINT_VERSION = 1

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NODE_DIR = os.path.join(REPO_ROOT, "node")

#: 执行器相关源码：任一改动都可能改变 kind / trade_list。
#: 注意不含 g1.py / w2.py 本身——那是「判定口径」，由 FINGERPRINT_VERSION 管。
ENGINE_SOURCES = (
    os.path.join("validate", "pine_run.py"),
    os.path.join("validate", "data.py"),
    os.path.join("validate", "libs.py"),
    os.path.join("node", "run_pine.mjs"),
    os.path.join("node", "mdata_provider.mjs"),
)


# --------------------------------------------------------------------------
def file_sha256(path: str | None) -> str:
    """文件内容 sha256；不存在/读不了给一个显式哨兵值（不让 None 悄悄变成空串）。"""
    h = hashlib.sha256()
    if not path or not os.path.exists(path):
        return "<missing>"
    try:
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
    except OSError:
        return "<unreadable>"
    return h.hexdigest()


def _digest(items) -> str:
    h = hashlib.sha256()
    for it in items:
        h.update(repr(it).encode("utf-8"))
        h.update(b"\n")
    return h.hexdigest()


def _pinets_version() -> str:
    p = os.path.join(NODE_DIR, "node_modules", "pinets", "package.json")
    try:
        with open(p, encoding="utf-8") as fh:
            return str(json.load(fh).get("version") or "<unknown>")
    except (OSError, ValueError):
        return "<missing>"


def _node_version() -> str:
    try:
        out = subprocess.run(["node", "--version"], capture_output=True, timeout=10)
        return (out.stdout or b"").decode("utf-8", "replace").strip() or "<unknown>"
    except (OSError, subprocess.SubprocessError):
        return "<missing>"


@functools.lru_cache(maxsize=1)
def engine_components() -> tuple[tuple[str, str], ...]:
    """执行器指纹的各项（进程内算一次就够；同一批运行期间不会变）。"""
    items = [(rel, file_sha256(os.path.join(REPO_ROOT, rel))) for rel in ENGINE_SOURCES]
    items.append(("<pinets>", _pinets_version()))
    items.append(("<node>", _node_version()))
    return tuple(items)


def libs_by_script(paths, need: dict[str, list[str]]) -> dict[str, tuple[str, ...]]:
    """``collect_imports()`` 的结果反过来：{脚本路径: (import 串, ...)}。"""
    out: dict[str, list[str]] = {p: [] for p in paths}
    for imp, users in (need or {}).items():
        for p in users:
            lst = out.setdefault(p, [])
            if imp not in lst:
                lst.append(imp)
    return {p: tuple(sorted(v)) for p, v in out.items()}


def lib_components(data_dir: str, libs) -> tuple[tuple[str, str], ...]:
    """每个 import 对应本地库文件的**内容** hash。

    缺失记 ``<missing>``：库从「缺」变「有」时指纹自动变，needs_lib 的失败结果
    不会被永久缓存。版本兜底（``ensure_libs`` 会把别的版本复制成同名文件）
    复制的也是目标路径，内容一变指纹就变，同样安全。
    """
    out: list[tuple[str, str]] = []
    for imp in sorted(set(libs or ())):
        bits = str(imp).split("/")
        if len(bits) != 3:
            out.append((str(imp), "<invalid>"))
            continue
        author, name, ver = bits
        out.append((str(imp), file_sha256(
            os.path.join(data_dir, "pine_libs", author, name, f"{ver}.pine"))))
    return tuple(out)


def trade_signature(result: dict | None) -> tuple:
    """G1 结果对 W2 的输入摘要：kind + 笔数 + 首笔入场 / 末笔出场时间。

    G1 的 trade_list 变了，W2 的输入就变了（长窗口的结论建立在 G1 的成交单上）。
    """
    r = result or {}
    trades = r.get("trade_list") or []

    def _t(trade: dict, key: str) -> int | None:
        v = trade.get(key)
        return int(v) if isinstance(v, (int, float)) else None

    return (r.get("kind") or "", len(trades),
            _t(trades[0], "entry_time") if trades else None,
            _t(trades[-1], "exit_time") if trades else None)


# --------------------------------------------------------------------------
def g1_fingerprint(data_dir: str, *, path: str, window: tuple, chart_tf: str | None,
                   chart_symbol: str | None, libs, params: dict) -> str:
    """G1 单条策略的输入指纹。

    ``window`` = ``(symbol, interval, 首根 openTime, 末根 openTime, 根数)`` ——
    G1 取「最后 N 根」，行情一更新窗口就滑动，只记 bars 会命中过期缓存。
    ``params`` 见 ``g1.census()`` 的 ``cache_params``。
    """
    return _digest([
        ("version", FINGERPRINT_VERSION),
        ("gate", "g1"),
        ("source", file_sha256(path)),
        ("window", tuple(window)),
        ("chart", (chart_tf, chart_symbol)),
        ("params", tuple(sorted((k, repr(v)) for k, v in (params or {}).items()))),
        ("libs", lib_components(data_dir, libs)),
        ("engine", engine_components()),
    ])


def w2_fingerprint(data_dir: str, *, path: str, window: tuple, chart_tf: str | None,
                   chart_symbol: str | None, libs, params: dict,
                   g1: tuple) -> str:
    """W2 单条策略的输入指纹；与 G1 同构，另加 G1 结果的摘要（``g1``）。"""
    return _digest([
        ("version", FINGERPRINT_VERSION),
        ("gate", "w2"),
        ("source", file_sha256(path)),
        ("window", tuple(window)),
        ("chart", (chart_tf, chart_symbol)),
        ("params", tuple(sorted((k, repr(v)) for k, v in (params or {}).items()))),
        ("libs", lib_components(data_dir, libs)),
        ("g1", tuple(g1 or ())),
        ("engine", engine_components()),
    ])


# --------------------------------------------------------------------------
def load_results(path: str) -> dict[str, dict]:
    """读已有的逐条结果（``g1.json`` 的 ``results`` / ``w2_runs.json`` 的 ``results``）。

    文件不存在 / 坏掉一律当「没有缓存」处理——缓存是加速手段，不是数据源，
    读不出来就全量跑，绝不能因为缓存文件损坏让整批失败。
    """
    if not path or not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as fh:
            out = json.load(fh)
    except (OSError, ValueError):
        return {}
    rows = out.get("results") if isinstance(out, dict) else None
    if not isinstance(rows, list):
        return {}
    return {r["uuid"]: r for r in rows
            if isinstance(r, dict) and isinstance(r.get("uuid"), str)}


#: 复用一条缓存结果时必须齐备的字段：缺任何一个都说明那次没跑完，重跑。
CACHEABLE_FIELDS = ("kind", "trades", "trade_list", "pine", "elapsed_ms",
                    "error", "shims", "part", "name", "file", "pine_version")
#: 各道门的额外字段：G1 的 work() 还会记 retried_short（它做短窗口重试），W2 不会。
GATE_EXTRA_FIELDS = {"g1": ("retried_short",), "w2": ()}


def cacheable(result: dict | None, gate: str = "g1") -> bool:
    """缓存结果结构完整性检查（缺字段/空 kind 一律不认）。"""
    if not isinstance(result, dict) or not result.get("kind"):
        return False
    need = CACHEABLE_FIELDS + GATE_EXTRA_FIELDS.get(gate, ())
    return all(k in result for k in need)
