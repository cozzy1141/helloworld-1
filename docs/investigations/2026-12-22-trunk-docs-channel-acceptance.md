---
kind: investigation
title: Trunk docs channel acceptance evidence
status: active
created: 2026-12-22
updated: 2026-12-22
owners: [bridge]
tags: [docs, merge-gate, indexer, smoke]
---

# Trunk docs channel acceptance evidence

## 目的

验证 docs 轻门、索引器和编号预留的真实行为，而不是只看单测：干净 docs 支
放行、混合支整支降级、删除/密钥/索引手改/撞号拒绝、索引生成时延入 DB。

## 样本与结果

隔离仓 `/tmp/trunk-docs-smoke2`，`main` 为基线，`docs-sample` 只含
`docs/{adr,investigations,rfcs}` 骨架、ADR-0001 和一篇 investigation。

| 场景 | 命令（在隔离仓内） | 结果 |
| --- | --- | --- |
| 纯 docs 支 | `bridge docs gate -dir . -base main -head docs-sample` | `DOCS_GATE=DOCS-LIGHT`，`RC=0` |
| 混合支（docs + `internal/x.go`） | `bridge docs gate -dir . -base main -head mixed` | `DOCS_GATE=DOWNGRADE`，`reason outside-whitelist: internal/x.go`，`RC=3` |
| 删除文档 | `bridge docs gate -dir . -base docs-sample -head deleted` | `no-delete-rename ok=false`，`RC=4` |
| 密钥样本 | `bridge docs gate -dir . -base docs-sample -head secret` | `secret-scan ok=false ... [aws-access-key@10]`（不回显值），`RC=4` |
| lane 手改 INDEX.md | `bridge docs gate -dir . -base docs-sample -head indexedit` | `reason index-file-is-indexer-owned: docs/adr/INDEX.md`，`RC=4` |
| 同支撞号 | `bridge docs gate -dir . -base docs-sample -head collide2` | `reason number-collision: docs/adr/0002-a.md and docs/adr/0002-b.md both use adr:2`，`RC=4` |
| 与既有文档撞号 | `bridge docs gate -dir . -base docs-sample -head dup1` | `reason number-collision-with-existing: docs/adr/0001-dup.md uses adr:1 already owned by docs/adr/0001-trunk-docs-channel.md`，`RC=4` |
| 索引首跑 | `bridge docs index -dir . -db /tmp/trunk-docs-smoke2.db -lock /tmp/trunk-docs-smoke2.lock -json` | `RC=0`，三个 INDEX.md `written=true`，`lag` 出数 |
| 索引二跑（防抖） | 同上 | `RC=0`，三个 INDEX.md `written=false debounced=true` |
| 编号预留 | `bridge docs number reserve -db ... -kind adr -path docs/adr/0001-trunk-docs-channel.md -json` | `RC=0`，`number=1` |
| 编号撞号 | `bridge docs number claim -db ... -kind adr -number 1 -path docs/adr/0002-other.md` | `RC=1`，`adr/rfc number already taken` |

索引指标已落 `metrics_samples`（`subject=docs-indexer`）：
`docs_index_lag_seconds`、`docs_index_documents`、`docs_index_problems`；
超过 15min SLA 时另记 `docs_index_lag_over_sla=1`，单测
`TestIndexerLagOverSLAIsRecordedNotWaived` 固定该行为，指标不会被静默豁免。

## 7847 汇编内容样本：UNKNOWN

任务要求用 7847 汇编内容做验收样本，但本执行环境里没有该内容：
在 `/work`、`/tmp`、`/root`、`/home` 下按文件名和正文搜 `7847`，并检查
`bridge`/`newapi`/`okx`/`one-agent`/`colab-lab` 的全部分支历史，均未找到
7847 汇编文档。没有样本就不能声称它通过了轻门，也不能拿别的文档冒充。
本节的结论是 **UNKNOWN**，不是 PASS；样本补到执行环境后应重跑：

```sh
bridge docs gate -dir <repo> -base <integration> -head <7847-branch>
bridge docs index -dir <repo> -db <db> -lock <lock> -json
```

## 备注

- 轻门判定全部由机器计算；`-lane-claim`/`-task-class` 只记录为 ignored，
  不参与 verdict。
- 上述冒烟是真实二进制 + 真实 git 仓 + 真实 SQLite，不是纯单测。
