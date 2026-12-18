# CRED-RESIGN-REFRESH-MAIN-20261218

Marker: `CRED-RESIGN-REFRESH-MAIN-DONE`  
分支：`fix/cred-resign-refresh-main-20261218`

## 结论：resign 已在 main，无冲突、无 colab 代码缺口需补

- `git ls-remote`（经 broker rewrite）核得：
  - `origin/main = d61da98f3642e8a68e3d2792d5f79684a6e7a601`
  - `origin/fix/cred-refresh-resign-20261217 = 0f1696bdd0f92b1941dec74d7622683962848cbb`
- ancestry 实测：
  - `git merge-base --is-ancestor 0f1696b origin/main` -> `rc=0`
  - `git merge-base --is-ancestor 4eca044 origin/main` -> `rc=0`
  - `git merge-base --is-ancestor origin/main 0f1696b` -> `rc=1`
  - main 通过 `1c3fb86 Merge fix/cred-refresh-resign-20261217 (0f1696b)` 已包含
    resign/refresh 全部改动；`git diff 0f1696b..origin/main` 中无 resign 改动
    丢失。后续 main 的 `48e6c30`/`b08e8ee` 已在其上补齐 renew socket/opt CLI/
    default spec 与 per-repo env staging。故本分支以 `origin/main` 为基线，
    未造无意义冲突/重复改动。

## FAIL_TO_PASS 证据（未改验收口径）

- 修复前检查点 `4eca044`（resign 测试先于修复）执行原测试：
  `python3 -m pytest -q tests/test_cred_refresh_resign_20261217.py::ExpiredCapabilityReproTest::test_expired_capability_enters_freshness_renewal_path`
  -> `rc=1`，失败原文 `AssertionError: False is not true`
  （`self.assertTrue(hasattr(gc, "ensure_fresh"))`）。
- 当前分支同一测试原样执行 -> `rc=0`，`1 passed`。
- 相关回归集合（含 resign/refresh、gitcred capability/dead-lease/renew-socket、
  provisioning per-repo/stage/4repo）：
  `python3 -m pytest -q ...` -> `133 passed`。

## 冒烟（真跑入口，fake admin unix socket 0600，合成短 TTL/过期构造）

夹具：`/tmp/lane-resign/smoke/admin.sock` 为 `srw-------` fake broker；
短 TTL spec：`ttl_s=60, max_ttl_s=300, renew_interval_s=30, max_renews=1`；
过期七值夹具 `BRIDGE_CRED_EXPIRES=2026-12-17T00:00:00Z`。

1. 真实 bridge CLI renewal：
   `env -i PATH=... BRIDGE_CRED_LEASE_BOOTSTRAP=1 BRIDGE_CRED_TOKEN=cbt_smoke-expired-token-0001 /usr/local/bin/bridge cred lease renew -lease lease-renew -lane lane-smoke -ttl-s 60 -socket /tmp/lane-resign/smoke/admin.sock`
   -> `rc=0`
   `{"expires_at":"2026-12-18T03:31:56Z","id":"","max_expires_at":"2026-12-18T07:31:56Z","renew_count":1}`
2. 真实 bridge CLI resign/bootstrap：
   `env -i PATH=... BRIDGE_CRED_LEASE_BOOTSTRAP=1 /usr/local/bin/bridge cred lease bootstrap -spec /tmp/lane-resign/smoke/lease-spec.json -broker-url https://cred.example.invalid/v1/cred -socket /tmp/lane-resign/smoke/admin.sock -print-env`
   -> `rc=0`，输出完整七值（token 已脱敏）、`id=cap-smoke-bootstrap`。
3. 真实 bridge CLI renew 拒绝路径：
   `... cred lease renew -lease lease-resign -lane lane-resign -ttl-s 60 -socket ...`
   -> `rc=1`，`cred-lease: renew: cred-lease: broker refused status=404 code=not-found hint=fixture-forced-renew-failure`。
4. colab `gitcred_capability.ensure_fresh` 入口（真实 `/usr/local/bin/bridge` + fake socket）：
   - renew 路径 -> `renew_action=renew renewed=True expires=2026-12-18T03:32:13Z token_fp=0a760b158154`（旧 token 指纹；因 bridge renew 输出漏 token，见下）
   - renew 拒绝回退 resign/bootstrap -> `resign_action=bootstrap renewed=True expires=2026-12-18T03:32:13Z token_fp=40916755de67 id=cap-smoke-bootstrap`

## bridge 侧缺口复核（只报告，未跨仓改）

当前节点 `/work/bridge` 有源码，`HEAD=4ec3e6c`（含 lease env rewrite）；
已部署 `/usr/local/bin/bridge version = bridge 4c29f40`（源码新于现网二进制）。

1. **renew 输出仍缺 token/id**：源码 `internal/credtools/lease.go cmdRenew` 仍只输出
   `id/expires_at/max_expires_at/renew_count`；`LeaseSession.Renew` 虽支持响应中的
   旋转 token 并在内存采用，但 one-shot CLI 不输出 token，且 `sess.Cap.ID` 未从
   响应回填（实测 `id=""`）。colab `_renew_via_cli` 已能解析可选 `token`/`id`，
   但在真实 bridge 下拿不到旋转 token（冒烟 4 token_fp 仍为旧值）。watch 路径在
   新源码中已能重写 lane.env/token 文件（`watch_rewrite_test.go`），但需先部署新
   bridge 二进制。
2. **admin socket 本节点缺失**：实测无 `/tmp/.local/state/bridge/cred-broker` 或
   `/home/colab|/home/collin/.local/state/bridge/cred-broker/admin.sock`；真实 broker
   renew/end 仍不可在本节点端到端验证，只能 fake socket 冒烟。
3. **socket/-socket 参数可用**：已部署 bridge 4c29f40 接受 `-socket`（缺失 socket
   时返回 rc=1 lstat 错误而非未知 flag），colab `ensure_fresh` 传递链已打通。
4. **现有 lane.env 读取未包含 kernel staging 默认路径**：观测到
   `/tmp/.colab-lab/cred-broker/lane.env` 存在，而 `LEASE_ENV_DEFAULT_PATHS` 仅
   含两个 HOME 路径；仅作为观察记录（未改，避免默认路径受宿主环境文件影响）。

## 新问题

- 无新增 colab 代码问题；上述 bridge renew token/id 输出缺口与现网二进制落后于
  源码为既有/环境缺口，仅报告。

## 主会话下一步（PR/合 main/部署/refresh E2E）

1. 本分支头= `origin/main` 基线 `d61da98`（或后续 main）；因 resign 已包含，
   无需为本任务重复合入代码；可由主会话决定仅记录或直接跳过 PR。
2. 若继续：主会话 PR 合 main -> CNB 构建 -> 部署含该 commit 的控制面/租约侧；
   注意部署更新的 bridge 二进制（>=4ec3e6c）才能获得 watch 重写 lane.env/token。
3. 部署后 refresh E2E：合成短 TTL 租约 + 真实 cred-broker admin socket 跑
   `cred-lease watch`/`cred lease renew`，确认 lane.env 原子更新、colab
   `ensure_fresh` 出现 `lease_cred_capability_lane_env`/`renewed` 且 doctor rc=0；
   如需验证旋转 token，先补 bridge renew stdout token/id。
