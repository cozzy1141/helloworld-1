---
kind: adr
number: 1
title: Trunk docs channel
status: accepted
created: 2026-12-22
updated: 2026-12-22
owners: [bridge]
tags: [docs, merge-gate, indexer]
---

# ADR-0001: Trunk docs channel

## Context

文档变更（调研、ADR、RFC）风险低但数量大，走完整 merge queue 会拖慢班次；
同时文档散落、编号冲突、索引靠人改，长期不可审计。broker 的 merge 能力只应
放行**可机器证明**的文档支，不能相信 lane 自报的 task_class 或「我只改了
docs」。

## Decision

1. **轻门只认 merge-base diff**：以 `merge-base <integration> HEAD` 为基线，
   对路径白名单 `docs/{investigations,adr,rfcs}/**` 内的 `.md` 和小附件做六查：
   无删除/重命名、frontmatter schema、仓内链接、体积、二进制嗅探、密钥扫描，
   外加支龄 <= 24h（从 `merge-base..HEAD` 最早的独有提交算起，不用基线提交
   的时间）。判定完全由机器计算，lane 自报无效。
2. **混合变更整支降级**：任何一个白名单外路径出现，整支退回正常 queue，
   不做「部分文件走轻门」。
3. **失败分类**：删除/重命名、schema、断链、超体积、二进制、密钥、撞号
   （含与树中既有 ADR/RFC 撞号）、lane 改索引文件 -> 拒绝；支龄超限 ->
   降级（内容仍可走正常 queue）。
4. **索引单写者**：`bridge docs index` 扫描 frontmatter 生成每个目录的
   `INDEX.md`，防抖写入，落后 SLA（<= 15min）作为指标入 DB。lane 改
   `INDEX.md` 一律拒绝。
5. **编号 DB 预留**：ADR/RFC 编号由 `docs_numbers` 表原子分配，禁止手填；
   同一路径幂等，撞号拒绝。
6. **ref_allow 收紧先 shadow**：`investigate/report/audit/probe` 命名空间在
   新建 capability 时先只告警（默认 shadow），显式 `enforce` 才拒绝；
   开关是过渡期的出口，不改变现有租约。

过渡期：轻门通过的文档支合入 `beta` 随班次，不直接推 `main`；本 ADR 不改变
部署和数据面。

## Consequences

- 文档支的排队时延下降，但只有内容检查全绿才成立；任何不确定都降级。
- `INDEX.md` 和编号成为受保护的单写者状态，lane 不能再「顺手修索引」。
- 需要维护 frontmatter schema、密钥规则和 docs-indexer 指标；规则变更是
  代码变更，必须带失败夹具。
- ref_allow 的 shadow 只告警，不会立刻阻断既有流程；切 enforce 需要单独
  验收和回滚开关。
