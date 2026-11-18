# v44 · 压缩目标预算（compaction target/budget）

## 一句话

压缩不再「只把保留尾部压到 trigger」，而是压到 `target = 0.8×trigger`（强制压缩 0.6），并给摘要自身预留额度；
拿到真实摘要后再按实测 token 把尾部弹性放回。效果：`after ≤ target < trigger` → `Ng(after)=false` →
**下一次请求不再重复压缩**。

## 为什么（真实端点证据，deepseek-flash，cv 16384 / maxTokens 1024 → trigger 12288）

| | 压缩前 | 压缩后 | 触发阈值 | Ng(after) | 下一次请求 |
|---|---|---|---|---|---|
| v43 基线 | 20236 | **12502** | 12288 | **true** | 又发 1 次摘要请求，12502→12332（**收益 170 token，1.4%**） |
| v44 | 20236 | **9549**（target 9830） | 12288 | **false** | **0 次摘要请求** |

v43 的缺陷链：`sc()` 把「保留尾部」正好压到 trigger，摘要自身 token 没算进去 →
`after ≈ trigger + 摘要token` → 每轮 `prepareRequest()` 都判 `Ng()` 为真 → 再压一次；而第二次
`sc()` 只能从上一份摘要里切，`before ≈ after`（零收益），等于把摘要再摘要一遍、每轮白烧一次模型调用。

离线复现（cv 8192 / maxTokens 2048 → trigger 6144，48 个工具块历史）：

```
基线：turn0 7883→6376  turn1 6676→6402  turn2 6702→6428  turn3 6728→6454  turn4 6754→6480   （5 次请求 5 次压缩）
v44 ：turn0 7883→4876  turn1/2/3/4 不再压缩                                                  （1 次）
只追加用户消息：基线 4 次压缩中 3 次 before === after（零收益）；v44 只压 1 次
```

## 改了什么（只动压缩切点 + 投影安全，不动 `Or()` / `Ng()` / `sc()` / `Dg()` 判定）

1. `__piCompactV44Target(trigger, force)`：自动 `0.8×trigger`，强制（手动/溢出）沿用 v16 的 `0.6×trigger`。
2. `__piCompactV44Reserve(target)`：摘要额度 = `clamp(上次实测摘要 token + 128, 384, 0.4×target)`，
   首压按 `0.28×target`（下限 512）估算；保留尾部切到 `target − reserve`。
3. 摘要到手后按「system + 摘要 + 尾部」实测 token，**把多预留的额度还给尾部**（`rebased`），
   仍超才用 `__piCompactV44Cap` 截断摘要正文（`【确定性事实台帐…】` 段逐字保留）。
4. `__piCompactV44ToolFix`：投影 head/tail 边界可能只留下 `toolResult`、丢掉它的
   `assistant(tool_calls)` 父消息 → OpenAI 兼容上游 400（`tool` 消息必须有前置 `tool_calls`）。
   降级为 `user` 文本，内容不丢。**这是真实端点先暴露出来的**：v44 的切点变化让边界落入这种状态，
   压缩请求 400 → 静默降级成本地摘要（事实没丢，但模型摘要质量没了）。
5. 可观测：`retrim = {target, reserve, keep, rebased, capped, summaryTokens, trimmedTail, afterPredicted, overTarget}`，
   累计量在 `globalThis.__piCompactV44Stat`（runs/capped/overTarget/trimmedTail/last*）。

## 回测

- 离线 `tests/compaction_v44_backtest.py`：**22/22 + 负向 3/3**（双产物对照，复刻 `autoCompact` 三条判定）
- 真实端点 `tests/live_compaction_v44.py`：**8/8**（7 次请求，串行，全部 200）
- 全量回归：compact 21、budget_guard 21、budget_ledger 20、usage_ledger 22、session_accounting 22、
  v43 压缩保真 20、read_paging 42、grep 65、edit 68、hook 14、ext_conflict 11、delivery_check 10、
  cache、multisession 15、multisession_ui 23、subagent 21、catalog、todo 30、stream_idle 26、
  longtask 7、proxy_timeout（src 级）——全绿。
- 夹具修正 1 处（`budget_ledger_v41_backtest.py` T8）：原来把预算写死 `700`，因为 v43 的切点让尾部正好
  吃掉整个 target（10 条 × 70）；v44 修正该缺陷后条数变化。断言改为锚定真实求和（更严格，非放宽）。
- 体积：898,161B → 904,444B（+6,283B / +0.70%），`read_paging` 绝对预算 900,000 → 906,000（已注释实测值）。

## 数据文件

- `compaction_v44.json`：离线双产物对照（含每轮 before/after/target、零收益计数、负向基线）
- `../live-compaction-v44/live_compaction_v44.json`：真实端点（摘要全文、事实命中、请求计数、耗时）

## 已知不足 / 下一轮

1. `reserve` 是「上界 + 弹性放回」，首压仍会多切几条尾部（实测 `trimmedTail` 10~24 条），
   第二次起收敛到实测值；若要首压就精确，需要先算投影再算摘要预算（多一次纯本地估算）。
2. `__piCompactV44Cap` 只在摘要极端超预算时触发；实测未触发（`capped=0`），只有合成用例覆盖。
3. `Ng()` 仍是「超 trigger 才压」，没有 Cline 那样的「接近上限提前压」（`COMPACTION_TRIGGER_RATIO=0.9`
   与 `contextWindow` 联动）；本轮未动，避免改变既有触发语义。
4. 台帐仍是正则抽取（v43 遗留②），未升级为结构化 tool 事件。
