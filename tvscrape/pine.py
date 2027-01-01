"""Pine Script 静态解析：判断到底是不是「策略」，抽出声明参数。

站点把大量 ``indicator(...)`` 也归档成 script_type=strategies，
所以真正做策略筛选必须看源码里的声明行：
``strategy(...)`` 才是可回测的策略，``indicator(...)`` 只是指标。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

DECL_RE = re.compile(r"^\s*(strategy|indicator|library)\s*\((.*)$", re.M)
VERSION_RE = re.compile(r"^\s*//\s*@version\s*=\s*(\d+)", re.M)
INPUT_RE = re.compile(r"\binput\s*(?:\.\s*(\w+))?\s*\(")
BUILTIN_COUNTERS = {
    "alertcondition": re.compile(r"\balertcondition\s*\("),
    "plot": re.compile(r"\bplot\s*\("),
    "plotshape": re.compile(r"\bplotshape\s*\("),
    "strategy.entry": re.compile(r"\bstrategy\.entry\s*\("),
    "strategy.exit": re.compile(r"\bstrategy\.exit\s*\("),
    "strategy.close": re.compile(r"\bstrategy\.close\s*\("),
    "request.security": re.compile(r"\brequest\.security\s*\("),
    "array.new": re.compile(r"\barray\.new"),
    "line.new": re.compile(r"\bline\.new\s*\("),
    "label.new": re.compile(r"\blabel\.new\s*\("),
    "table.new": re.compile(r"\btable\.new\s*\("),
}


@dataclass
class PineMeta:
    version: int = 0
    decl_type: str = ""  # strategy | indicator | library | ""
    decl_name: str = ""
    params: dict = field(default_factory=dict)
    inputs: int = 0
    stats: dict = field(default_factory=dict)
    license: str = ""
    copyright: str = ""

    @property
    def is_strategy(self) -> bool:
        return self.decl_type == "strategy"


def _strip_comments_for_decl(source: str) -> list[str]:
    """返回用于找声明的行序列（去掉行首注释行，但保留行内代码）。"""
    out = []
    for line in source.splitlines():
        s = line.strip()
        if not s or s.startswith("//"):
            out.append("")  # 占位保持行号
            continue
        out.append(line)
    return out


def _split_args(argstr: str) -> list[str]:
    """按顶层逗号切分参数串，忽略字符串/括号内的逗号。"""
    args: list[str] = []
    buf: list[str] = []
    depth = 0
    quote: str | None = None
    esc = False
    for ch in argstr:
        if quote:
            buf.append(ch)
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == quote:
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
            if depth < 0:  # 声明行在行尾截断前就闭合了
                break
            buf.append(ch)
        elif ch == "," and depth == 0:
            args.append("".join(buf).strip())
            buf = []
        else:
            buf.append(ch)
    tail = "".join(buf).strip()
    if tail:
        args.append(tail)
    return args


def _unquote(v: str) -> str:
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        return v[1:-1]
    return v


def parse(source: str) -> PineMeta:
    meta = PineMeta()
    if not source:
        return meta

    m = VERSION_RE.search(source)
    if m:
        meta.version = int(m.group(1))

    for line in source.splitlines()[:80]:
        s = line.strip()
        if s.startswith("//"):
            low = s.lower()
            if "mozilla public license" in low:
                meta.license = "MPL-2.0"
            elif "terms of" in low and "license" in low:
                meta.license = meta.license or s.lstrip("/ ").strip()
            if s.startswith("// ©") or s.startswith("//©"):
                meta.copyright = s.lstrip("/ ").strip()

    # 找声明行（跳过注释），并跨行拼接直到括号闭合
    lines = source.splitlines()
    for idx, line in enumerate(lines):
        dm = DECL_RE.match(line)
        if not dm:
            continue
        kind = dm.group(1)
        chunk = dm.group(2)
        # 正则已吃掉开头的 "("，所以起始深度从 1 算起
        depth = 1 + chunk.count("(") - chunk.count(")")
        j = idx
        while depth > 0 and j + 1 < len(lines) and j - idx < 40:
            j += 1
            chunk += "\n" + lines[j]
            depth += lines[j].count("(") - lines[j].count(")")
        args = _split_args(chunk)
        # 第一个位置参数是脚本名
        if args:
            first = args[0]
            if "=" in first and not first.lstrip().startswith(("\"", "'")):
                meta.decl_name = ""
            else:
                meta.decl_name = _unquote(first.split("//")[0])
        params: dict[str, str] = {}
        for a in args[1:]:
            if "=" not in a:
                continue
            k, v = a.split("=", 1)
            params[k.strip()] = _unquote(v.split("//")[0].strip())
        meta.decl_type = kind
        meta.params = params
        break

    meta.inputs = sum(1 for _ in INPUT_RE.finditer(source))
    for name, rx in BUILTIN_COUNTERS.items():
        n = len(rx.findall(source))
        if n:
            meta.stats[name] = n
    return meta


def slugify(text: str, maxlen: int = 60) -> str:
    s = re.sub(r"[^\w\u4e00-\u9fff\- ]+", "", text).strip()
    s = re.sub(r"[\s_]+", "-", s)
    s = re.sub(r"-{2,}", "-", s).strip("-")
    return (s[:maxlen] or "script").lower()
