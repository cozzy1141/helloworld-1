# OA-BETA-VERIFY22 — one-agent beta 复验第 22 轮（CHECKPOINT）

- **Task**: `fix/oa-beta-verify22-20261221` · marker `OA-BETA-VERIFY22-DONE` · repo `one-agent`
- **Isolated checkout**: `/work/one-agent-verify22-20261221`
- **Session tmp**: `/tmp/oa-beta-verify22-20261221/`
- **Host**: `dcf20ac9dd9d`（12 位 hex 不单独作沙箱证明；`/work`、目标仓 checkout、broker remote、insteadOf、credential helper 均已正面核对）
- **Beta head**: `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`（`git ls-remote origin refs/heads/beta`）
- **Main**: `3a8c24422b27be5cdafda9020de4a05da7d85845`

## Gate0

PASS：`/work` 存在且磁盘 106G 可用（≥20G）；隔离目录为带本分支唯一后缀的复制 checkout；`origin` 为 broker URL；`insteadOf`（github/cnb）与 `credential.helper=!cred-git-helper` 存在；未读取/记录凭据。

## 计划

复验 verify19/20 结论是否仍成立：beta 头、线上关键页、本地真启动关键页、金库入口、删除确认、未配置 key 提示、搜索模糊标注、未命名会话、提示条遮挡、320/390 窄屏、评测回归。冒烟结果与最终结论在 DONE 版报告补全。

OA-BETA-VERIFY22-CHECKPOINT
