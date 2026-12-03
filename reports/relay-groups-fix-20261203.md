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

段1（复现定位 + 修复）完成，段2（全量/race 验证）待跑。

## 根因（已用日志钉死）

复现命令（74fbe58 构建）：

```sh
export PATH=/work/relayfix-toolchain/go/bin:$PATH
go build -o /tmp/bridge-74fbe58 ./cmd/bridge
bash test/relay_groups_regress.sh /tmp/bridge-74fbe58   # 通过 9 / 失败 2（rc=1）
```

保留 WORK 目录后 relay 日志（`relay[18895]`）直接给出拒绝原因：

```
relay[18895] REGISTER lease reject name=colab lease="": 缺少 lease 标识   （重复 7 次）
relay[18894] REGISTER OK name=agent ...                                  （agent 组无门控，正常）
```

定性结论：**测试夹具漂移，不是门控代码缺陷，也不是 74fbe58 独有回归**。

- 门控由 `f98aeb3`（2026-12-02, `sec(relay): colab 组注册绑定活跃租约`）引入：
  `internal/relay/relay.go` `handleRegister` → `if s.cfg.RequireLease { verifyLease(name, lease) }`，
  `lease==""` 且非 `LeaseGrace` 时返回 `缺少 lease 标识`；`lease` 非空时要求
  `LeaseFiles` 中存在 `backend==name && id==lease && leaseActive(now)` 的条目。
- 回归脚本 `test/relay_groups_regress.sh` 来自 `f432989`（2026-11-22），**早于门控 10 天**；
  `f98aeb3` 未同步更新该脚本（`git show --name-only f98aeb3` 不含它）。脚本给 colab 策略写了
  `lease_file:"$WORK/lease.json"`，却**从未创建该文件**，启动 `serve` 也**没带 `-lease-id`**，
  于是 colab 组注册必然被门控拒绝；agent 组（`kind` 非 leased-runtime）不校验租约，故仍 9 项通过。
- 部署二进制 a94f853 与 main 74fbe58 的差异不影响该结论：`f98aeb3` 已是 a94f853 祖先
  （`git merge-base --is-ancestor f98aeb3 a94f853` 成立），74fbe58 对 relay.go 的改动只是
  `RequireLease` 组支持多 `LeaseFiles`（kaggle/modelscope 同组），门控口径未变。因此在 a94f853 与
  74fbe58 上失败形态完全一致，验收读数可复现，与部署面无关。
- 门控语义本身有单元测试覆盖且行为符合设计：`internal/relay/relay_lease_test.go`
  （active 接受 / 缺失拒绝 / 不符拒绝 / 无活跃拒绝 / 过期拒绝 / grace 放行 / 多文件接受）。

## 修复（最小改动，仅修测试夹具）

`test/relay_groups_regress.sh`（+8/-1）：

1. 在 `$WORK/lease.json` 写入一条活跃租约（`backend:"colab"`、`status:"active"`、`expires_at=now+3600`），
   即 relay 侧 `lease_file` 指向的 admin 发布视图；
2. 启动 colab 执行端时 `-lease-id "$LEASE_ID"`（等价 colab bootstrap 注入的 `BRIDGE_LEASE_ID`），
   与租约条目 `id` 一致；agent 执行端 lease 仍为空。

未改 sched 准入口径、未改租约生命周期语义、未改任何生产代码路径。

## 修复后读数

```
$ bash test/relay_groups_regress.sh /tmp/bridge-74fbe58
tail: 通过 11 / 失败 0   （rc=0，[2]/[5] 两项由 FAIL 转 ok）

$ go test ./internal/relay/... ./cmd/bridge/...
ok  github.com/stickland1101/bridge/internal/relay  0.609s
ok  github.com/stickland1101/bridge/cmd/bridge     24.944s
```
