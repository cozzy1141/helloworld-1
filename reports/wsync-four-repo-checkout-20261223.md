# wsync 四仓 checkout 根治（租约侧 partial clone repair）

- 任务：`fix/wsync-four-repo-checkout-20261223`
- marker：`WSYNCFour-20261223-DONE`
- 分支：`fix/wsync-four-repo-checkout-20261223`
- 基线：`main` = `880dd982e6b3e20c828c77f16562098647274e0e`
- 结算：**待合**（只推自己的 fix 分支，未直推 `main`/`beta`）
- 日期：2026-12-23

## 0. 结论摘要

1. 采用任务书选项 **b（checkout 门缺仓时自动 partial clone repair）**。选项 a 的
   四仓 bootstrap 在 colab-lab 的 `harness/workspace_provision.py`；本租约
   `/work/colab-lab` 不存在，bridge 仓内也没有该 provisioning 实现，无法在本支
   正确修改。checkout 门/spawn 死在 bridge，是本支能闭环的一侧。
2. 缺仓时旧 repair 因 `remote-spelled-non-authoritative` 跳过，随后租约被
   `checkout_not_ready` 隔离，spawn 换端/预算耗尽。现在先在**租约侧**用已有
   capability 做 `--filter=tree:0` 的 shallow partial clone；已有 `.git` 但
   HEAD 无效时增量 fetch/checkout；双 URL 固定为
   `origin=https://github.com/...`（fetch）+ `remote.origin.pushurl=broker`
   （push 保 ref_allow）。workspace_sync 推送只保留为无法解析仓库或租约侧修复
   失败后的回退。
3. 5727 的本地 commit `1304c76` 在本地和上游都不可达，不能直接复用（UNKNOWN）。
   但本任务分支上已有 lane b8eac805 推送的完整补丁 `93d68e0c`，本次先独立
   fail-first/全量回归验证后复用，并补了两个模块路径的冒烟用例。

## 1. Gate0 与目标仓绑定

```console
$ hostname
35c90e0118ef
$ test -d /work && echo work=yes
work=yes
$ cd /work/bridge && git ls-remote --heads origin refs/heads/beta refs/heads/main
b77c10c9... refs/heads/beta
880dd982... refs/heads/main
```

- 主机不是控制面 `hcss-ecs-47d5`，`/work` 存在，按 Gate0 继续。
- 目标仓绑定为 `/work/bridge`：`ls-remote` 成功即证明 capability/仓库绑定有效。
  验绑时 beta=`b77c10c9`；随后再次读取 beta=`8fb8562f`（分支在前进，报告中不
  写死为常量）。
- 本租约 `/work` 现状：`bridge`、`okx` 存在；`colab-lab`、`one-agent`、`newapi`
  缺失。`/work/okx` 全程只读，未写入。

## 2. 5727 旧补丁可达性

```console
$ git -C /work/bridge cat-file -e 1304c76^{commit}
（失败：本地无此对象）
$ git -C /work/bridge ls-remote origin | grep '^1304c76'
（无输出）
```

- 结论：`1304c76` 不可达，**UNKNOWN**，不能作为 receipt 复用。
- 可达的替代：`refs/heads/fix/wsync-four-repo-checkout-20261223` 当时为
  `93d68e0c`（lane b8eac805，基于 `880dd982`），提交
  `fix(checkout): partial clone repair for missing four-repo checkouts`。
  本支没有重复实现，先独立验证该补丁再复用。

## 3. 根因证据

`/work/.colab-lab/workspace-provision.json`（version
`provision-broker403-audit-20261222.1`）实读：

- `existing=["bridge","okx"]`
- `failed=["colab-lab","newapi","one-agent"]`
- `provisioned=[]`
- 三个失败仓的 error 均为对 broker URL 的 clone 403，例如：
  `fatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/newapi.git/': The requested URL returned error: 403`

即：新租约缺仓时，provisioning 把 broker 当作 fetch origin，403 后 /work 仍缺
三仓；checkout 门探测 `/work/<repo>` 的 `.git`，判定 `checkout_not_ready`，
`internal/sched/checkout.go` 的隔离逻辑接管，spawn 失败/换端。

## 4. 改动

- `cmd/acp-remote/checkout_clone.go`（新增，来自可复用补丁 `93d68e0c`）
  - `checkoutRepoForPath`：按 operator folder map 解析精确仓库，其次仅在声明
    仓库 basename 与目标目录一致时回退声明。
  - `checkoutCloneURLsForRepo`：`origin=https://github.com/<owner>/<repo>.git`，
    `pushurl=<BRIDGE_CRED_URL>/v1/git/git/github/<owner>/<repo>.git`；明确不把
    broker 写成 fetch origin。
  - `checkoutCloneScript`：幂等、非破坏。缺目录才 clone
    （`--filter=tree:0 --depth 1 --single-branch --no-tags`）；已有 `.git` 只
    规范化 URL，HEAD 无效才 `fetch --filter=tree:0 --depth 1 origin HEAD` +
    `checkout --detach FETCH_HEAD`；非空非 git 目录拒绝覆盖。
  - `repairCheckoutByClone`：通过租约 Exec 跑上述脚本，输出脱敏后记
    `DISPATCH-CHECKOUT-CLONE-OK/FAIL`。
- `cmd/acp-remote/main.go`
  - `repairCheckout` 先尝试租约侧 clone repair，再走原 workspace_sync 跳过/
    推送逻辑；修不好仍保持隔离换端。
  - `spawnCheckoutStepTimeout=150s` 只用于 checkout 探测+修复步骤。
- `cmd/acp-remote/checkout_clone_repair_test.go`
  - 可复用补丁已有：四仓缺仓 smoke、就绪租约不 clone 的 P2P guard。
  - 本支新增：已有 `.git` 但 HEAD 无效的就地 fetch/checkout（保留未跟踪文件、
    双 URL 规范化）；非空非 git 目录拒绝覆盖且保持隔离。

## 5. fail-first（同一测试，base 与修复后）

```console
# base worktree：880dd982，只放入测试文件，不带生产修复
$ go test ./cmd/acp-remote -run 'TestCheckoutGatePartialCloneRepairsMissingFourRepos|TestCheckoutGateExistingGitInvalidHeadFetchAndKeepWorktree' -count=1 -v
--- FAIL: TestCheckoutGatePartialCloneRepairsMissingFourRepos
--- FAIL: TestCheckoutGateExistingGitInvalidHeadFetchAndKeepWorktree
FAIL
RC=1
```

base 失败原文节选：

```text
DISPATCH-CHECKOUT-REPAIR-SKIP ... reason=sync-source-skipped（跳过重推，按确定性失败隔离换端）
DISPATCH-CHECKOUT-QUARANTINE ... reason=工作区目录不存在
bridge: missing checkout must be repaired by partial clone, got checkout 未就绪，租约已隔离: 工作区目录不存在
DISPATCH-CHECKOUT-QUARANTINE ... reason=HEAD 无效（空仓库或损坏）
invalid HEAD checkout must be repaired in place, got checkout 未就绪，租约已隔离: HEAD 无效（空仓库或损坏）
```

修复后同组用例全部 PASS（完整冒烟见 §6，`RC=0`）。

## 6. 冒烟（真 checkout 门 + 真 git，不是 unit fake）

命令与结果：

```console
$ cd /tmp/wsync-four-clone-20261223
$ go test ./cmd/acp-remote -run 'TestCheckoutGatePartialCloneRepairsMissingFourRepos|TestCheckoutGateReadyLeaseSkipsCloneRepair|TestCheckoutGateExistingGitInvalidHeadFetchAndKeepWorktree|TestCheckoutCloneRepairRefusesNonEmptyNonGitDir' -count=1 -v
--- PASS: TestCheckoutGatePartialCloneRepairsMissingFourRepos (3.88s)
--- PASS: TestCheckoutGateReadyLeaseSkipsCloneRepair (0.55s)
--- PASS: TestCheckoutGateExistingGitInvalidHeadFetchAndKeepWorktree (0.82s)
--- PASS: TestCheckoutCloneRepairRefusesNonEmptyNonGitDir (0.15s)
PASS
ok  github.com/stickland1101/bridge/cmd/acp-remote  5.829s
RC=0
```

该 smoke 使用生产 shell 常量（probe/origin/clone）和真实 `git` 二进制：在隔离
目录模拟新租约空 `/work`，四仓分别真实 clone；断言 `.git`+`HEAD` 有效、
`origin` 为 github 拼写、`pushurl` 为 broker、`partialclonefilter=tree:0`。
四仓 `CLONE-OK` 原文（路径省略中间临时目录）：

```text
DISPATCH-CHECKOUT-CLONE-OK ... path=.../work/bridge    repo=stickland1101/bridge.git    out=clone_ok=1
DISPATCH-CHECKOUT-CLONE-OK ... path=.../work/colab-lab repo=stickland1101/colab-lab.git out=clone_ok=1
DISPATCH-CHECKOUT-CLONE-OK ... path=.../work/one-agent repo=stickland1101/one-agent.git out=clone_ok=1
DISPATCH-CHECKOUT-CLONE-OK ... path=.../work/newapi    repo=stickland1101/newapi.git    out=clone_ok=1
```

全量回归与静态检查：

```console
$ go test ./cmd/acp-remote ./internal/sched -count=1
ok  github.com/stickland1101/bridge/cmd/acp-remote  172.272s
ok  github.com/stickland1101/bridge/internal/sched   4.990s
$ go vet ./cmd/acp-remote        # rc=0
$ go build ./...                # rc=0
```

P2P：`TestCheckoutGateReadyLeaseSkipsCloneRepair` 在 base 与修复后都 PASS；
`TestSpawnShapeRemoteSessionCwdSkipsLocalMirrorPushAndAllows`、
`TestCheckoutGateQuarantinesDamagedNonGitDirectory` 在全量回归中 PASS，已有
checkout 的租约行为未回归。

## 7. clone 形态实读（本 lane 工作克隆）

工作目录 `/tmp/wsync-four-clone-20261223` 由 bridge 仓库 `--filter=tree:0` 克隆，
不是 shallow：

```console
$ git config --local --get remote.origin.url
https://github.com/stickland1101/bridge.git
$ git config --local --get remote.origin.pushurl
https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git
$ git config --get remote.origin.partialclonefilter
tree:0
$ git config --get remote.origin.promisor
true
$ git rev-parse --is-shallow-repository
false
```

说明：本机全局 `url.<broker>.insteadOf=https://github.com/` 会把 github 拼写
在传输时改写到 broker；这是**绕行**，origin 原始配置仍是 github，broker 只作
pushurl。未使用 `--no-filter`/`--unshallow`/`--find-object`。

## 8. 登记面

无。新增 Go 文件与既有文件同包，随 `go build ./...` 自动编译；没有清单、
注册表、部署配置或文档索引需要登记。

## 9. 新问题

1. **colab-lab provisioning 的 broker-origin 403 仍在**：本租约
   `/work/colab-lab` 缺失，无法在本支修改 `workspace_provision.py`。建议该
   provisioning clone 同样改为 `origin=github + pushurl=broker`；否则新租约
   仍可能只拿到部分四仓，本支只是让**被绑定的目标仓**不再因缺 checkout 而死。
2. **checkout 门只修复被绑定的路径**，不会主动补齐全部四仓。若产品要求 spawn
   前四仓齐全，仍需选项 a 的 provisioning 同步；本支的四仓 smoke 证明门对四仓
   都具备修复能力，但生产触发是按 session cwd 单仓。
3. 已就绪的 checkout 不会被规范化 origin（只有触发 repair 的才改）；这是有意
   保持最小改动，避免动健康租约。
4. 5727 的 `1304c76` 不可达，其内容只能标 **UNKNOWN**，无法与 `93d68e0c` 做
   逐行对比。

## 10. 分支头自核

代码/测试提交 `8720150af4dbb237e5aa12dfa067bf7de3624d04` 已推上游：

```console
$ git ls-remote --heads origin refs/heads/fix/wsync-four-repo-checkout-20261223
8720150af4dbb237e5aa12dfa067bf7de3624d04  refs/heads/fix/wsync-four-repo-checkout-20261223
```

本结算报告单独成提交，最终 head 以报告推送后的 `ls-remote` 为准；`main`/`beta`
未动，合并待 keeper/合并门执行。

`WSYNCFour-20261223-DONE`
