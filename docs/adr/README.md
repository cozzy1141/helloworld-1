# Architecture Decision Records (ADR)

ADR 记录已经落地或正在评审的架构决策。一个 ADR 只回答一个问题：**我们决定了什么，
为什么，代价是什么**。长期调研过程放 `docs/investigations/`，尚未定稿的提案放
`docs/rfcs/`。

## 目录约定

- 文件名：`NNNN-short-slug.md`（四位编号，例如 `0001-trunk-docs-channel.md`）。
- `NNNN` 必须与 frontmatter 的 `number` 一致，并且只能通过
  `bridge docs number reserve` 从数据库预留，不允许手填。
- `INDEX.md` 由 `bridge docs index` 单写者生成；lane 不得手改（docs 轻门会拒绝）。
- 一篇 ADR 定稿后不重写历史。改变结论时新建一篇并把旧篇 `status` 改为
  `superseded`，在旧篇里链接新篇。

## Frontmatter schema

```yaml
---
kind: adr                 # 必填，必须是 adr
number: 1                 # 必填，数据库预留的正整数
title: Trunk docs channel # 必填，<= 120 字符
status: accepted          # 必填：proposed|accepted|rejected|superseded
created: 2026-12-22        # 必填，YYYY-MM-DD
updated: 2026-12-22        # 可选，YYYY-MM-DD
owners: [bridge]          # 可选，列表
tags: [docs, merge-gate]   # 可选，列表
---
```

正文要求：`## Context`、`## Decision`、`## Consequences` 三节。链接使用仓内相对
路径，docs 轻门会检查目标存在。

## 状态

| status | 含义 |
| --- | --- |
| `proposed` | 已提出，尚未采纳 |
| `accepted` | 已采纳，后续变更需新 ADR |
| `rejected` | 明确不采纳，保留理由 |
| `superseded` | 被更新的 ADR 取代 |
