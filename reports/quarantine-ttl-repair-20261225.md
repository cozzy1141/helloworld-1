QUARANTINE-TTL-REPAIR-DONE

# quarantine 隔离 TTL 到期先 repair 再复探（2026-12-25）

术语：session。本地实现，未 SSH 控制面、未派 session。基线
`~/workspace/tmp-spawn11-merged/bridge`，独立副本
`~/workspace/tmp-spawn11-c8/bridge`（GOCACHE/GOPATH/GOTMPDIR 均在
`~/workspace/tmp-spawn11-c8/` 下；所有 go 命令经
`flock ~/workspace/go-gate-{1,2}.lock`，go=`~/workspace/tmp-capsfix/go/bin/go`）。

## 根因

`cmd/acp-remote/main.go` `ensureCheckoutReadyFor`：隔离 TTL 到期
（`expiredReprobe`）且首探未就绪时直接 `RenewCheckoutQuarantineFor`+return
`errCheckoutQuarantined`，下方既有 repair 流水（`repairCheckout` →
`repairCheckoutByClone` partial clone / workspace 重推 → 复探）不可达。
可修 checkout（缺仓/无 origin/HEAD 无效）到期也永不自愈，只读复探续期
无限循环。

## 改动（最小，复用现成 repair，零新 repair 逻辑）

- `cmd/acp-remote/main.go`：删到期提前 return，未就绪落入既有
  repair→复探流水；到期空工作区同样先 repair、repair 后仍空才
  allow_empty；无法确证损坏时清到期记录。成功（复探 Ready）清隔离并记
  `DISPATCH-CHECKOUT-REPROBE-CLEARED stage=after_repair`；开始 repair 记
  `DISPATCH-CHECKOUT-REPROBE-REPAIR`。尾部失败到期走
  `renewExpiredCheckoutQuarantine` 带新证据续隔离；repair 本身 err 时
  到期先续隔离退避再返原 err（防记录保持过期、每轮重复 repair）。
- `internal/sched/checkout.go`：新增
  `RenewCheckoutQuarantineWithEvidenceFor`——Since 保留、Reason=新证据
  （截断 300）、Attempts++、CheckedAt=now、ExpiresAt 退避后移；
  无证据旧入口 `RenewCheckoutQuarantine{,For}` 保留原 Reason 语义
  （同样 Attempts++/退避，首次仍 15m）。退避基准统一
  `DefaultCheckoutQuarantineTTL=15m` 倍增封顶 120m
  （1→15m、2→30m、3→60m、≥4→120m）；与首次隔离
  `CheckoutQuarantineTTL=30m` 双常量并存已在注释标注、不混用。
  重新隔离同一 (instance,repo) 不清零 Attempts。cooldown/失败账本全程不动。
- `internal/sched/colab.go`：`CheckoutQuarantineRecord` 加
  `Attempts`/`CheckedAt`（omitempty，含 legacy alias 解析）；
  `ColabHealth.CheckoutAttempts` top 镜像；recordFromTopLevel/mirror/
  clear/sanitize 同步。旧 health 文件无新字段按 0 读，兼容。
- 测试：新增 `cmd/acp-remote/checkout_quarantine_ttl_repair_test.go`
  （真实 git exec 夹具，种子 scoped 记录
  `CheckoutQuarantines[{Repo,InstanceID:"inst-1",Since,ExpiresAt:已过期}]`
  + top 镜像 `CheckoutInstanceID/KeyVersion=2`）、
  `internal/sched/checkout_quarantine_ttl_repair_test.go`（退避封顶/他
  instance 不连带）；同步
  `cmd/acp-remote/checkout_quarantine_reprobe_test.go` 到期不可达用例到
  新契约（先 repair pushed=1、证据更新、attempts=1、退避 15m）。
  `internal/sched/checkout_quarantine_stale_test.go` 的 Reason 保留用例
  走无证据旧入口，未改且仍绿。

## fail-first 红 → 绿

红（改生产代码前，日志 `~/workspace/tmp-spawn11-c8/red.log`，rc=1）：

```
flock ~/workspace/go-gate-1.lock ~/workspace/tmp-capsfix/go/bin/go test ./cmd/acp-remote/ -run 'TestQuarantineTTLExpired' -count=1 -v
--- FAIL: TestQuarantineTTLExpiredRepairsMissingCheckoutAndClears（只读续期，缺仓未 repair）
--- FAIL: TestQuarantineTTLExpiredRepairFailureRenewsWithEvidenceAndBackoff（calls=1 未见 clone 脚本）
```

绿（日志 `~/workspace/tmp-spawn11-c8/green-target.log`）：

```
flock ~/workspace/go-gate-1.lock bash -c 'go test ./cmd/acp-remote/ -run "TestQuarantineTTL|TestCheckoutGate|TestCheckoutClone" -count=1 -v; go test ./internal/sched/ -run "Quarantine|Checkout|Renew" -count=1; go vet ./cmd/acp-remote/ ./internal/sched/'
```

宽口径一轮（`green.log`，`-run 'Quarantine|Checkout'`）acp 包仅
`TestCheckoutOriginProbeStillRunsWithCredential` FAIL；同命令在未改基线
`~/workspace/tmp-spawn11-merged/bridge` 复跑同样 FAIL
（`baseline-credential.log` rc=1，Authorization 头未带，环境性既有失败），
与本改动无关。sched 宽口径 rc=0、vet rc=0。

## 冒烟

夹具即真行冒烟：`localExecWorkspaceClient` 在本机真实执行生产
probe/clone shell 脚本 + 真实 git（本地 bare upstream + insteadOf 改写，
无网络）。可修例：到期缺仓 → clone repair → 复探 Ready → 清隔离、
HEAD 有效、cooldown 不动；不可修例：非空非 git 目录 clone 必败且不覆盖
文件 → 续隔离新证据（缺 .git）/attempts 1→2 落盘/退避 ≥30m/since 保留，
退避期内再次放置被 Active 隔离在探测前挡住（calls 不增，不无限循环）。

## 指标差值

- 到期自愈率（夹具）：0/2 → 1/2（可修 0/1→1/1；不可修正确续隔离退避）。
- 不可修续隔离：attempts 1→2，ExpiresAt 退避 15m→30m 档，Reason 旧证据→新证据。
- frames/eth：UNKNOWN（本地夹具未测，不填 0）。

## 登记面

- 新日志事件：`DISPATCH-CHECKOUT-REPROBE-REPAIR`；
  `REPROBE-CLEARED`（含 stage=after_repair）、`REPROBE-RENEWED`
  （带 attempts/until 回读）沿用旧 marker。
- 新持久字段：record `attempts`/`checked_at`、top `checkout_attempts`
  （omitempty，旧文件兼容）。
- 相关注释登记面（只读复探→repair+复探）已同步 checkout.go/colab.go。

## 未闭环

- 合并≠部署≠启用：本包仅本地副本改动，未合并、未部署、未启用；
  真租约 canary（到期隔离真行 repair+清隔离/续隔离）未跑，UNKNOWN。
- `TestCheckoutOriginProbeStillRunsWithCredential` 基线既有 FAIL 未修
  （非本任务面，证据见 baseline-credential.log）。
- 退避封顶 120m 后仍每 2h 在放置时尝试一次 repair（有界，非无限紧循环）；
  是否需 attempts 上限后转人工，未定。
- 到期 repair 增加放置时延（clone 上限 checkoutCloneTimeout=120s，
  既有 repair 同界）；流量影响 UNKNOWN，未测。
