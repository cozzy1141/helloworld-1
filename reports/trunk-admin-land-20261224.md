TRUNK-ADMIN-LAND-DONE

# Admin POST /v1/land 接线（PLAN §1.4 trunk shadow 退出最小片）

日期：2026-12-24。本地实施，未推分支（凭据失效），push 脚本备于
`~/workspace/tmp-trunkland/push-trunk-admin-land.sh`（含基线 sha256 守卫）。

## 缺口与接法

8517 报告：`trunk.DecideLand` 唯一调用方是 CLI（cmd/bridge/trunk.go），
Admin `POST /v1/land` 不存在、无 automation caller。本片按既有 admin 面
同风格接线：admin 面在 `internal/credbroker`（0600 unix socket，
`Server.AdminHandler`），模板为 Promote/DeleteMerged（admin-only、
trusted caller 检查、审计行、env 开关默认关）。

- 新文件 `internal/credbroker/land_admin.go`：`LandAdmin.ServeHTTP`，
  复用 `trunk.DecideLand`，返回判定 JSON（LandResult 原样）。
- `internal/credbroker/server.go` 三处小改：`Server.Land` 字段、
  `NewServer` 构造、`AdminHandler` 注册 `POST /v1/land`
  （data plane 不注册，404）。
- 鉴权同其它 admin 端点：仅 admin socket 挂载 +
  `trustedDeleteMergedCaller`（unix socket/loopback），不发不收
  capability token；非 POST 405；审计行 `use.land`（actor=admin）。

## 安全语义（不变）

- 双 env 开关 `TRUNK_LAND_ENABLED`/`TRUNK_LAND_REAL` 默认关，请求时从
  服务端进程 env 读取（只拷这两键，同 CLI `trunkLandEnv`）。
- 请求体里的 `env`/`whitelist` 一律丢弃：开关与 repo 白名单
  （`stickland1101/bridge`，同 Promote 默认表）只认服务端，
  caller 不能扩白名单或偷开 real。
- 不接 push capability（push=nil）：开关全关 → `denied/land-disabled`；
  仅 ENABLED → shadow `would-land`、`pushed=false`；双开 →
  `denied/push-failed` 闭死，永不真 push main。真 push 接线是后续
  单独门控一步，不在本片。
- 负例：gate RED → `denied/train-not-green`；非白名单 repo →
  `denied/repo-not-whitelisted`。

## Fail-first 与测试

- 红：先写 `land_admin_test.go`（5 测试，只用既有符号），路由不存在
  全 404 FAIL。
- 绿：接线后 5/5 PASS（默认关 denied、shadow would-land 不 push 且
  body 偷渡 env 无效、双开 push-failed 闭死、RED/白名单负例、
  admin-only：data 404/GET 405/非 trusted 403）。
- `go vet ./internal/credbroker/ ./internal/trunk/` OK；gofmt 干净。
- `go test ./internal/trunk/ -count=1`：20 PASS / 0 FAIL。
- 相关包子集（TestAdminLand|TestPromote|TestHealthz|TestDeleteMerged）：
  11 PASS / 7 FAIL，失败全为 delete/promote e2e 的
  `cannot initialize the verification mirror`。本片未触 delete/promote
  代码面（diff 仅 server.go 注册 + 新文件）；抽验
  TestDeleteMergedSuccessIdempotentAuditAndSwitchOff 在未改基线副本
  （tmp-capsfix）同红（`Service not enabled: 'receive-pack'`，
  本机 git 环境因），证实既有失败、非本片引入。
  credbroker 全包未跑（e2e 重），push 脚本在真仓重跑 land+trunk 两组。

## 文件面

- 改：`internal/credbroker/server.go`（+12 行，三处）
- 新：`internal/credbroker/land_admin.go`、`land_admin_test.go`、本报告
- 基线：`~/workspace/tmp-capsfix/bridge` 整树复制到
  `~/workspace/tmp-trunkland/bridge`；server.go 基线 sha256
  `08b452c508964c50eea465d967c323d9d50c6996f15c1e39dc408c71188d7d6e`

## 合并后 canary（给收口 session）

开关关 POST 绿请求 → `land-disabled`；`TRUNK_LAND_ENABLED=1` →
`would-land` shadow 且审计 `use.land` 行；双开 → `push-failed`。
三者皆 `pushed=false`。shadow 退出判定以审计行真行为准。
