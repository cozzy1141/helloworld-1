"""统一行模型：跨语言**声明识别** + HTML→代码块提取。

为什么不能看标题
----------------
TradingView 把大量 ``indicator(...)`` 也归档进 ``script_type=strategies``；
ProRealCode 全部挂在 ``/prorealtime-indicators/`` 路径下，但其中约 95% 的帖子正文带
``DEFPARAM`` 这类可回测代码。所以判定顺序固定为：

    decl_kind（强声明）  >  kind_hint（标题关键词，只作提示）  >  unknown

``decl_kind`` 取值：
    strategy   有明确"策略"声明
    indicator  有明确"指标"声明
    library    有库声明（Pine ``library(``）
    code       语言可判定但性质不可判定（如 ProRealTime 的 ``DEFPARAM``）
    unknown    没认出来
"""

from __future__ import annotations

import html as _html
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

# (lang, kind, 正则) —— 顺序即优先级：先强声明，后宽信号
DECLS: tuple[tuple[str, str, re.Pattern[str]], ...] = (
    ("pine", "strategy", re.compile(r"^[ \t]*strategy\s*\(", re.M)),
    ("pine", "indicator", re.compile(r"^[ \t]*indicator\s*\(", re.M)),
    ("pine", "library", re.compile(r"^[ \t]*library\s*\(", re.M)),
    # freqtrade / 通用量化框架
    ("python", "strategy", re.compile(r"class\s+\w+\s*\(\s*IStrategy\s*\)")),
    ("python", "strategy", re.compile(r"^[ \t]*def\s+populate_indicators\s*\(", re.M)),
    # jesse
    ("python", "strategy", re.compile(r"^[ \t]*def\s+(?:should_long|go_long)\s*\(", re.M)),
    # MetaTrader
    ("mql", "strategy", re.compile(r"\bvoid\s+OnTick\s*\(")),
    ("mql", "indicator", re.compile(r"\b(?:int|void)\s+OnCalculate\s*\(")),
    ("mql", "code", re.compile(r"\bvoid\s+OnStart\s*\(")),  # 脚本：能跑，但不是可回测策略
    # ProRealTime：DEFPARAM 只证明"这是能跑的代码"，策略/指标都有可能
    ("prorealtime", "code", re.compile(r"^[ \t]*(?:DEFPARAM|TIMEFRAME)\b", re.M)),
    ("prorealtime", "code", re.compile(r"^[ \t]*IF\b.*\bTHEN\b", re.M)),
)

_HINT_STRATEGY = re.compile(
    r"strateg|system|backtest|algo|robot|\bEA\b|expert advisor|scalp|grid|martingale|"
    r"breakout|mean reversion|momentum|rotation|allocation",
    re.I,
)
_HINT_INDICATOR = re.compile(
    r"indicat|oscillator|\bband|average|\bRSI\b|\bMACD\b|stochastic|bollinger|"
    r"channel|pivot|\bEMA\b|\bSMA\b|wave|histogram",
    re.I,
)
_HINT_SCREENER = re.compile(r"screener|scanner", re.I)

_PRE = re.compile(r"<pre[^>]*>(.*?)</pre>", re.S | re.I)
_CODE = re.compile(r"<code[^>]*>(.*?)</code>", re.S | re.I)
_TAG = re.compile(r"<[^>]+>")
_WS = re.compile(r"[ \t\u00a0]+")
_NS = re.compile(r"\n{3,}")


def clean_text(markup: str) -> str:
    """HTML 片段 → 可读文本（去标签、解实体、压空白）。"""
    text = _html.unescape(_TAG.sub(" ", markup or ""))
    text = _WS.sub(" ", text)
    return _NS.sub("\n\n", text).strip()


def code_blocks(markup: str) -> list[str]:
    """抽出 ``<pre>`` / ``<code>`` 里的代码文本（去标签后的原文，保留换行）。"""
    out: list[str] = []
    for pat in (_PRE, _CODE):
        for raw in pat.findall(markup or ""):
            txt = _html.unescape(_TAG.sub("", raw)).strip()
            if txt:
                out.append(txt)
    return out


_CODEISH = re.compile(
    r"(?m)^[ \t]*(?:DEFPARAM|TIMEFRAME|IF\b.*\bTHEN|strategy\s*\(|indicator\s*\(|"
    r"library\s*\(|import\s|from\s+\w+\s+import|class\s+\w+|def\s+\w+|"
    r"(?:void|int|double|bool)\s+\w+\s*\()"
)


def code_text(markup: str, *, min_len: int = 20) -> str:
    """从 HTML 抽"像代码"的块：去重（``<pre>`` 内常嵌 ``<code>`` 导致重复）+
    丢掉行内短片段（正文里的 ``<code>x</code>``）。

    比 :func:`code_blocks` 更严格，用于落盘与 ``has_source`` 判定。
    """
    seen: set[str] = set()
    keep: list[str] = []
    for block in code_blocks(markup):
        text = block.strip()
        if len(text) < min_len or text in seen:
            continue
        if not _CODEISH.search(text):
            continue
        seen.add(text)
        keep.append(text)
    return "\n\n".join(keep)


def classify(text: str) -> tuple[str, str, str]:
    """返回 ``(lang, kind, evidence)``；evidenc 是命中的那行声明，便于人工复核。"""
    if not text:
        return "", "unknown", ""
    for lang, kind, pat in DECLS:
        m = pat.search(text)
        if m:
            line = m.group(0).strip()
            return lang, kind, line[:120]
    return "", "unknown", ""


def hint_kind(title: str) -> str:
    """标题关键词只作**提示**，永远不覆盖 ``decl_kind``。"""
    t = title or ""
    if _HINT_SCREENER.search(t):
        return "screener"
    if _HINT_STRATEGY.search(t):
        return "strategy"
    if _HINT_INDICATOR.search(t):
        return "indicator"
    return ""


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass
class Row:
    """一行 == 一个可寻址的策略条目（站点 + 站点内 ID 唯一）。"""

    source_site: str
    source_id: str
    url: str
    title: str = ""
    author: str = ""
    lang: str = ""
    decl_kind: str = "unknown"
    decl_line: str = ""
    kind_hint: str = ""
    has_source: int = 0
    access: str = "public"      # public | login | paid | blocked | abstract
    blob_path: str = ""
    http_status: int = 0
    notes: str = ""
    fetched_at: str = field(default_factory=now_utc)
    # 源码正文：只用于落盘，不进 DB、不进导出
    code_text: str = field(default="", repr=False, compare=False)

    def __post_init__(self) -> None:
        self.source_id = str(self.source_id)
        self.title = _html.unescape(self.title or "").strip()

    @classmethod
    def from_code(
        cls,
        *,
        source_site: str,
        source_id: str | int,
        url: str,
        title: str = "",
        author: str = "",
        code: str = "",
        forced_lang: str = "",
        **kw: Any,
    ) -> "Row":
        """用一段代码建行：分类结论全部由 :func:`classify` 给，不手填。"""
        lang, kind, evidence = classify(code) if code else ("", "unknown", "")
        # has_source 的语义是「我们拿到了源码」，不是「源码够长能用」：
        # 认出语言声明就算拿到（再短的 Pine 也仍然是 Pine），否则要求正文足够长。
        body = (code or "").strip()
        has_source = 1 if body and (lang or len(body) >= 40) else 0
        return cls(
            source_site=source_site,
            source_id=source_id,
            url=url,
            title=title,
            author=author,
            lang=lang or forced_lang,
            decl_kind=kind,
            decl_line=evidence,
            kind_hint=hint_kind(title),
            has_source=has_source,
            code_text=code,
            **kw,
        )

    def as_dict(self) -> dict[str, Any]:
        return {k: v for k, v in self.__dict__.items() if k != "code_text"}
