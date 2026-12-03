# relay_groups colab 组注册漂移修复（2026-12-03）

- 分支：`fix/relay-groups-registration-20261203`（only-branch，未合 main、未部署、未本地打包）
- base：main `74fbe58`（`74fbe586a7b964d489d3338ae7b4703e22d78dce`）
- 来源：L5R6 独立验收（conv2715，`rootfix-l5r6-report-20261203` @7aadbbc）FAIL 项
  - `FAIL colab group 已注册 (got: {"agents":[],"count":0,"dead":[],"enabled":true})`
  - `FAIL 启用后 colab 重新注册`
  - 读数：通过 9 / 失败 2；agent group（18894）count:1 正常，colab group（18895，`kind:colab` + `lease_file`）确定性 0 注册；sched 显示 `require_lease=true`

## Gate0 自证

- `git config --global credential.helper` = `store --file=/work/credstage/.git-credentials`（仅记录路径，凭据值不入本报告）
- `timeout 60 git ls-remote https://github.com/stickland1101/bridge.git HEAD` → `rc=0`
  ```
  74fbe586a7b964d489d3338ae7b4703e22d78dce	HEAD
  ```
- 取仓方式：`--filter=tree:0 --no-checkout` + sparse（未使用 `blob:none`，未做全量 checkout）

## 计划（三段）

1. **复现定位**：以 74fbe58 构建 `./cmd/bridge`，跑 `test/relay_groups_regress.sh` 复现 2/11 FAIL；
   定位 colab 组注册门控路径（`internal/relay/relay.go` `RequireLease` 分支 / `LeaseFile` 活跃租约匹配 /
   组注册时序 / 配置读取）；对照 74fbe58 与部署二进制 a94f853 差异，定性代码缺陷 vs 测试期望漂移。
2. **修复**：最小改动使 colab 组在 `require_lease=true` 下正确注册（若定性为测试漂移则修测试并附证据）；
   不改 sched 准入口径、不改租约生命周期语义；回归测试入链。
3. **验证**：relay_groups 全过；全量 47 包失败集与同环境基线（47ok/0FAIL）diff=0；race 相关包。

## 当前状态

段0（骨架 + Gate0 证据）已提交推送。复现与定位进行中。
