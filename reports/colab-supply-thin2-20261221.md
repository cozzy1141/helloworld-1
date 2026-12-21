# Colab 台数变薄 P0 修复（thin2，2026-12-21）

- 分支：`fix/colab-supply-thin2-20261221`
- 基线：`main@9af86124c9705bd07076aa38851394d3dedfccd3`（本地隔离 clone `/work/colab-lab-supply2118`）
- 隔离临时目录：`/tmp/lane-supply2118`
- marker：`COLAB-SUPPLY-THIN2-DONE`
- 状态：**IN PROGRESS（checkpoint）** — 先失败夹具、修复、真实冒烟与最终结算报告待补。

## 0. Gate0（正向核验）

| 检查 | 结果 |
| --- | --- |
| hostname 非 `hcss-ecs-47d5` | `69d09d257a95`（12-hex 仅作辅助；另核验 `/work` 与仓库） |
| `/work` 存在且目标为 git 仓库 | 是；`/work/colab-lab` 为 git 仓库 |
| 远端经 `insteadOf` 重写到 broker (`code.stickland.top`) | 是（`https://github.com/`、`git@github.com:`） |
| 磁盘 | `/work` 与 `/tmp` 同一 overlay：可用 107G（2% used） |
| 隔离工作区 | `/work/colab-lab-supply2118`，branch `fix/colab-supply-thin2-20261221` |
| 凭据 | 仅 broker；报告/提交/日志不含任何 token 值 |

## 1. 当前结论

- 生产实际台数/状态文件在本沙箱不可见：**生产最终验收 = UNKNOWN**。
- 待办：复现 `变薄不补台` 与 `补台不注册` 的失败夹具 → 定位 bringup/successor/账号冷却卡点（只读现网形态证据边界）→ 根因修复 → 真实冒烟（记录 module + 命令 + rc 原文）→ shadow 出口登记 → 全流程资源/欠账清单。

（checkpoint，占位；后续提交补齐）
