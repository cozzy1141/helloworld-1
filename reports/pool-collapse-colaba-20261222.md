# POOL-COLLAPSE-COLABA-20261222 (CHECKPOINT)

- Marker: `POOL-COLLAPSE-COLABA-DONE` (final settlement pending)
- repo: `bridge`
- 分支: `fix/pool-collapse-colaba-20261222`（仅推本分支；不合并 beta/main；不部署）
- 基线: `main` = `6e16c99`
- 状态: Gate0 通过，只读取证中；本文件为 15 分钟 checkpoint，最终报告在后续提交补齐。

## Gate0 (positive)

- hostname `19202af7a685` ≠ 控制面 `hcss-ecs-47d5`；`/work` 存在；`/work/bridge` 为 git 仓。
- remote 经 `insteadOf` 指向 broker `code.stickland.top`；未匿名直连 github 私仓。
- `df` `/work` 108G/107G 可用。
- 约束：只推本分支；凭据值不入日志/报告/提交。

## 当前进展

- 本机无事故窗口线上证据（traces 4a6ae555/35298f09/27757bbd/589684f0、tasks 7648/7658/7660/7668/7625 未在 `/work` 命中；`~/.local/state/bridge` 不存在）。
- 已核对相关 branch：`fix/migration-exhausted-terminal4-20261221`（head d81c654，未合未部署）与 `fix/pool-collapse-colabh-20261221`（a03f6ba）。
- 下一步：用代码/红夹具验证 terminal4 是否覆盖 colab-a 4 路 `migration_exhausted` 类型，若有小修则先红后绿并做模块冒烟。
