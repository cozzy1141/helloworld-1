# Kaggle claim dataset 挂载失败根因诊断（branch-only）

- 分支：`diag/kaggle-mount-rootcause-20261207`
- 基线：`origin/main 647e54a09af7df7083854e130689b650dfa9d42d`
- 远端（显式）：`https://github.com/stickland1101/colab-lab.git`
- 工作目录：`/tmp/kaggle-mount-diag-20261207`（独立克隆 `repo/`）
- 纪律：只建分支、只推该分支；未合 main、未部署、未重启控制器、未推 kernel、未消耗预算。
- Gate0：`mkdir -p ~/.config/git` → 复制 `/work/credstage/.git-credentials` → `chmod 600`
  → `git config --global credential.helper store` → `git ls-remote <显式远端> HEAD rc=0`
  （远端 HEAD `647e54a…`）。凭据值未打印/未落报告。

## 0. 取证边界（先写清楚）

- 指定 token 路径 `~/.config/kaggle/token-staging-campsbalser` 在本执行端不存在；
  仅做存在性检查，未读取/转储任何 token 内容。控制面日志路径在本容器不可见。
- 因此 Kaggle API 只读复核（kernels status/list、datasets list/status/files）无法完成；
  公开匿名探测仅确认 `datasets/list?search=bridge-nonce-0` 返回 `[]`（private），
  `kernels/list?user=balsercamps` 返回 HTTP 401。该缺口在结论中显式保留。
- 可用证据：主代理实证日志摘要、仓库基线代码、既有诊断报告、Kaggle CLI 2.0.2
  本地源码（只读）、离线可重复的 mock API 测试。

（分段写入中：段 1/…）

## 1. 结构性根因证据链（代码级可复现）

1. **kernel slug 每代唯一，dataset slug 却按 slot 固定**。基线 `kernel_slug()` 用
   UTC 秒戳，`KernelNonceChannel.dataset_slug(slot)` 固定返回
   `bridge-nonce-<slot>`；`_start_lease()` 每代都 `datasets_upsert` 到同一个 ref。
   因此 05:59 / 11:38 / 17:03 三代同 slot 的 kernel 在平台侧共享一个 dataset ref。
2. **退役会删掉共享 ref，作用域不受代际限制**。`_delete_nonce_dataset()` 按
   `nonce_dataset` 字符串调用 `datasets delete`；只要任一前代在claim已消费或
   grace 到期后退役，就会删除后代仍引用的同一 dataset。主代理确认今日 `deleted_at=0`
   只覆盖其抽查的那条记录，不能排除同 slot 其它代/重试路径的删除。
3. **kernel metadata 不钉 dataset 版本**。本地 Kaggle CLI 2.0.2 的
   `validate_dataset_string()` 明确支持 `owner/slug/version` 三段式，但基线
   `KernelSpec.metadata()` 只写 `owner/slug`。长排队（5.4h）期间 upsert 产生新版本，
   kernel 可能挂载到与当前 claim 文件不一致的快照；`ready` 状态与文件清单检查只证明
   平台侧 dataset 可用，不能证明 kernel 侧 `/kaggle/input` 已挂到该版本。
4. **bootstrap 只扫一层 glob**。基线 `CLAIM_DATASET_GLOB=/kaggle/input/*/bridge-claim.json`，
   不能覆盖平台可能使用的 `/kaggle/input/<slug>/<version>/bridge-claim.json`。本执行端
   因缺 token 无法直证实际布局，但该盲区与“平台 ready、kernel 内 1800s 始终不见文件”
   的现象一致，属结构性（非等待时长）失败模式。
5. **对照组缺口**：无 token 无法只读列出 balsercamps kernel / dataset，故未能给出
   成功挂载 kernel 的 API 元数据对照；报告中不伪造该证据。

（分段写入：段 2）

## 2. 分支修复（只在该分支，未合 main）

- `harness/kaggle_lease.py`
  - 新增 `nonce_dataset_slug_suffix(slot, now)`：UTC 秒 + 毫秒，确定性、不含 nonce；
    `nonce_dataset_slug()` 返回完整 `bridge-nonce-<slot>-<stamp><millis>`。
  - `KaggleLeaseConfig.nonce_dataset_unique` 默认 `True`（可由测试/回滚显式关闭）。
  - `KernelNonceChannel.dataset_slug(slot, suffix="")` 与 `build_dataset(..., slug_suffix="")`
    支持后缀；`_start_lease()` 每代把唯一后缀传给 dataset 构建，写出的
    `bridge-claim.json`、`kernel-metadata.json:dataset_sources`、租约 `nonce_dataset`
    三者使用同一 ref。
  - 效果：前代退役的 `datasets delete` 只命中它自己的唯一 ref，不再跨代误删。
- `kaggle/bootstrap.py`
  - `CLAIM_DATASET_GLOB` 默认改为 `/kaggle/input/**/bridge-claim.json`；
    `glob.glob(..., recursive=True)` 同时覆盖一层 slug 目录与版本子目录，
    `BRIDGE_CLAIM_DATASET_GLOB` 覆盖语义保持不变。
- 未改：预算、claim TTL、删除 grace(2700s)、bootstrap 等待(1800s)、控制器运行状态。
- 远端分支：`diag/kaggle-mount-rootcause-20261207`
  （显式远端 `https://github.com/stickland1101/colab-lab.git`）。

（分段写入：段 3）

## 3. 流程修复与固化

- **代际隔离成为硬约束**：一个 kernel 启动周期只能引用一个 freshly-built dataset ref；
  该 ref 由 `nonce_dataset_slug_suffix()` 生成，随 kernel slug 同一时钟快照落盘。
  任何退役/清理只按该 record 的 `nonce_dataset` 删除，禁止按 slot 通配删除。
- **push 前门禁（既有修复保留）**：`_wait_for_nonce_dataset_ready()` 先查 status，
  再查 `datasets files` 是否含 `bridge-claim.json`；不通过则走 push_failed 清理，
  不进入预算已消耗后的 kernel push。测试用假 API 序列覆盖，无 sleep/retry。
- **kernel 内读取门禁**：递归 glob 覆盖版本子目录；若平台布局再变，
  用 `BRIDGE_CLAIM_DATASET_GLOB` 定点覆盖，无需改代码/重启控制器。
- **本次执行未做**：重启控制器、推 kernel、datasets create/delete、kernels delete、
  合 main、部署、消耗预算。控制器此前已由主代理停止，本代理保持停机状态。
- **待授权后的只读复核清单**（有 token 时在控制面执行，本端不执行）：
  1) `kaggle kernels status balsercamps/<已推 slug>` / `kernels output`；
  2) `kaggle datasets list -s bridge-nonce-0`、`datasets status`、
     `datasets files balsercamps/<ref>`；
  3) 从一个成功挂载 dataset 的对照 kernel 读取 `/kaggle/input` 实际树；
  4) 若出现 `/kaggle/input/<slug>/<version>/...`，确认分支的递归 glob 已覆盖。

（分段写入：段 4）

## 4. 测试与基线对照

- 定向测试（离线 mock）：
  - 基线 `origin/main 647e54a`：`103 passed`。
  - 分支：`106 passed`；新增 3 个确定性测试，均为假 API / 临时目录，无真实
    sleep、无 retry 循环、无 Skip：
    - `test_nonce_dataset_slug_is_unique_and_secret_free`
    - `test_successor_start_uses_isolated_nonce_dataset_ref`
    - `BootstrapClaimTest.test_read_claim_dataset_finds_version_subdirectory`
- 全量测试（脱离运行 + 轮询日志）：
  - 基线：`25 failed, 1382 passed, 8 skipped in 547.75s`。
  - 分支：`25 failed, 1385 passed, 8 skipped in 554.81s`。
  - 失败集合逐项 diff 完全一致（25/25），多出的 3 项通过即上述新增测试；
    既有失败源于本环境缺 `mcp_server_colab_exec`、`HOME=/tmp` 期望差异及
    全量顺序下 rotation 用例漂移，均与本分支改动无关。
- 分段提交（8 段，每段 ≤150 行；报告每块 ≤40 行写一块推一块）：
  `8187cb5 → 72a80d1 → aa2ee45 → 131712c → fd08a2f → 89d1f89 → 5187de4 → 47ccae5`。
- 远端读回：`git ls-remote` 显示分支指向 `47ccae5…`；main 未动。

## 5. 结论与边界

- 代码层根因已在分支修复并冻结为测试：固定 slot dataset ref 的跨代复用/误删，
  以及 bootstrap 单层 glob 盲区。二者均解释了“平台 ready 但 kernel 1800s 内
  始终看不到 claim 文件”的非时序失败。
- 平台层结论（真实挂载布局、已推 kernel 的 `dataset_sources`、dataset 版本时序）
  因缺指定 token 无法在本端只读复核；不据推测下最终平台定论。
- 未合入、未部署、未重启控制器、未推 kernel、未消耗预算；等待授权后再做
  只读 API 复核与是否合入的决策。

（报告完）
