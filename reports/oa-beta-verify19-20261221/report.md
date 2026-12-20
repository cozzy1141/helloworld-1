# OA-BETA-VERIFY19 — one-agent beta 线上复验（checkpoint）

- **Lane**: `fix/oa-beta-verify19-20261221` / marker `OA-BETA-VERIFY19-DONE`（本文件为 checkpoint，最终报告同支更新）
- **Repo**: `one-agent`，隔离 checkout `/work/one-agent-verify19-1797796360`
- **性质**: 纯报告，不改业务代码

## 0. Gate0

| 检查 | 结果 |
| --- | --- |
| hostname | `2211e8101c33`，非 `hcss-ecs-47d5`；12 位 hex 不单独作沙箱证明 |
| `/work` | 存在 |
| 磁盘 | overlay 108G，可用 107G ≥ 20G |
| insteadOf | broker rewrite 已存在（GitHub → `code.stickland.top`），未改动、未记录凭据 |

## 1. 线上与分支 head

- `git ls-remote origin refs/heads/beta` → `2fe872b2af60fbc6fa49cbedfc2b6c7d9222d432`
- `git ls-remote origin refs/heads/main` → `3a8c24422b27be5cdafda9020de4a05da7d85845`
- 线上 `https://agent.stickland.top/` 的 index 与 live 主 bundle 指纹见最终报告。

## 2. 复验面（verify18 在飞，取不同面）

窄屏布局 / 搜索模糊匹配标注 / 未命名会话区分 / 提示条遮挡，逐项实测（截图或 DOM 证据）。

## 3. 状态

CHECKPOINT：证据采集中，最终报告与「新问题」「冒烟」节在本分支追加。
