---
kind: investigation
title: unicom-win 真 lane 验收规格（启用门）
status: active
created: 2026-12-24
updated: 2026-12-24
owners: [bridge]
tags: [evidence, unicom-win, windows, acceptance]
---

# unicom-win 真 lane 验收规格（2026-12-24）

## 1. 目的与当前状态

本规格定义常驻 Windows 执行端（canonical backend 名 `unicom`，机器 hostname
`unicom-win`，见 `internal/backendname/backendname.go`）从「停用」转为「可承接
普通 lane 派发」的**启用门**。六道门必须在**同一次验收运行**内全部 PASS，
才允许启用；任一门 FAIL 或 UNKNOWN，结论即为未通过，维持停用。

当前状态（写规格时）：真 lane **UNKNOWN，未验收通过**。既有材料
`docs/unicom-canary-prep-20261221.md` 明确真机状态 UNKNOWN、本地 fixture
结果不算真机 PASS；`docs/windows-serve.md` 的真机验收记录只证明
`bridge serve` 执行端路径通，不证明 codeg lane 能落到该机并完整跑完。
因此本规格落地本身不改变启用状态。

## 2. 定义

- **真 lane**：经正常派发链路（codeg session → acp-remote 选候选 → executor
  执行）创建的一条 lane，有非空 `external_id`、有转录文件、任务体为真实
  最小任务（见 §4），且全程钉死落在 `unicom`。以下都不算真 lane：
  executor 在线/心跳、被选中（selected）、`exec` 探针 rc0、health 200、
  本地 fixture、mock、只派发未落地的 session。
- **停用**：`unicom` 不承接普通 lane 派发（不进普通派发的候选集/路由顺序，
  或等价的禁用开关处于关位且有回读证据）。停用期间只允许一条**钉死的验收
  lane**（显式指定 backend=`unicom`、无 fallback、失败不自动改投其它候选
  冒充通过）。「先启用再观察」「部分启用」不属于本规格允许的状态。
- **真行**：由执行端自身上报、经 relay 观测落库的当前状态行，不是手写
  配置、不是 dash 占位卡、不是历史残留行。缺失 ≠ 0，过期 ≠ 在线。
- **判定三值**：每道门只许 PASS / FAIL / UNKNOWN。证据缺失、超时未观测、
  口径对不上记 UNKNOWN；UNKNOWN 不是 PASS，不得启用。

## 3. 启用门总表

| 门 | 判据（一句话） | 主要证据 |
|---|---|---|
| G1 capability 声明真行 | 执行端自报 capability 且落成新鲜真行，身份唯一 | relay 观测 / `relay_agents` 行 + 自报 payload（脱敏） |
| G2 真 lane 落 unicom、双快照增长 | 钉死派发的 lane 落在 `unicom`，转录双快照字节增长 | session/external_id、转录文件双快照 |
| G3 首 `turn_end` | 转录出现首个正常 `turn_end`，且有非空 agent 文本 | 转录尾部事件、model 字段 |
| G4 git push 通路 | lane 内以 capability 推分支成功且远端 head 可核 | push rc、分支名、`ls-remote` head |
| G5 `mcp_tunnel` failures 不增 | 验收窗口内 `mcp_tunnel` 失败计数增量为 0 | 窗口前后计数及计数口径 |
| G6 停用至验收 PASS | G1–G5 全 PASS 前保持停用；启用是 PASS 后的独立动作 | 停用回读、启用 claim 记录 |

## 4. 验收运行前置条件（不构成启用）

1. 验收 lane 任务体为最小真实任务：Gate0 自报（hostname、workdir、git
   checkout 与 origin）、写一个 marker 文件并提交、push 到自己的 `fix/`
   分支、结算回报。任务 repo 与 folder/workdir 绑定一致（capability 按
   workdir 绑定，跨 repo 派发会被拒，不能拿 403 当执行端故障，也不能
   绕开绑定验收）。
2. 派发前记录基线：`mcp_tunnel` 失败计数（G5）、停用状态回读（G6）、
   执行端版本与配置指纹（exe 版本/sha256、backends/routing 配置摘要，
   不含任何 token 值）。
3. 观测窗口从派发时刻起，至首 `turn_end` 后再观察一段固定时长（建议
   ≥10 分钟）结束；窗口起止时间戳写入证据包。历史日志不计入窗口
   （serve.log 须取窗口切片，避免历史错误污染计数）。
4. NOEXT 判定窗口 ≥180s：派发后 180s 内无 `external_id` 不得判死；
   超过窗口仍无 external_id 且无转录文件，G2 记 FAIL。

## 5. 各门细则

### G1 capability 声明真行

PASS 须同时满足：

- 执行端自报 payload（health/注册/心跳，以当前实现字段名为准，原文脱敏
  入证据包）至少声明：身份（canonical `unicom`，hostname `unicom-win`）、
  `os=windows`、来源层级 resident、可用 agent（含派发所用 agent）、
  workdir/roots、exe 版本。字段缺失或与实机不符（如 os 非 windows、
  roots 不含任务 workdir）记 FAIL；payload 拿不到记 UNKNOWN。
- 该声明落成真行：统一 DB `relay_agents`（或其后继单写者表）中存在
  canonical 名 `unicom` 的一行，`state=online`、pool/by_pool 为 resident、
  freshness=`fresh`、`last_seen_at` 在验收窗口内持续更新。实现口径见
  `internal/bridgedb/relay_agents.go`（60s 缺席剪除、5 分钟 freshness
  horizon、别名归一为单一可写身份）。
- 身份唯一：`agent` / `unicom-win` / `unicom` 三种拼写不得同时形成多张
  卡/多行可写身份；出现 `BACKEND-NAME-CONFLICT` 且未消解记 FAIL。
- 手写进 `backends.json` 的条目、dash 静态卡、过期行（freshness=stale）
  都不满足本门。

### G2 真 lane 落 unicom、双快照增长

PASS 须同时满足：

- 验收 lane 的 session 有非空 `external_id`，且派发/选候选日志证明落点
  backend 为 `unicom`（canonical 口径；日志写 hostname `unicom-win` 时
  须能归一对应），无 fallback 改投记录。
- 转录文件存在于控制面 acp-transcripts 目录下对应 external_id 的
  `.jsonl`；取**双快照**（间隔 ≥60s，两次记录字节数与行数），第二次
  字节数严格大于第一次，且增长内容包含 agent/tool 事件——仅
  `usage_update` 刷盘、仅 mtime 变化不算增长。第一快照时尾事件不得已是
  `turn_end`（否则证明不了「活着增长」，只能与 G3 合并记 UNKNOWN 并
  重跑）。
- 落点自证：lane 内 Gate0 回报的 hostname 为 `unicom-win`、workdir 为
  任务指定目录。hostname 对不上记 FAIL（落错机器），回报缺失记 UNKNOWN。

### G3 首 turn_end

PASS 须同时满足：

- 转录中出现首个 `turn_end` 事件，记录其时间戳、stop/end 原因与
  `model` 字段（model 以首 `turn_end` 为唯一可靠口径，派发名义模型
  不算数）。
- `turn_end` 前最后一个 tool 事件之后有非空 agent 文本（结算/marker
  回报）。`end_turn` + 0 agent 文本属 silent-length，记 FAIL，不得以
  「进程正常结束」充 PASS。
- 结束原因非 cancelled、非 error、非超时强杀；是则 FAIL 并记录原因
  分类。窗口内始终无 `turn_end` 记 UNKNOWN（或超验收时限记 FAIL，
  二选一须在证据包写明时限）。

### G4 git push 通路

PASS 须同时满足：

- lane 内在任务 repo 完成一次真实 push：推到自己的 `fix/` 分支，push
  命令 rc=0，输出入证据包（脱敏）。push 走既有 capability 通路
  （capability 绑定该 repo、ref_allow 范围内，见
  `cmd/acp-remote/checkout_clone.go` push 入口注释）；lane 只持有
  capability，不得出现上游凭据明文。
- 远端可核：控制面侧 `ls-remote` 查该分支 head，与 lane 内本地
  `HEAD` 一致。只报「push 成功」无 head 对照记 UNKNOWN；head 不一致
  或分支不存在记 FAIL。
- push 失败须分类记录（如 capability 缺失/403 repo-not-allowed、
  insteadOf 未注入、checkout_not_ready）；任何一类都使本门 FAIL，
  修复后整轮重跑，不许只补测 push 一项拼凑 PASS。

### G5 mcp_tunnel failures 不增

PASS 须同时满足：

- 计数口径事先固定并写明：以派发链路日志/DB 中的
  `mcp_tunnel_failed`（及同族 `mcp_tunnel_unavailable`）事件计数为准
  （分类见 `cmd/acp-remote/spawn_breaker.go`、
  `cmd/acp-remote/deferred.go`），统计范围为全派发链路或明确声明的
  `unicom` 相关子集，二选一，窗口前后口径一致。
- 派发前基线计数与窗口结束计数之差 = 0。增量 >0 记 FAIL，即使验收
  lane 本身成功（坏 wrapper 曾致 selected 后 `mcp_tunnel` fatal 且
  不切换候选，本门就是防它复发）。
- 计数源不可读、窗口日志切片缺失记 UNKNOWN，不得以「没看到报错」
  充 0。

### G6 停用至验收 PASS

- G1–G5 全部 PASS 之前，`unicom` 保持 §2 定义的停用状态；每轮验收
  开始与结束各回读一次停用状态并入证据包。验收期间被普通 lane 派发
  命中（非钉死验收 lane）记本门 FAIL，该轮验收作废。
- 启用是 PASS 之后的独立 last-mile 动作，须有 claim 记录：启用人、
  时间、启用前配置指纹、回滚方式（恢复停用开关/移出候选集的具体
  操作）。无 claim 记录的「已启用」视为未启用且违规。
- PASS 有效性绑定验收时的 exe 版本与配置指纹；其后 exe 升级、backends/
  routing 配置变更、capability 通路变更任一发生，PASS 自动失效，
  回到停用并按本规格重跑。无变更时 PASS 的最长有效期由启用 claim
  写明，过期未复验同样回到停用。
- 启用后观察期内出现 G5 增量 >0、真 lane 落点异常或 silent-length，
  立即恢复停用并记录，不等下一轮验收。

## 6. 证据包与结论格式

每轮验收产出一份证据包（附在本文件同目录的结算文档或验收记录中），
至少含下表，缺项对应门记 UNKNOWN：

| 项 | 内容 |
|---|---|
| 验收时间窗 | 派发、双快照、首 turn_end、窗口结束的时间戳（注明时区） |
| 身份与版本 | canonical 名/hostname、exe 版本与 sha256、配置指纹 |
| G1 | 自报 payload（脱敏）、真行查询结果（state/pool/freshness/last_seen） |
| G2 | session/external_id、落点日志行、转录路径、双快照字节/行数 |
| G3 | 首 turn_end 时间戳、原因、model、末段 agent 文本摘录 |
| G4 | 分支名、push rc 与输出、本地 HEAD、`ls-remote` head |
| G5 | 计数口径、基线计数、结束计数、增量 |
| G6 | 停用回读（始/终）、启用 claim（若已启用） |
| 结论 | G1–G6 逐门 PASS/FAIL/UNKNOWN + 总判定 |

总判定规则：六门全 PASS → 「验收 PASS，可启用」；任一 FAIL →
「验收 FAIL，维持停用」并写明修复项；无 FAIL 但有 UNKNOWN →
「验收 UNKNOWN，维持停用」并写明缺哪份证据、由谁补、何时补。
结论不得使用「基本通过」「大体可用」等中间措辞。

## 7. 非目标

- 不验收并发容量、长时稳定性、动态路由评分；启用后承接量由实测
  硬限决定，不在本规格内预设上限。
- 不改动 capability 模型、broker 通路与别名退出计划
  （`docs/lifecycle-registry.md` 中 backend-name-unicom-alias 行）；
  本规格只消费其现状。
- 本规格不授权任何人绕过 G6 提前启用；与既有 canary 文档冲突时，
  启用判定以本规格六门为准，canary 步骤仍可复用为执行手段。
