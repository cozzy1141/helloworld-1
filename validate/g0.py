"""G0：不跑代码，只用元数据把「明显不值得跑」的筛掉，给每个策略打可行性标签。

依据全部来自爬虫已落库的字段（``stats_json`` / ``inputs`` / ``decl_type`` / ``pine_version``），
零成本、毫秒级，可以先对 5491 条全量跑一遍，把算力留给有希望的。

标签语义
--------
``keep``        通过预筛，进 G1 实跑
``skip_ver``    v4 及更早：PineTS 吃不了，要转换（成本高，先放一边）
``skip_not_strategy``  源码声明不是 strategy（站点分类不可信）
``skip_no_orders``     没有 strategy.entry/order/close 任何下单函数 —— 画图工具，不是策略
``flag_htf``    有 request.security（多周期）：**不排除**，但重绘/未来函数风险高，单列观察
``flag_heavy``  inputs>40 或 下单点>6：过拟合与实现偏差风险高（也不排除）
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field

# 能真正产生订单的 Pine 函数
ORDER_FNS = (
    "strategy.entry", "strategy.order", "strategy.exit", "strategy.close",
    "strategy.close_all", "strategy.cancel", "strategy.cancel_all",
)


@dataclass
class G0Row:
    part: str
    uuid: str
    name: str
    decl_type: str
    pine_version: int
    inputs: int
    file_path: str
    verdict: str
    reasons: list[str] = field(default_factory=list)
    order_calls: int = 0
    htf_calls: int = 0
    plots: int = 0
    flags: list[str] = field(default_factory=list)

    @property
    def keep(self) -> bool:
        # flag_* 是「放行但打标」，不是排除
        return self.verdict == "keep" or self.verdict.startswith("flag_")


def _as_int(v) -> int:
    try:
        return int(v or 0)
    except (TypeError, ValueError):
        return 0


def prescreen(conn, min_version: int = 5) -> list[G0Row]:
    rows: list[G0Row] = []
    cur = conn.execute(
        "SELECT part, uuid, name, decl_type, pine_version, inputs, stats_json, file_path"
        " FROM scripts WHERE source_len > 0 ORDER BY likes DESC"
    )
    for r in cur:
        stats = {}
        try:
            stats = json.loads(r["stats_json"] or "{}")
        except json.JSONDecodeError:
            pass
        orders = sum(_as_int(stats.get(k)) for k in ORDER_FNS)
        htf = _as_int(stats.get("request.security"))
        ver = _as_int(r["pine_version"])
        reasons: list[str] = []

        if r["decl_type"] != "strategy":
            verdict = "skip_not_strategy"
            reasons.append(f"decl_type={r['decl_type'] or '?'}")
        elif orders == 0:
            verdict = "skip_no_orders"
            reasons.append("无 strategy.entry/order/exit/close")
        elif ver and ver < min_version:
            verdict = "skip_ver"
            reasons.append(f"//@version={ver}")
        else:
            verdict = "keep"

        plots = _as_int(stats.get("plot")) + _as_int(stats.get("plotshape"))
        heavy = _as_int(r["inputs"]) > 40 or orders > 6

        # flag_* 才是真正的「放行但打标」标签。老实现里那句
        # `verdict if not flags or verdict != "keep" else "keep"` 恒等于原 verdict，
        # 文档写的 flag_htf / flag_heavy 从来没有产生过。
        flags: list[str] = []
        if verdict == "keep" and htf:
            verdict = "flag_htf"
            flags.append(f"request.security×{htf}")
        elif verdict == "keep" and heavy:
            verdict = "flag_heavy"
            flags.append(f"inputs={_as_int(r['inputs'])}/下单点×{orders}")
        if htf and "flag_htf" not in verdict:
            flags.append(f"request.security×{htf}")
        if heavy and "flag_heavy" not in verdict:
            flags.append(f"inputs={_as_int(r['inputs'])}/下单点×{orders}")
        if plots == 0:
            flags.append("无 plot（纯信号脚本？）")
        if flags:
            reasons.append("风险:" + "、".join(flags))

        rows.append(G0Row(
            part=r["part"], uuid=r["uuid"], name=r["name"],
            decl_type=r["decl_type"] or "", pine_version=ver,
            inputs=_as_int(r["inputs"]), file_path=r["file_path"] or "",
            verdict=verdict, reasons=reasons, order_calls=orders, htf_calls=htf,
            plots=plots, flags=flags,
        ))
    return rows


def summarize(rows: list[G0Row]) -> dict:
    out: dict[str, int] = {}
    for r in rows:
        out[r.verdict] = out.get(r.verdict, 0) + 1
    flagged = sum(1 for r in rows if any(x.startswith("风险:") for x in r.reasons))
    out["_total"] = len(rows)
    out["_flagged_but_kept"] = flagged
    out["_no_plots"] = sum(1 for r in rows if r.plots == 0 and r.keep)
    return out
