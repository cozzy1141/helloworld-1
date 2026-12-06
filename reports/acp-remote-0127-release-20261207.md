# bridge acp-remote 0.1.27 发布报告（build + release only）

- 日期：2026-12-07
- 分支：`release/acp-remote-0.1.27-20261207`
- 唯一合法远端（显式）：`https://github.com/stickland1101/bridge.git`（未从租约文件推断）
- 前提 main（基线）：`b82221049f1eaccafe9f37ca42d522410c45d53c`
- 上一版：`0.1.26`（FI + termdisplay + pump 宽限合车，已部署）
- 本车范围：**仅版本号与发布物**。不改守卫语义、不改启用门 / probe / spec 语义（spec 仅更新 acp-remote 版本 / sha 钉子）。控制面部署由监督在 DONE 后执行，本刀不部署。

## 0. Gate0

- 凭据：`~/.config/git/credentials` 与 `~/.git-credentials` 均 600，`credential.helper=store`。
- `GIT_TERMINAL_PROMPT=0 git ls-remote ... refs/heads/main` → rc=0，`b82221049f1eaccafe9f37ca42d522410c45d53c`（== 前提 main，无漂移）。
- `gh auth status` → 可用（账号 stickland1101，Actions 查询就绪）。

## 1. S0 骨架

- 从前提 main `b822210` 建分支 `release/acp-remote-0.1.27-20261207`。
- 骨架提交 `e653cc9`（`chore(release): acp-remote 0.1.27 skeleton`）已推。
- `git ls-remote origin refs/heads/release/acp-remote-0.1.27-20261207` 回读 = `e653cc99f031b7d6bebe5013b76cf2b750b5a938` == 本地 HEAD ✅

## 2. S1 版本钉子盘点（全仓 grep `0.1.26`）

命令：`grep -rn "0\.1\.26" . | grep -v '^./.git/'`

### 须升 0.1.27（代码钉子）

| 文件:行 | 内容 | 处置 |
| --- | --- | --- |
| `internal/agents/spec.go:116` | `Version: "0.1.26"`（RenderAntigravitySpec 渲染版本） | 升 `0.1.27` ✅ |
| `internal/agents/spec.go:219` | `out.Version = "0.1.26"`（RenderSpec 兜底版本） | 升 `0.1.27` ✅ |
| `internal/agents/driver_antigravity.go:60` | 注释「0.1.26 发布：GH run 47640382392 …」+ `antigravityACPRemoteSHA256` 常量 | 注释改指 0.1.27；sha 常量先置 64-zeros 占位，S4 回填 ✅ |

### 历史记录保留（不改）

| 文件 | 说明 | 处置 |
| --- | --- | --- |
| `reports/acp-remote-0.1.26-release-20261206.md` | 上一版发布报告（含旧 sha、旧 tag） | 保留（历史） |
| `reports/acp-stopreason-valid-20261206.md` | 提及「现役 0.1.26」「0.1.27 为下一发车」 | 保留（历史） |
| `reports/dash-producers-merge-20261206.md` | 提及「0.1.26 之后」 | 保留（历史） |
| `reports/pump-grace-merge-20261206.md` | 0.1.26 发布车后续段 | 保留（历史） |
| `reports/pump-settle-grace-20261206.md` | 0.1.26 合入顺序 | 保留（历史） |
| `reports/stopreason-seg1-inventory-20261206.md` | 提及 0.1.26 后下一发车 | 保留（历史） |

### 非钉子（不动）

| 文件:行 | 内容 | 说明 |
| --- | --- | --- |
| `cmd/acp-remote/deferred_frame_test.go:5,72` | 测试夹具 `"version": "0.1.21"` | 测试输入，非发布钉子，不动 |
| `scripts/update-remote-specs.py` | 部署期用 dist tarball sha 重渲染控制面 9 个 spec（bump_patch 逻辑） | 部署侧工具，仓内无 0.1.26 字面钉子 |

> registry / dist 清单说明：仓内无独立 registry/dist 版本清单文件；`registry` 指控制面 9 个 codeg remote spec JSON（部署侧，由 `scripts/update-remote-specs.py` 从 `dist/acp-remote.tar.gz` sha 重渲染）与 GHCR 镜像 tag，均在本刀部署清单（§7）交代，不在仓内改。仓内唯一 spec sha 钉子即 `antigravityACPRemoteSHA256`。

## 3. S2 升版与双侧自洽

升版提交 `7e1f3fd`（`chore(release): bump acp-remote pins to 0.1.27`）已推。改动仅 3 处钉子，无逻辑改动。

### 双侧对账（基线 b822210 vs 升版树 7e1f3fd）

方法：两个 git worktree（`/tmp/wt-base` @ b822210、`/tmp/wt-bump` @ 7e1f3fd），各跑 `go vet ./...` + `go test ./...`，比对失败集对称差。

- `go vet ./...`：双侧 rc=0，输出对称差为空（`VET-SYMMETRIC-EMPTY`）。
- `go test ./...`：双侧各 48 个包，全部 `ok`，**FAIL 行数双侧均 = 0**；包结果集（status+pkg）`diff` 为空（`PKG-SET-IDENTICAL`）。
- **失败集对称差 = 0**（双侧失败集均为空集）。
- `sessionclient` `-race`：升版树 `ok …12.838s` rc=0；基线 `ok …12.642s` rc=0。双侧绿。

无 flake 需证伪（双侧零失败）。

## 4. S3 合入与打标

- 合入前确认远端 main 仍 `b822210`（无漂移），本刀为唯一 main 写者。
- `git merge --no-ff release/acp-remote-0.1.27-20261207`（无 force）。
- 合入提交（新主头）：`4543168fa5094aa1c07d08feeecda9d9c43328e9`
  - 双亲：`b82221049f1eaccafe9f37ca42d522410c45d53c`（旧 main） + `cc476ee3b07a8187b4433e375b1bb0420925dde6`（release 头）
  - `git merge-base --is-ancestor b822210 HEAD` → 0（旧 main 为祖先）✅
- 推 main：`b822210..4543168`；`git ls-remote origin refs/heads/main` 回读 = `4543168fa5094aa1c07d08feeecda9d9c43328e9` ✅
- tag：`v0.1.27`（annotated，对象 `c0c56ccad5d3918b7aa4f0d08e9627c6c0757699`）→ 解引用 `4543168…`；已推远端，`ls-remote` 回读一致 ✅

### docker workflow（对新主头 4543168）

- run `47711940211`（event=push, headSha=4543168…）：`completed/success`；jobs `control` / `relay` / `executor` 均 `success`。

### GHCR 登记（只登记，不部署）

| 仓库 | tag | http | digest | rev 标签 | version 标签 |
| --- | --- | --- | --- | --- | --- |
| `ghcr.io/stickland1101/bridge-control` | `4543168` | 200 | `sha256:97824cf43a39dd5cd101652a2a79e0d2ffa134954fadcc1fe97043ec9ca559b9` | `4543168fa5094aa1c07d08feeecda9d9c43328e9` ✅ | `0.1.27` |
| `ghcr.io/stickland1101/bridge-relay` | `4543168` | 200 | `sha256:b168757381db09fd32abe3ff7ab95dedfe419470c19ca748e60f38c321319716` | `4543168fa5094aa1c07d08feeecda9d9c43328e9` ✅ | `0.1.27` |

两仓 `:4543168` manifest 均 `http=200`（OCI index，多架构），`org.opencontainers.image.revision` 标签 == 新主头 `4543168…` ✅。

> 说明：S3 主头 spec sha 仍为占位（S4 回填）。docker 镜像内编译的默认 sha 为占位值，但部署时 spec 由 `scripts/update-remote-specs.py` 从 `dist/acp-remote.tar.gz` 实 sha 重渲染（见 §7），故不影响部署自洽；仓内/main 最终头的 sha 钉子由 S4 回填为真实产物 sha。

<!-- CONTINUE -->