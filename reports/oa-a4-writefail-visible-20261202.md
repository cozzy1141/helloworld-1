# A4 R-b B 写失败可见化（分支-only）— lane 开工自证

- lane 目录: `/work/one-agent/lane-a4writefail-20261202T1450`（独占克隆，`--filter=tree:0 --no-checkout --sparse`）
- 分支: `oa-a4-writefail-visible-20261202`（仅推分支，不合 main）
- 开工 UTC: 2026-12-02T07:10Z（首检）
- 基线 main 实测（`git ls-remote origin HEAD refs/heads/main`）: `1048ba020f5e45a29de7d7efb8b4546ba9f6b914`（与任务书预期一致，无漂移）
- 网关首检: `https://gptload.stickland.top/v1/models` 无密钥 → **401**，`time_total=0.311s`（<2s，无 `Retrying`）
- 裁决: A4 = R-b **B（写失败可见化）** + ③ **A（维持 128 上限 / `CREDENTIAL_SHAPES` 值域不动）**
- 依据: `oa-a4-decisionpack-20261202.md` §3（R-b 选项 B）+ `oa-a4-registration-pack-20261202.md` §2/§3（R-a/R-b/R-b2/R-d′ 登记矩阵）

## 现状（开工，F0 之前）

- [ ] F0 基线套件 + typecheck
- [ ] F1 写失败面盘点（文件:行）
- [ ] F2 实施
- [ ] F3 新测试 + 消融
- [ ] F4 真机冒烟
- [ ] F5 守恒

OA-A4-WRITEFAIL-VISIBLE-PARTIAL
