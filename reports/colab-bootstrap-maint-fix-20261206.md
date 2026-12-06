# Colab 阻塞式 bootstrap 保活维护面饿死修复 — 2026-12-06

状态：**进行中**（分支-only 实现；不合 main、不部署、不动生产开关）

- 显式远端：`https://github.com/stickland1101/colab-lab.git`（未从租约文件推断）
- 分支：`fix/colab-bootstrap-maint-20261206`（骨架 @ `11ea578` = main 头，ls-remote 回读一致）
- 背景报告：`reports/colab-bootstrap-ab-20261206.md` @ `52dd0e2`（exp 分支，KA-AB-FAIL）
- 本机：executor `ccf032aff9b8`（会话迁移后新租约，Gate0 在本机重证）

## Seg0 Gate0（PASS）

| 项 | 实测 |
| --- | --- |
| 凭据 | `mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`、`chmod 600`、`git config --global credential.helper store`（值未打印） |
| ls-remote | `git ls-remote <显式远端> HEAD` rc=0 → `11ea578d2f64b4b2aa631f9b6ca573024006eb4c`，与题面 main 头一致 |
| 骨架分支 | `fix/colab-bootstrap-maint-20261206` 已推，ls-remote 回读同为 `11ea578…` |
| 生产开关 | 未动：`BRIDGE_BOOTSTRAP_BLOCKING` 默认关、`bootstrap_blocking=False` 默认、`blocking_maintenance_policy="queue"` 默认（本刀不改默认值） |

## Seg1 诊断：被饿死的维护面（代码定位，继 Seg2）

（待补：monitor 探活/_restart_serve/env/kill/sync/rotation 调用链与行号）
