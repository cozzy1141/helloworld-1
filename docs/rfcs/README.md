# Requests for Comments (RFC)

RFC 是尚未定稿的设计提案：接口、数据形状、迁移和验收都可以在这里讨论。
定稿后被实现并沉淀为 ADR，或直接关闭。

## 目录约定

- 文件名：`NNNN-short-slug.md`，编号由 `bridge docs number reserve --kind rfc`
  从数据库预留，禁止手填或复用。
- `INDEX.md` 由 `bridge docs index` 单写者生成；lane 不得手改。
- 讨论中的方案可以改，但编号和文件名不变；作废时把 `status` 改为
  `withdrawn`，不要删除文件。

## Frontmatter schema

```yaml
---
kind: rfc
number: 1
title: Short title
status: draft             # draft|proposed|accepted|rejected|withdrawn
created: 2026-12-22
updated: 2026-12-22
owners: [bridge]
tags: [design]
---
```

正文建议：`## Summary`、`## Motivation`、`## Design`、`## Alternatives`、
`## Acceptance`。仓内链接必须是可解析的相对路径。

## 与 ADR 的分工

- RFC：还在选方案，允许修改结论。
- ADR：决定已做，记录不可变的历史和代价。
