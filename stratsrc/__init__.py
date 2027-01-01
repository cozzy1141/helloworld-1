"""策略来源抓取（多站点）：统一模型 + 发现/取源 + SQLite 索引。

与 ``tvscrape`` 的分工
----------------------
``tvscrape`` 只做 TradingView 一条链路（含 Pine 解析、`scripts` 表）。
本包做**站外来源**，判据与落库字段按 ``STRATEGY_SITES.md`` 的统一表设计，
两者可以用 ``source_site`` 并到同一份语料里，但**不共享表**（避免污染 tv.db）。

三条硬纪律（来自实测踩坑，写在代码里而不是文档里）
--------------------------------------------------
1. **不凭标题判策略**：只有声明行（``strategy(`` / ``IStrategy`` / ``OnTick`` …）算数，
   标题关键词只写进 ``kind_hint``，不覆盖 ``decl_kind``。
2. **没有源码就不是策略**：``has_source=0`` 的行可以入库（当年录/种子），
   但下游必须能一眼筛掉 —— 因此它是独立列，不是 ``notes`` 里的一句话。
3. **不可达要留证据**：地区限制、403、Cloudflare 都记在 ``access`` 列，
   下次不用重试；这不是"站点没内容"。
"""

__version__ = "0.1.0"

from .model import Row, classify, code_blocks, hint_kind  # noqa: F401
from .store import Store  # noqa: F401

__all__ = ["Row", "Store", "classify", "code_blocks", "hint_kind", "__version__"]
