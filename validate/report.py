"""报告层：把 W1/W2 的 JSON 变成人能做决策的 markdown。"""

from __future__ import annotations

from . import stats as st


def _f(v, nd=2, suffix="") -> str:
    if v is None or (isinstance(v, float) and v != v):
        return "—"
    if isinstance(v, float):
        return f"{v:,.{nd}f}{suffix}"
    return f"{v}{suffix}"


def verdict(card: dict) -> tuple[str, str]:
    """给每条策略一个结论 + 理由。故意保守：宁杀错，不放过。"""
    m = card["metrics"]
    trades = m.get("trades", 0)
    if card.get("ruin"):
        return "淘汰", "本金亏光（爆仓）"
    if card.get("ruin_mtm"):
        return "淘汰", "持仓期盯市击穿本金（盘中早该强平，已实现曲线看不出来）"
    if trades < 20:
        return "样本不足", f"{trades} 笔 < 20"
    if m.get("sharpe", 0) <= 0:
        return "淘汰", "扣成本后 Sharpe ≤ 0"
    if card.get("random_percentile", 0) < 95:
        return "淘汰", f"随机入场分位 {card['random_percentile']:.0f}% < 95%"
    if card.get("costs", {}).get("harsh", {}).get("return_pct", 0) <= 0:
        return "淘汰", "悲观成本档转亏"
    if card.get("dsr", 0) < 0.95:
        return "待定", f"DSR {card['dsr']:.2f} < 0.95（多重检验未过）"
    return "候选", "过随机基准 + 悲观成本 + DSR"


def render_w2(out: dict) -> str:
    meta, cards = out["meta"], out["cards"]
    L: list[str] = []
    A = L.append
    A("# W2 报告：真实成本重放 + 统计门\n")
    syms = meta.get("symbols") or [meta.get("symbol")]
    A(f"- 标的：**{meta.get('interval')}**，每条策略跑在**它自己声明的标的**上（"
      + ", ".join(str(s) for s in syms if s) + f"），窗口 {meta.get('bars')} 根，"
      f"本金 {meta.get('capital', 0):,.0f} U")
    skipped = meta.get("skipped_symbol") or []
    if skipped:
        names = sorted({s.get("decl_symbol") or "" for s in skipped})
        A(f"- **没复现的 {len(skipped)} 条**（手上没有对应行情）："
          + ", ".join(n for n in names if n)[:200]
          + " —— 这些不进统计门，也不允许写成「策略无效」")
    A(f"- 测试策略数 N = **{meta.get('n_trials')}**（进入统计门 {meta.get('n_tests')} 条；"
      f"横截面 Sharpe 中位数 {meta.get('sharpe_median', '—')}，稳健 σ = {meta.get('sr_std')}）；"
      f"**E[max Sharpe] ≈ {meta.get('expected_max_sharpe')}**（挑最好的必然这么虚高）")
    thr = meta.get("bh_threshold")
    A(f"- 随机入场基准 {meta.get('n_sims')} 次；BH-FDR "
      + (f"阈值 p ≤ {thr}" if thr else f"**无通过**（最小 p = {meta.get('min_p')}）") + "\n")

    if not cards:
        A("> 没有策略拿到足够成交，无法做统计。")
        return "\n".join(L) + "\n"

    A("## 排名表（按扣成本后 Sharpe）\n")
    A("| 结论 | 标的 | Sharpe | 收益% | 回撤%(已实现/盯市) | 笔数 | 胜率% | 盈亏比 | 成本/换手bp | 随机分位 | p | p(按笔) | DSR | 策略 |")
    A("|:--|:--|--:|--:|:--|--:|--:|--:|--:|--:|--:|--:|--:|:--|")
    rows = sorted(cards, key=lambda c: -c["metrics"].get("sharpe", -99))
    for c in rows:
        m = c["metrics"]
        v, why = verdict(c)
        if c.get("ruin"):
            v, why = "淘汰", "本金亏光（爆仓）"
        kind = c.get("symbol_kind")
        sym = f"{c.get('decl_symbol') or '—'}→{c.get('data_symbol')}"
        if kind == "proxy":
            sym += "\*"
        elif kind == "missing":
            sym += "(未复现)"
        A(f"| **{v}** | {sym} | {_f(m.get('sharpe'))} | {_f(m.get('total_return_pct'))} | "
          f"{_f(c.get('max_dd_pct_realized'), 1)}/{_f(c.get('max_dd_pct_mtm'), 1)} | "
          f"{m.get('trades')} | "
          f"{_f(m.get('win_rate'), 1)} | {_f(m.get('profit_factor'))} | "
          f"{_f(c.get('cost_bps'), 2)} | {_f(c.get('random_percentile'), 0)} | "
          f"{_f(c.get('p_value'), 3)} | {_f(c.get('p_trades'), 3)} | "
          f"{_f(c.get('dsr'), 2)} | {c['name'][:36]} |")

    A("\n## 成本敏感度（净利 / 收益%）\n")
    A("| 策略 | 0 成本 | OKX 永续 | 币安现货 | 悲观档 |")
    A("|:--|--:|--:|--:|--:|")
    for c in rows[:15]:
        cells = []
        for k in ("free", "okx_swap_taker", "binance_spot_taker", "harsh"):
            v = c["costs"].get(k) or {}
            cells.append(f"{_f(v.get('net_profit'), 0)} / {_f(v.get('return_pct'), 1)}%")
        A(f"| {c['name'][:36]} | " + " | ".join(cells) + " |")
    A("\n> 一列一列往右看，掉得越快 = 越依赖零成本假设。真实交易看第 2~4 列。")

    A("\n## 随机入场基准（同样的笔数 / 仓位 / 持仓时长 / 成本，随机方向入场 1000 次）\n")
    A("| 策略 | 真实收益% | 随机 p50% | 随机 p95% | 分位 | 判定 |")
    A("|:--|--:|--:|--:|--:|:--|")
    for c in rows[:15]:
        r = c.get("random") or {}
        pct = c.get("random_percentile", 0)
        A(f"| {c['name'][:36]} | {_f(c['costs']['okx_swap_taker']['return_pct'], 2)} | "
          f"{_f(r.get('p50'), 2)} | {_f(r.get('p95'), 2)} | {_f(pct, 0)}% | "
          f"{'有择时能力' if pct >= 95 else '在随机范围内'} |")

    n_pass = sum(1 for c in cards if c.get("dsr", 0) >= 0.95)
    n_rand = sum(1 for c in cards
                 if c.get("random_percentile", 0) >= 95
                 and c["metrics"].get("sharpe", 0) > 0
                 and not c.get("ruin"))
    n_pos = sum(1 for c in cards if c["metrics"].get("sharpe", 0) > 0)
    nat = meta.get("native") or {}
    A(f"\n**三层门的结果：扣成本后 Sharpe>0 的有 {n_pos}/{len(cards)} 条；"
      f"跑赢随机入场 95% 分位的有 {n_rand} 条；通过多重检验（DSR≥0.95）的有 "
      f"{n_pass} 条。**")
    if nat.get("n"):
        A(f"\n只看**同标的子集**（作者发布在就是这批数据的标的，{nat['n']} 条，"
          f"另有 {nat.get('proxy', 0)} 条用代理标的\*）：Sharpe>0 "
          f"{nat.get('sharpe_pos', 0)}/{nat['n']}，BH-FDR 通过 {nat.get('bh_pass', 0)} 条。"
          "别的标的上的结论不能拿来判这些策略的死活。\n")
    A("\n## 统计口径提醒\n")
    A(f"- E[max Sharpe] ≈ {meta.get('expected_max_sharpe')}：从 {meta.get('n_trials')} 个策略里"
      "挑 Sharpe 最高的那个，即便全是噪声，也能挑出这个水平的 Sharpe。所以看 `DSR` 而不是 Sharpe。")
    A("- 样本量：本次窗口约 "
      f"{meta.get('bars', 0)} 根，若为 4h 即 ~{meta.get('bars', 0) * 4 / 24 / 365:.1f} 年；"
      "20 笔以下一律判「样本不足」。")
    A("- 仓位：脚本里 `qty=1` 之类的写法已按本金归一化（见 `scaled` 字段），"
      "否则会出现「一手 BTC 当一手股票」的荒谬收益率。")
    A("- 回撤有两个数：**已实现**（只在平仓时记账）和**盯市**（持仓期按收盘价浮动，"
      "平仓那根补齐到实际净额，两者末值逐位相等）。做空/加仓策略看盯市那个。")
    A("- `p` 用 bar 级 Sharpe + AR(1) 折减后的 n_eff；`p(按笔)` 是**按成交笔** bootstrap。"
      "前者看着更小是因为它假装有几千个独立观测 —— 独立信息量其实受笔数限制，两个一起看。")
    A(f"- 多重检验的分母有两个：DSR/E[max] 用尝试总数 {meta.get('n_trials')}，"
      f"BH-FDR 用进入门的 {meta.get('n_tests')} 条。两个门的分母不同是**故意的**"
      "（BH 只该为真正检验过的假设付代价），报告里分开写清楚。")

    cards_cand = [c for c in rows if verdict(c)[0] in ("候选", "待定")]
    if cards_cand:
        A(f"\n## 报告卡（{len(cards_cand)} 条候选/待定）\n")
        for c in cards_cand:
            m = c["metrics"]
            v, why = verdict(c)
            A(f"### {c['name'][:60]} — {v}")
            A(f"- 依据：{why}")
            A(f"- 绩效：收益 {_f(m.get('total_return_pct'))}%，年化 {_f(m.get('cagr_pct'))}%，"
              f"Sharpe {_f(m.get('sharpe'))}，Sortino {_f(m.get('sortino'))}，"
              f"最大回撤 {_f(m.get('max_dd_pct'))}%，Calmar {_f(m.get('calmar'))}")
            A(f"- 交易：{m.get('trades')} 笔，胜率 {_f(m.get('win_rate'), 1)}%，"
              f"盈亏比 {_f(m.get('profit_factor'))}，平均持仓 {_f(m.get('avg_bars_held'), 1)} 根，"
              f"暴露 {_f(m.get('exposure_pct'), 0)}%")
            A(f"- 成本：换手 {_f(c.get('turnover'), 0)} U，成本 {_f(c.get('cost_bps'), 2)} bp/换手，"
              f"悲观档净利 {_f(c['costs']['harsh']['net_profit'], 0)} U"
              + ("；**已爆仓**" if c.get("ruin") else ""))
            A(f"- 显著性：随机分位 {_f(c.get('random_percentile'), 0)}%，"
              f"p = {_f(c.get('p_value'), 3)}，DSR = {_f(c.get('dsr'), 2)}，"
              f"BH-FDR {'通过' if c.get('bh_pass') else '未过'}")
            A("")
    return "\n".join(L) + "\n"
