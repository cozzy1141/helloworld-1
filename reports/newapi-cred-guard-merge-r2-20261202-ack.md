# 开工自证 — 凭证守卫收紧 r2 合入主头（合并刀）

- UTC 开工：2026-12-02T06:00:00Z（`ls-remote` 后立刻建分支 + 自证提交 + push）
- 工作分支：`migration/cred-guard-merge-r2-20261202`（基主头 `314bb5c`）
- 主头实测：`migration/colab-20261126 @ 314bb5c8afc0b7ade644483516f43d942eb69891`（= 派单，无漂移）
- 合入源实测：`migration/cred-guard-mergeprep-r2-20261202 @ 9a1b01d6bcf69e1113273e1550ac0ec688e24a16`
- 上游谱系：r2 基底 `b808a7f8` → 1954 复验 PASS（`33d8578f`）→ 1964 合入准备 `9a1b01d6`
- 隔离：独立克隆 `--filter=tree:0 --no-checkout --sparse`（非 blob:none），后关 sparse 做 full checkout；`/work/newapi` 共享脏树零提交
- 开工自证提交：`4545fbc12bd9219d2d3a3910b029723c29baf0a7`（`--allow-empty`，树 == 主头树 `2f698fd7…`），已 push，`ls-remote` 实测落地
- 纪律：普通 push，禁 force；不输出凭据内容，不读 `.git/config`
