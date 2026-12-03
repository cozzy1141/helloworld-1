# OA-VAULT G0 入口修复合入报告（merge run r1）

- 任务：one-agent vault 入口 G0 修复合入刀（本轮唯一写 main 者，串行）
- 合入分支：`oa-vault-g0-merge-20261203`
- 源分支：`oa-vault-entryfix-20261203` @ `d009547`（2533 DONE，报告 `reports/oa-vault-g0fix-r3-20261203.md`）
- main 基线：`ae6d76d`（1958 已落地；2533 基线 `a4350826`，须先 rebase 到 `ae6d76d`）
- 租约：`/work/one-agent/oa-vg0`；取仓：`tree:0` + sparse（depth 1）
- 范围：仅 src + 测试 + 报告面；`public/` 本刀不重建（上架按 2549 任务书另行一次完成）

## 段0 骨架（PENDING）
- Gate0 凭据一次判定：`/work/credstage` 存在 → helper 配置后单次 `ls-remote` 自证 main 头。
- 本段建立分支与报告头，随后进入段1 rebase。

（待续）
