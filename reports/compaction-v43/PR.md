# v43 压缩保真度：投影保留头尾 + 确定性事实台帐 + 7 段提示词

分支：`feat/compaction-fidelity-20261118` → 目标 `main`
产物：`public/assets/index-50bb82fe33.js`（由 `scripts/patch_compaction_v43.py` 从 v42 基线生成）

## 问题（有证据）
`__piCompactSource()` 是单向前缀投影：
1. 单条消息硬截断 1400 字符 → 长工具输出（回测日志/堆栈/文件内容）尾部被砍，而
   `FAILED tests/x.py::test_window_reset - assert 31 == 30` 恰好都在尾部；
2. 总额度用完后 `break` 丢弃后续消息 → 后段用户补充（端口 8791 / 复跑命令）一起丢；
3. `jg()` 只有一句「保留目标/决策/文件/未完成/下一步，不超过 500 字」。

真实端点（deepseek-flash）对照：基线压缩后摘要 5 条关键事实只剩 1/5，追问答案 1/5。

## 改法（不动压缩判定）
1. 投影改为「头部锚点 + 最近尾部 + 显式省略标记（条数/字符数）」；单条裁剪保留
   head 1400 + tail 600 并标注省略字符数；
2. 发生裁剪时 `__piCompactV43Facts()` 逐字抽取 paths/cmds/consts/fails/rules/nums，
   生成 `__piCompactV43Digest`（≤1900 字符，分段封顶：rules 430 / cmds 430 /
   fails 470 / paths 300 / consts 200 / nums 80），强制并入摘要——模型漏写也丢不掉；
3. `jg()` 升级为固定 7 段（## 目标 / ## 硬约束 / ## 关键决策 / ## 文件与改动 /
   ## 失败与阻塞 / ## 未完成事项 / ## 下一步）+ 逐字保留清单；
4. 新增 `__piCompactStats`（runs / clipped / droppedMsgs / droppedChars / digestRuns）。

未改动：`Or()` 触发阈值、`sc()` 切点、`Bm()` 会话树。（P15/P16 双产物断言守着。）

## 回测
| 套件 | 结果 |
| --- | --- |
| tests/compaction_v43_backtest.py（离线双产物 20 项） | 20/20 |
| tests/live_compaction_v43.py（真实端点 7 项） | 7/7 |
| compact / budget_guard / budget_ledger / session_accounting / usage_ledger / stream_idle / read_paging / grep / edit / hook / subagent / todo / cache / multisession / longtask / deploy / delivery / ext_conflict / catalog / multisession_ui / offline_edit / proxy_timeout | 全绿 |

关键数据：基线 20236→12312 tok、事实 1/5、追问 1/5；v43 20236→12494 tok、事实 5/5、
上下文 5/5、追问 5/5。无裁剪小历史投影与基线逐字一致（零回归）。

## 遗留（未在本轮处理）
- 摘要（含台帐）自身仍占几百 token，而 `sc()` 只把保留尾部压到 trigger，因此
  `after` 可能略高于 `trigger`（实测 12503 vs 12288）→ 下一轮可能立刻再压一次。
  修法需给压缩目标预留摘要额度，但会改变切点，故留作独立一轮。
- 台帐按正则抽取，非结构化 tool 事件；结构化改造（Cline 的 `summarizeToolActivity`）另开一轮。
