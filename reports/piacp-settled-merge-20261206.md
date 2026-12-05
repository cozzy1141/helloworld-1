# bridge pi-acp retry-settled 抑制修复 — 合入报告（main 写者 / 只合入不部署）

Status: **DONE**（`main` 已快进合入；仅合入，未部署、未切 pin、未改 bundle）
Lane: merge lane（串行唯一 main 写者）
Remote（任务显式给定，**未从租约文件推断**）: `https://github.com/stickland1101/bridge.git`
报告路径: `reports/piacp-settled-merge-20261206.md`

## 0. Gate0（实测）

| 项 | 命令 | 结果 |
|---|---|---|
| 凭据 | `mkdir -p ~/.config/git`；`cp /work/credstage/.git-credentials ~/.config/git/credentials`；`chmod 600` | `stat` 600（397 bytes） |
| 凭据助手 | `git config --global credential.helper store` | rc=0（值未打印、未落盘到仓库） |
| 连通性 | `timeout 60 git ls-remote https://github.com/stickland1101/bridge.git HEAD` | **rc=0**，HEAD=`f0f697a16d4da83d03f7e14d63e65c1c700774bb` |
| 取仓 | `git clone --filter=tree:0 --no-checkout --sparse <显式 URL> repo` | rc=0；`partialclonefilter=tree:0`；未用 raw clone、未用 `--filter=blob:none` |
| 稀疏面 | `git sparse-checkout set reports .github deploy/docker`（后加 `ci` 于门禁分支） | no-checkout/sparse，`git checkout` 仅按需取 blob |
| 追加取分支 | `git fetch --filter=tree:0 origin refs/heads/merge/piacp-settled-mergeprep-20261206` | rc=0（同 promisor 配置，未做全量 fetch） |

- 首回合检查点（seg0）已推并回读：`99d6f24f3be622f31c0d2900c86d053db9626c43`
  （`refs/heads/merge/piacp-settled-merge-20261206`），`ls-remote` 回读一致。

## 1. 合入面事实（合入前快照）

| 项 | 值 |
|---|---|
| 目标 main（基） | `f0f697a16d4da83d03f7e14d63e65c1c700774bb`（f0f697a） |
| 合入源分支 | `merge/piacp-settled-mergeprep-20261206` |
| 合入源头 | `de38791e08f86dc068418bea70d37e2c7b68612c`（de38791，3598 DONE） |
| `merge-base(main, 源)` | `f0f697a16d4da83d03f7e14d63e65c1c700774bb` = **现 main** |
| main 是否为源祖先 | **是**（快进可行） |
| 源 diff 面 | 3 files，+423/-1：`deploy/docker/pi-acp-mcp-patched-dist.js`（+114/-1）、`reports/piacp-settled-mergeprep-20261206.md`（新增）、`reports/piacp-settled-next-20261206.md`（新增） |
| dist blob | main `f35d23833ff37be8ba43a99ca5fc2241648fe21e` → 源 `05c823a0b0d7cf9317b4f0966a36f57bce22d65c` |
| dist sha256 | main `795a8624…c8af5`（795a8624）→ 源 `081e5c7d…f947c`（081e5c7d） |

## 2. rebase 复核（no-op）

- `git rebase origin/main`（worktree 上等价校验）判定：`merge-base == 现 main` 且
  `git merge-base --is-ancestor f0f697a de38791` -> **yes**，故 rebase 为 **no-op**，
  分支 7 个提交 SHA **零改写**（f66368a、69bf93f、896cd27、b10aa82、1dafbd5、a0f1f20、de38791）。
- 未复用 3598 的旧 merge-tree 结论：下列 merge-tree 在**当时**的 main `f0f697a` 上重跑。

## 3. merge-tree 预演（0 冲突）

```
git merge-tree --write-tree f0f697a de38791
57e449ba01a38c429f33c4bc3954cf2038abeea7   rc=0
git rev-parse de38791^{tree}
57e449ba01a38c429f33c4bc3954cf2038abeea7
```

- 预演树 **等于** 源头树（无合并改写、无冲突、无内容 delta）。
- 合入后 main 头的树同样是 `57e449b`（见 §7 回读），与门禁跑的 head 侧树逐字节一致。

## 4. 双侧 47 包门禁（**只在 GitHub Actions 执行端**）

- 执行端：GitHub Actions（`ubuntu-latest`），workflow `piacp-settled-gate`，
  运行 **47579150415**（`gate/piacp-gate-runner-20261206` @ `4c246f1`，event=push）。
  **控制面未编译任何 Go、未打包任何 Docker 镜像**（控制面只跑 git plumbing / 静态正则 / YAML 校验）。
- 工具链（Actions 实测）：`go1.27.4 linux/amd64`、`node v24.22.3`、`Python 3.14.4`
  （go1.27.4 与 3598 lane 本地实测同版本，可比）。
- 每侧独立 job，`go test -count=1 -timeout 20m -json ./...`，逐包 + 逐用例计数：

| 侧 | ref | HEAD tree | 包 OK | 包 FAIL | 用例 pass | 用例 fail | skip | 用例总数 | 结论 |
|---|---|---|---|---|---|---|---|---|---|
| base（main） | `f0f697a` | `61d3e9b9…` | **47** | 0 | 1827 | **0** | 4 | **1831** | GATE_GREEN |
| head（源） | `de38791` | `57e449ba…` | **47** | 0 | 1827 | **0** | 4 | **1831** | GATE_GREEN |

- 逐名对账（由两侧 `gotest.json` artifact 计算，非仅计数）：
  包集合对称差 **0**；pass 用例名集合对称差 **0**；skip 集合对称差 **0**；
  失败集并集 **0**（base=∅、head=∅）；并集用例名 1827。
- `node --check deploy/docker/pi-acp-mcp-patched-dist.js`：两侧均 rc=0；
  `sha256sum` 回读 base=`795a8624…`、head=`081e5c7d…`（与 §1 blob 身份一致）。
- 证据 artifact（Actions，保留 14 天）：`piacp-settled-gate-base`（id 15958030303）、
  `piacp-settled-gate-head`（id 15956739460）；日志与 artifact 已下载到
  `/work/bridge-merge-20261206/evid/`（`art-base/`、`art-head/`、`logs/gate-logs.zip`）。

## 5. settled 锚点 11/11 + 端口语义 6/6（两侧实测）

| # | anchor | base f0f697a | head de38791 |
|---|---|---|---|
| A1 | `var SESSION_STATS_TIMEOUT_MS = 1e3;` | PASS (:93) | PASS (:93) |
| A2 | 字段序 `turnError=null` → `turnEmpty=false` → `pendingTurn=null` | PASS (:939/940/942) | PASS (:944/945/956) |
| A3 | `async settleTurn() {` | PASS (:1099) | PASS (:1147) |
| A4 | `case "auto_retry_start": {` | PASS (:1425) | PASS (:1510) |
| A5 | `case "agent_end": {` | PASS (:1482) | PASS (:1583) |
| R1 | `turnEmpty=false` 字段初始化唯一 | PASS | PASS |
| R2 | `startTurn` 内 `this.turnEmpty=false` 唯一 | PASS (:1169→:1172) | PASS (:1254→:1257) |
| R3 | `settleTurn` 读 `this.turnEmpty` 决定 `"empty"` | PASS (:1115) | PASS (:1200) |
| R4 | `turn_end` 以 `stopReason==="empty"` 写 `turnEmpty` | PASS (:1472) | PASS (:1573) |
| R5 | R2 位于 `pendingTurn` 赋值之前 | PASS | PASS |
| R6 | `settleTurn` 在 reason 计算前不覆写 `turnEmpty` | PASS | PASS |
| — | **锚点小计** | **11/11** | **11/11** |
| S1–S6 | 端口语义（retry 守卫 / settled 清理 / 看门狗 / 耗尽可见错误） | 0/6（**控制组**） | **6/6** |

- base 侧 S1–S6=0/6 是**预期控制组**：证明这 6 项是端口新增面，而非 main 既存行为。

## 6. 合入动作（快进，无 merge commit）

```
git push origin de38791e08f86dc068418bea70d37e2c7b68612c:refs/heads/main
   f0f697a..de38791  de38791e08f86dc068418bea70d37e2c7b68612c -> main
PUSH_RC=0
```

- 合入前再次 `ls-remote` 确认 main 仍为 `f0f697a`（未漂移），故为**纯快进**；
  未产生 merge commit、未 rebase 改写任何源提交。

## 7. 推送后主分支回读

| 回读项 | 值 |
|---|---|
| `git ls-remote <显式 URL> refs/heads/main` | `de38791e08f86dc068418bea70d37e2c7b68612c`（rc=0） |
| main 树 | `57e449ba01a38c429f33c4bc3954cf2038abeea7`（= 门禁 head 侧树 = merge-tree 预演树） |
| main dist blob / sha256 | `05c823a0b0d7cf9317b4f0966a36f57bce22d65c` / `081e5c7d1cad92c50b92f1522be414d7871303f0ceea43201a3d5e17ddef947c` |
| 源分支 `merge/piacp-settled-mergeprep-20261206` | `de38791`（未改写） |
| 本报告提交 | main 上的 docs-only 提交（sha 回读见 §12） |

## 8. Validation 声明（本 lane 显式声明）

**已执行并留证（本 lane 亲自跑，命令与结果见上）**

1. Gate0 凭据/连通性/取仓约束（`--filter=tree:0` + sparse/no-checkout，无 raw clone、
   无 `blob:none`）。
2. rebase 复核：`merge-base == 现 main`、main 是源祖先（rebase no-op，SHA 未变）。
3. `git merge-tree --write-tree` 预演：rc=0，预演树 == 源头树（0 冲突/0 内容 delta）。
4. 双侧 47 包门禁在 **GitHub Actions** 执行端复跑（run 47579150415）：47/47 包、
   1831/1831 用例（1827 pass + 4 skip）、**0 FAIL**；逐名集合对称差 0。
5. 锚点 11/11 双侧、端口语义 6/6（head）/0/6（base 控制组）、`node --check` 双侧 rc=0、
   dist sha256 身份回读。
6. 推 main 后 `ls-remote` 回读 main 头（`de38791`）与树（`57e449b`）。

**未执行（明确不在本 lane 范围）**

- 未部署、未重启任何执行端、未改任何 pin / bundle / artifacts（`bridge-artifacts`、
  `internal/artifact/agents.json`、colab-lab `harness/artifacts-colab.json`、
  `harness/modelscope_lease.py` 全部未动）。
- 未重建 `pi-acp-pkg.cjs` bundle（不产出新 sha，3586/pin 切换归下一 lane）。
- 未在控制面编译 Go、未在控制面打包 Docker 镜像（构建面只有 Actions）。
- 说明：推 main 触发了仓库既有的 `docker.yml`（main push 即 build+push GHCR），
  该运行为**构建**（非部署），本 lane 未使用其产物。

**零 delta 声明（明写）**

- 合入为**快进**：`main@de38791` 的树与门禁 head 侧的树同为 `57e449b`，合入动作本身
  **零代码 delta**；因此未在“合入后”重复跑一遍门禁（重复跑的是同一棵树）。
- 若需独立复核：向 `gate/piacp-gate-runner-20261206` 再推一次提交即触发复跑同一脚本
  （workflow 未进 main，故 `workflow_dispatch` 不可用；计数/锚点脚本内联在 workflow 中，
  不依赖仓库其他文件）。

## 9. 合入后冒烟任务书（本 lane 不执行，随终稿交付）

### 9.1 前置事实（本 lane 已回读，冒烟时再确认一次）

| 项 | 期望值 |
|---|---|
| bridge main | `de38791e08f86dc068418bea70d37e2c7b68612c` |
| main dist blob / sha256 | `05c823a0…` / `081e5c7d1cad92c50b92f1522be414d7871303f0ceea43201a3d5e17ddef947c` |
| 生产 pin bundle（旧，未动） | `/work/pi-acp-pkg.cjs` sha256 `a5d0223886245cfc848efdfd2057c275423e028fd4d13c914c00f6e19326630b` |
| 预存不一致（切换时必修） | `bridge-artifacts/pi-acp-pkg.cjs.sha256` 与 `internal/artifact/agents.json` 写 `c3834966…`，实际文件 `a5d02238…` |

### 9.2 冒烟步骤（建议顺序，全部在**执行端/Actions**完成）

1. **合入态回读**：`git ls-remote` main == `de38791`；`git cat-file -s`/`sha256sum` dist == `081e5c7d…`；
   `node --check deploy/docker/pi-acp-mcp-patched-dist.js` rc=0。
2. **bundle 重建（新谱系）**：从 main 在执行端跑 `scripts/build-pi-acp-pkg.sh <outdir>`
   （禁止控制面本地构建），记录 esbuild 精确版本（脚本未 pin esbuild，sha 依赖工具链）
   与产物 sha256；不得照抄 `af602d8d…`/`08c5641a…`，以本次重建 sha 为准。
3. **pin 三处对齐（另 lane）**：上传 `bridge-artifacts/pi-acp-pkg.cjs`；把
   `pi-acp-pkg.cjs.sha256` 改成**文件实际 sha**（同时修掉 `c3834966` 预存不一致）；
   同步 bridge `internal/artifact/agents.json` 与 colab-lab `harness/artifacts-colab.json`、
   `harness/modelscope_lease.py`；raw URL 回读 sha256 必须与 pin 一致。
4. **部署与磁盘校验**：重启受影响执行端后，核对 `/work/pi-acp-pkg.cjs` 磁盘 sha == pin ==
   artifacts raw sha；ACP 握手成功。
5. **用例矩阵**（`tests/test_piacp_retry_settled.py`，node v22+）：默认跑；再用
   `PIACP_BUNDLE_BASE=<旧 a5d02238 bundle>` 做 base 对照，期望全绿且 base 对照能复现
   “退避期 ~2.1s 提前收尾”的旧 bug（证明用例有效）。
6. **真实 pi 重试探针**：pi 1.5.2 与 1.8.0 各一轮——
   recover：turn 必须越过退避期，退避期间**不得**出现 turn_end/`agent_settled` 提前收尾；
   exhaust：必须给出可见错误（`_meta.piAcp.error.kind="auto_retry_exhausted"`）并
   `resolve("error")`，不得静默 `end_turn`；wedged：看门狗（`PI_ACP_RETRY_WATCHDOG_MS`，默认 180s）
   到期必须可见失败而非挂死。
7. **回归关注点（turnEmpty 语义）**：`turn_end` 置位 → `startTurn` 复位 → `settleTurn` 读值
   的链路不得断；补 empty-turn / silent-interrupt 回归（main 新增状态，端口已保留）。
8. **观察窗口**：观察 1 个窗口（建议 ≥30min 或 ≥50 次 turn），确认无提前收尾、无
   重试泄漏（`retryPending` 残留）、无 watchdog 误触发。

### 9.3 验收判据

- 步骤 1–4 全部 SHA 一致 + 握手成功；步骤 5 矩阵全绿（含 base 对照复现旧 bug）；
  步骤 6 三个探针（recover/exhaust/wedged）行为符合预期；步骤 8 窗口内零提前收尾。
- 任一判据不符：**回滚 pin 三处**（artifacts sidecar、`agents.json`、colab-lab 两文件）到
  旧 `a5d02238…`，重启后按旧 sha 复验即可（bundle 文件与旧 pin 保留）。

### 9.4 冒烟任务书不做的事

- 不在控制面编译/打包；不动 bridge main 代码（若冒烟发现缺陷，另开 fix lane，不在本 lane 打补丁）。

## 10. 遗留与风险

1. **预存 sha 不一致**：`bridge-artifacts/pi-acp-pkg.cjs.sha256` 与 `agents.json` 写
   `c3834966…`，实际 `a5d02238…`——pin 切换 lane 必须一并修（否则部署校验必挂）。
2. **bundle sha 不可复现**：`scripts/build-pi-acp-pkg.sh` 未 pin esbuild；建议 pin 或记录精确版本。
3. **门禁覆盖边界**：本次门禁是 Go 全量（47 包/1831 用例）+ dist 静态锚点/语义/语法；
   **不含** live pi 行为验证（见 §9 冒烟任务书），故“合入完成”不等于“行为验收完成”。
4. **临时 CI 资产**（分支-only，未进 main）：`gate/piacp-gate-runner-20261206`
   （workflow `piacp-settled-gate`；向该分支再推提交即可复跑，`gate/**` 触发）；
   `merge/piacp-settled-merge-20261206`（seg0 检查点，`99d6f24`）。
   首版 `gate/piacp-settled-20261206` 因 `workflow_dispatch` 要求 default branch 而不可用，已删除。
   余下两个分支可直接删，不影响 main。
5. **Actions 连带构建**：推 main 触发既有 `docker.yml`（build+push GHCR），属构建不属部署。

## 11. 交付物索引

| 工件 | 位置 |
|---|---|
| 本报告 | `reports/piacp-settled-merge-20261206.md` @ main |
| 合入源报告（3598） | `reports/piacp-settled-next-20261206.md`、`reports/piacp-settled-mergeprep-20261206.md` @ main |
| 门禁 workflow | 分支 `gate/piacp-gate-runner-20261206`：`.github/workflows/piacp-settled-gate.yml` |
| 门禁运行 | Actions run 47579150415（base/head 双 job 均 success） |
| 门禁证据 | artifact 15958030303 / 15956739460；本地 `/work/bridge-merge-20261206/evid/` |
| 锚点脚本 | `/work/bridge-merge-20261206/evid/anchor_check.py`（与 workflow 内联版同逻辑） |

## 12. 交付回读（closeout）

| 项 | 值 |
|---|---|
| 快进合入 | `f0f697a..de38791` -> main（无 merge commit） |
| 报告提交（正文） | `2997360c0a5b0171e9a095869096574536b48bd6`（2997360，docs-only） |
| 报告 blob / 字节 | `3ab7e55849091fad2197f1951c3c513930ff07b7` / 14429 bytes（2997360 版，末行 marker 唯一） |
| `ls-remote` main 回读 | main = `2997360`（rc=0，报告推后） |
| 内容回读方式 | GitHub contents API（`?ref=main`）解码比对：标题、末行 marker 命中 1 次；`raw.githubusercontent` 推送后短时间 404（CDN 延迟），不作为判据 |
| 门禁运行 | Actions run **47579150415**：`gate (base)`、`gate (head)` 双 job 均 success |
| 连带构建（Actions，非部署） | 47580050763（de38791）被 `docker.yml` 的 concurrency 取消（同 group 后续 push 取消前一运行）；**47580204958**（2997360）relay / control / executor 三镜像均 success |
| 源分支 | `merge/piacp-settled-mergeprep-20261206` = `de38791`（未改写） |
| 本收尾节所在提交 | 紧随本节的 docs-only 提交（sha 由 closeout 的 `ls-remote` 回读，文件内不自引用） |

PIACP-SETTLED-MERGE-DONE
