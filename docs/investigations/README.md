# Investigations（调研 / 证据汇编）

调研记录是**带证据的发现**，不是决策本身：复现命令、rc 原文、数据、反例和未解
问题都可以放这里。需要拍板的结论请升级为 RFC/ADR。

## 目录约定

- 文件名：`YYYY-MM-DD-short-slug.md`（例如
  `2026-12-22-trunk-docs-channel-acceptance.md`）。
- `INDEX.md` 由 `bridge docs index` 单写者生成；lane 不得手改。
- 结论可以被后续调研推翻，但历史文档不重写：新文档链接旧文档并说明差异。
- 大文件拆分，单 Markdown <= 256 KiB；大附件只放必要的文本/图片小附件。

## Frontmatter schema

```yaml
---
kind: investigation
title: Short title
status: active            # active|archived
created: 2026-12-22
updated: 2026-12-22
owners: [bridge]
tags: [evidence]
---
```

`number` 对 investigation 不适用；编号只属于 ADR/RFC。

## 证据规范

- 命令必须可复制，结果附 rc 原文；不要用「应该通过」代替输出。
- 脱敏：凭据值、token、私钥永不入文档；只写来源和坐标。
- `UNKNOWN` 不是 `PASS`：环境缺失、超时、未验证都要如实写 UNKNOWN 并给下一步。
