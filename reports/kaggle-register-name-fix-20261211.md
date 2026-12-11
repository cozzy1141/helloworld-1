# Kaggle 一等池裸 `kaggle` 注册名修复报告（2026-12-11）

- 分支：`fix/kaggle-register-name-20261211`（自 colab-lab `c470e1f` 切出）
- 目标：仅推分支，不合入 main、不部署、不重启控制器、不碰控制面本地 checkout
- 完成 marker：`KAGGLE-REGISTER-NAME-FIX-20261211-DONE`

## Gate0

- 落点 hostname `c26e9dda1699`（12 位 hex，单凭此不判定沙箱）；`pwd=/work/colab-lab-kaggle-regname`，`/work` 存在，`/etc/resolv.conf` 由 Docker 生成且 search 域为 `codatalab-user-runtimes.internal`——按租约宿主判据放行，不是 `hcss-ecs-47d5` 控制面。
- 隔离目录：`/work/colab-lab-kaggle-regname/colab-lab`；会话 /tmp：`/tmp/lane-01a26576-6649-7330-8f9c-8e95ebb8857b`（全量 pytest 日志落此，完工清理）。
- 磁盘预检：`df -h /work /tmp` 可用 103G（>20G）。
- clone 使用 `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`，无匿名 clone；未读写控制面本地 checkout（其 27 处未提交改动保持原样）。

## 现状与根因

- `harness/kaggle_lease.py:register_name_from_lease_id` / `backend_name` / `kernel_slug`：controller 把
  `<owner>/bridge-kaggle-<slug>-<slot+1>-<stamp>` 写进 lease_id，并把
  `backend_name(slug, slot)`（`kaggle-balsercamps*`）写进 lease 文件 `Backend`。
- `kaggle/bootstrap.py` 的同名镜像函数、`register_name_from_claim` 的优先级是
  env `BRIDGE_NAME` > claim lease_id 派生 > claim meta backend 映射 > 默认；因此 dataset 主路径里
  lease_id 派生压过 `CLAIM_BACKEND_TO_REGISTER_NAME={"kaggle":"kaggle"}`，新 kernel 仍注册为
  `kaggle-balsercamps*`，到不了裸 `kaggle`，19020 不翻 200。
- `backend_name` / `kernel_slug` 本身不改：它们仍定义探针与回退口径。

## origin/main 上的“注册名修复”核查

- `27b332c fix(kaggle): register new kernels as kaggle, not kaggle-probe`（代码变更，`kaggle/bootstrap.py`
  的映射 `kaggle-probe`→`kaggle`）**已在 origin/main**（`git merge-base --is-ancestor` 为真），并非只改文档；
  但其效果只覆盖 claim meta backend 映射，随后被 lease_id 派生路径压过。
- `36d0c1e fix(kaggle): per-lease unique register name from claim lease_id + slot policy templates`
  **也已在 origin/main**（经 `21ae586` 合入），它正是当前 `kaggle-balsercamps*` 注册名的来源。
- `81773d6..f0d20d6 docs: kaggle register name merge report section 1..9` 系列**只新增
  `reports/kaggle-register-name-merge-20261210.md`，确为文档提交**；它们记录的是 36d0c1e 的合入与验证，
  不含把新 kernel 改成裸 `kaggle` 的代码。结论：main 上没有一个能解决本 P1 的后续代码修复。

## 本分支改动

- `harness/kaggle_lease.py`、`kaggle/bootstrap.py`：两处 `register_name_from_lease_id` 保持逐字镜像语义：
  - 一等池生产形态 `<owner>/bridge-kaggle-<slug>-<slot+1>-<stamp>` → 裸 `kaggle`；
  - 探针形态（slug 或整个 id 含独立 `probe` 段）→ 仍按 `backend_name(slug, slot)` 派生原名，例如
    `bridge-kaggle-probe-1-...` → `kaggle-probe`、`bridge-kaggle-balsercamps-probe-3-...` → `kaggle-balsercamps-probe-3`；
  - 已是 `kaggle` / `kaggle-<name>` 的裸名原样透传，避免 `kaggle-kaggle-probe` 双前缀；
  - 非生产 id（如 `K-LEASE-1`）保留既有净化兜底 `kaggle-k-lease-1`。
- 控制器 lease 文件 `Backend` 与 bootstrap serve 注册名同时变为裸 `kaggle`，两侧仍恒等。
- env `BRIDGE_NAME` 最高优先级、探针路径、槽位策略模板与端口均未改动。

## 测试

- 新增/更新锁点：
  - `tests/test_kaggle_lease.py`：镜像恒等；一等池（含任务给出的 `...20261211T072127`）返回 `kaggle`；
    探针生产形态与裸名保留原名；起租约/接班 lease `backend == kaggle`。
  - `tests/test_kaggle_bootstrap_register_wiring.py`：claim → argv `-name` 一等池为 `kaggle`；
    探针 lease 仍得 `kaggle-probe`；重启同名稳定。
- 定向（kaggle/lease/admin/rotation/plug 相关 10 个文件）：`217 passed`。
- 全量 `python3 -m pytest tests/ -q`：`25 failed, 1664 passed, 8 skipped, 66 subtests passed`。
  25 个失败与 `reports/kaggle-register-name-merge-20261210.md` §5 记录的环境基线逐条相同
  （21 项缺 `mcp_server_colab_exec` 的 script-error，另 4 项 HOME/探测类环境断言），
  本分支零新增失败；kaggle 相关定向统计 `82 passed`。
- 未运行任何控制面部署、未启动/重启 kernel、未改 relay 策略模板。

KAGGLE-REGISTER-NAME-FIX-20261211-DONE
