EMPTY-WORKSPACE-REPAIR-DONE

# EmptyWorkspace 空目录 repair clone（2026-12-24，本地实现）

基线：`~/workspace/tmp-spawn11-merged/bridge` 拷贝到独立副本
`~/workspace/tmp-spawn11-c7/bridge`；未 SSH 控制面、未派 session、
未 push、未 merge。合并≠部署≠启用。

## 交付语义

- 物理空目录 + `checkoutRepoForPath` 可解析 repo：视为缺仓。合成
  reason `空工作区缺 .git（视为缺仓）` 落入既有 repair→复探→隔离链
  （`ConfirmedDamageReason(空)=""`，仅删 allow_empty 块会落
  not-confirmed-damage 再次放行，故必须合成 reason），不再
  allow_empty 落到空目录。
- repo 不可解析的空目录：保留 allow_empty 现状
  （`TestCheckoutGateAllowsEmptyWorkspace` 原样通过）。
- repair 后仍空：不再 allow_empty，合成 reason 落隔离换端。
- 仅含 `.pi`/`.bridge-workspace-manifest.json` 元数据的目录：probe
  算空但物理非空，clone 脚本必 `dir_nonempty` 拒绝。本轮守卫不进
  clone repair、保留 allow_empty 现状、不删元数据。守卫靠新增探测
  字段 `physical_entries`（`sched.CheckoutProbe.HasPhysicalEntries`，
  含元数据的物理条目）与 `HasEntries`（忽略元数据）合看区分。
- 非空无 .git（含隐藏文件）：clone 脚本 `ls -A` 非空拒绝
  （`clone_error=dir_nonempty`），未跟踪文件原样保留，gate 隔离。
- 符号链接 workdir：clone 脚本新增 `[ -L "$dir" ]` 守卫
  （`clone_error=dir_symlink`，exit 3），不跟随、不覆盖链接目标；
  就绪 checkout 经链接访问不受影响（gate Ready 在 repair 前放行）。

## 改动文件

- `cmd/acp-remote/main.go`：probe 脚本输出 `physical_entries`、
  `parseCheckoutProbe` 解析、ensureCheckoutReadyFor 两处 allow_empty
  改为上述语义。
- `cmd/acp-remote/checkout_clone.go`：clone 脚本符号链接守卫+注释。
- `internal/sched/checkout.go`：`CheckoutProbe.HasPhysicalEntries` 字段。
- `cmd/acp-remote/checkout_clone_repair_test.go`：真 git 夹具三组
  （空目录 repair / 非空拒绝 / 元数据钉死）。

## fail-first 红→绿

红（生产代码未改，定向新夹具+原 allow_empty 守卫）：
`red_rc=1`
- `--- FAIL: TestCheckoutGateEmptyDirRepairClone`（allow_empty 放行，
  .git 缺失）
- `--- FAIL: TestCheckoutGateNonEmptyNonGitRefusedPreservesUntracked/symlink-to-empty-dir`
  （allow_empty 放行，未拒绝）
- regular-file / hidden-file / 元数据 / 原 allow_empty 均 PASS
  （PASS_TO_PASS 钉死）。

绿（定向 7 测试：新三组 + 原 allow_empty + 缺仓四仓 clone +
非空拒绝旧测 + 非 git 隔离旧测）：
`test_rc=0`，全部 `--- PASS`，`ok github.com/stickland1101/bridge/cmd/acp-remote`。
`go vet ./cmd/acp-remote/ ./internal/sched/`：`vet_rc=0`。
`gofmt -l` 改动文件：无输出，`gofmt_rc=0`。

冒烟即真 git 夹具本身：bare 上游 + insteadOf 改写生产 github
origin，生产 probe/clone 脚本常量经本地 Exec 真跑。空目录断言：
HEAD 等于上游 wantHEAD、origin=github、pushurl=broker、calls 含
wsync-clone、无 `.wsync-clone.*` 残留、未隔离。非空拒绝夹具同样
seed 上游，证明是策略拒绝而非 clone 失败：regular/hidden 未跟踪
文件字节原样、无 .git、隔离；符号链接保留、目标仍空。

宽跑 `TestCheckout`（cmd/acp-remote+internal/sched）一例失败：
`TestCheckoutOriginProbeStillRunsWithCredential`（有 token 时请求
未带 Authorization），单跑同败；本 diff 不触 origin 探测/凭据
helper 路径，判与本改动无关的既有环境失败，未在本轮修，绿口径
以定向 7 测试为准并在此明示。

## 指标差值

- 空目录（repo 可解析）落点成功率夹具：0/1 → 1/1
  （红：allow_empty 落空目录；绿：repair clone 后 HEAD=上游）。
- 符号链接空目标拒绝：0/1 → 1/1。
- 非空/隐藏拒绝保留、元数据 allow_empty、repo 不可解析
  allow_empty：前后均 PASS（无退化）。
- frames/eth：UNKNOWN（本地夹具无此观测，不填 0）。

## 登记面

- `sched.DecideCheckoutRepair`/`ConfirmedDamageReason` 语义未改
  （空仍非“已证实损坏”）；缺仓合成 reason 只在 gate 层。纯决策
  函数无生产调用方（仅测试），与 gate 新语义的口径差在此登记。
- `spawn_candidate_precheck` 仍只把 `!Exists` 记 checkout-missing
  缺陷；空目录候选由 gate repair/隔离兜底，precheck 未改。
- probe 脚本新增 `physical_entries` 输出行：旧解析器忽略未知行，
  新解析器缺行时 `HasPhysicalEntries=false`（按物理空处理，与
  旧脚本同机部署时元数据守卫不生效——脚本与解析器同二进制，
  无跨版本窗口）。
- decision log `allow_empty` 仍保留给 repo 不可解析/元数据形态；
  物理空+repo 改走 not_ready→clone_ok/quarantine 既有决策行。

## 未闭环

- 元数据目录（.pi/manifest）仍 allow_empty 落非 git 目录：本轮
  裁决只修物理空目录；后续若要修，须先定元数据迁移/保留策略，
  不能直接删 .pi。
- clone 失败且本地源权威时 repair 链仍可能 workspace-sync 重推
  （既有行为，本轮未改）；生产 session cwd 为远端拼写时该路
  skip 后隔离。
- 未合并、未部署、未启用、未真 session 验收；真行验收须合并
  部署后以空 /work/<repo> 租约派发并核对 HEAD/origin/pushurl。
