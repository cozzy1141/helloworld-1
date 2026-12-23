# CRED-TRAFFIC S1: clone 分档决策

状态：S1 完成（决策函数 + 真实 clone 字节对比 + merge 非 shallow 实测）。
S0 的埋点结算见 `reports/cred-traffic-bytes-s0-20261222.md`。

## 目标

在不放宽授权的前提下，按 checkout 的用途选择 clone 配方，减少 lane 的
下行流量；merge 路径永远拿完整历史/对象；promisor remote 被撤销后不再
留下无法懒加载的缺失 blob。

决策入口（纯函数，不碰网络、不读 env）：

```go
func DecideCloneTier(g Grant, ref string, promisor PromisorState) (ClonePlan, *Denial)
```

前置条件：token/entry/repo/op 已由 `AuthorizeOp` 判定；本函数只判 ref
维度和 promisor 状态。

## 决策矩阵

| 条件（按顺序） | Tier | clone flags |
| --- | --- | --- |
| ref 为空或不是 `refs/` 全名 | `reject` (`bad-request`) | — |
| ref 命中 `ref_deny` | `reject` (`protected-ref`) | — |
| merge grant 绑定损坏/歧义 | `reject` (`protected-ref`) | — |
| ref == merge grant 绑定目标（beta / okx crawl） | `merge-full` | `--no-tags --branch <short>` |
| protected/integration ref 但没有 merge 绑定 | `reject` (`protected-ref`) | — |
| ref 不在 `ref_allow` | `reject` (`scope-exceeded`) | — |
| 普通 lane 且 promisor 可用 | `lane-partial` | `--single-branch --no-tags --filter=blob:none --branch <short>` |
| 普通 lane 且 promisor 已撤销 | `promisor-revoked-full` | `--single-branch --no-tags --branch <short>` |
| 普通 lane 且撤销状态未解 | `promisor-revoked-full` | `--single-branch --no-tags --branch <short>` |

`merge-full` 不带 `--depth`、`--filter`、`--single-branch`：merge/ancestry
校验禁止 shallow 或 promisor 不完整的历史。

`promisor-revoked-full` 是安全降级：单分支完整拉取，checkout 不再触发
无法成功的 lazy fetch；撤销未解与已撤销同样降级，不默认 partial。它不会
放宽 ref 判定，也不会把 merge 变成 partial。

`--branch` 只接受短分支/标签名（`refs/heads/x` 会被 git 拒绝）；`Ref`
字段仍保留完整 ref 供策略与审计使用。

## 不变量

- 授权先于分档：分档从不扩大 `ref_allow`/merge 绑定。
- `ref_deny` 优先于 merge 绑定和 `ref_allow`。
- merge 永远 full；promisor 撤销只影响普通 lane。
- 参数列表不含凭据、URL 或日志内容，只有 git flag 和 ref。

## 面清单（surface checklist）

- `internal/credbroker/clonetier.go`：新增纯决策函数与 tier 常量。
- `internal/credbroker/clonetier_test.go`：矩阵夹具 + merge 非 shallow 守卫。
- `docs/cred-traffic-s1-clone-tier.md`：本规格。
- 未触碰 cred-direct 在飞面：`internal/credbroker/directfetch.go`、
  `internal/credtools/directfetch.go`、`cmd/acp-remote/cred_dispatch.go`。
- 未改 git relay 线上路径、限速或 canary；这些属于后续 S1 子项。

## 验证

先失败后通过：

```sh
go test ./internal/credbroker -run 'TestDecideCloneTier|TestCloneTierMergeNeverShallow|TestCloneTierPromisorUnresolvedIsNotDefault|TestCloneTierRealCloneBytesAndMergeNotShallow' -count=1
# 实现前：undefined: PromisorUnknown（build failed）rc=1
# 真实 clone 前：--branch refs/heads/... 被 git 拒绝 rc=1
# 实现后：ok github.com/stickland1101/bridge/internal/credbroker rc=0
```

真实 clone 用例经 relay 跑三种配方并读取 S0 `traffic.git` 下行字节：
`lane-partial=3614`、`safe-full=2626512`、`merge-full=4725315`；并断言
merge clone `--is-shallow-repository=false`、partial 带 promisor/filter、
safe-full 无 promisor 且 `git fsck` 完整。

整树：`go build ./...`、`go vet ./...`。
