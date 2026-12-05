# P1 合入后复验残项收口（2026-12-06）

- 分支：`fix/oa-p1-postmerge-residual-20261206`（基点 `main @ 274d9e03d783e7af1ebec02695b831bc848ca75d`，不合入 main、不部署）
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断）
- 复验依据：`verify/oa-p1-postmerge-20261205 @ 86d2427a8b69fc1093854517d53bb4f29d122678`，结论 `OA-P1-POSTMERGE-PARTIAL`
- 范围：逐项处置 PARTIAL 残项——能修的修，环境性 BLOCKED 写明证据；定向用例 + 全量对账 vs main `274d9e0`

## Gate0

- `git ls-remote https://github.com/stickland1101/one-agent.git HEAD refs/heads/main refs/heads/verify/oa-p1-postmerge-20261205 refs/heads/fix/oa-p1-postmerge-residual-20261206`：main=`274d9e0`、verify=`86d2427`，residual 远端尚不存在（符合预期）；rc=0。
- 凭据：`~/.config/git/credentials` mode=600 size=397（不输出内容），`credential.helper=store`；Node v22.23.4 / npm 10.8.2 与复验侧一致。
- 取仓：既有树 `/work/one-agent/repo` 在 `274d9e0` 上建本分支（未用 blob:none/裸 clone）。

## 残项清单（来自 86d2427 报告 §5）

| # | 残项 | 原判定 | 本刀处置 |
|---|---|---|---|
| D1 | bundle 身份：线上 `wave3-app-CMlvGNwm.js` = main `274d9e0` 构建 ≠ 被验 a177 构建 | BLOCKED | 待填 |
| D2 | `rec.usage` 端到端缺失：`subagentUsage` sink/attach 仅测试引用，src 入口未接线，bundle `rec.usage=0` | BLOCKED | 待填 |
| §2 | P1-2 端到端（同 D2） | BLOCKED | 待填 |
| §4.1 | bundle 身份同源（同 D1） | BLOCKED | 待填 |
| F2 | 助手生成 `VAULT_LOCKED`（无用户 key、fail-closed） | 非缺陷登记 | 待填 |

## seg 进度

- seg0：Gate0 + 本骨架。
