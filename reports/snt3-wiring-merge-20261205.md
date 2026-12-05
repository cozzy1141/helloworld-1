# SNT-3 哨兵接线 · 合入报告（串行 main-writer lane）

> lane：`lab` 合入任务（本轮 colab-lab 唯一写 main 者）
> 合入分支：`merge/snt3-wiring-20261205`（新建，基线 = 合入前主头）
> 状态：进行中（见末行 marker）

## seg0 · 起点自证（Gate0）

### 0.1 显式远端 + 凭据自证

- **显式远端**（禁止从租约文件推断）：
  `https://github.com/stickland1101/colab-lab.git`
- 凭据可达：`~/.config/git/credentials`（0600，可读，未打印明文）；
  `~/.git-credentials` 不存在，按「任一可达」规则以 `~/.config/git/credentials` 为准。
- `mkdir -p ~/.config/git` 后自证：

```
$ GIT_TERMINAL_PROMPT=0 git -c credential.helper="store --file=$HOME/.config/git/credentials" \
    ls-remote https://github.com/stickland1101/colab-lab.git HEAD
168c5a9ccf3224051d6981b0954d0c4151f4f26a	HEAD
rc=0
```

### 0.2 克隆后三头回读（实测，非推断）

| 头 | 实测 SHA | 预期 | 结论 |
|----|----------|------|------|
| `main` | `168c5a9ccf3224051d6981b0954d0c4151f4f26a` | `168c5a9` | **一致，基线未前移** |
| `feat/snt3-wiring-20261205` | `231986bdfce61cddcf1e0e40241c6db472fd6e23` | `231986bd` | **一致（SNT3-WIRING-DONE）** |
| `merge/snt3-wiring-20261205` | 远端原本不存在 → 本 lane 新建 | 新建 | 本块首推后回读（见 0.4） |

### 0.3 预定 rebase 点 / 回滚点 / 旧分支处理

- **预定 rebase 点**：`feat/snt3-wiring-20261205 @231986bd` rebase 到
  `main @168c5a9c`（即本合入分支起点）。原分支 `feat` 分支自身**不改写**，
  rebase 产物只落在 `merge/snt3-wiring-20261205`。
- **回滚点（合入前主头）**：`168c5a9ccf3224051d6981b0954d0c4151f4f26a`
  —— 合入后的第一父链必须含此提交，回滚即 `git reset --hard 168c5a9c`。
- **旧分支 `snt3-merge-20261205 @390f0a0` 不作合入基线**：仅为合入预演骨架，
  落后 main 82 个提交；本次以 main 直出的 `merge/snt3-wiring-20261205` 为准。

### 0.4 启用门保持关闭（本 lane 声明）

本合入**不触碰**启用门逻辑，逐项结论待终稿复核，声明先行：

1. `floor.include_leased_pools` 保持关闭，本合入不改该开关与其读取逻辑；
2. `evaluate_supply` 默认 `enabled=False` 不变；
3. 储备不计入 floor 的既有语义不变；
4. 接线只写 shadow/生存日志：不扣预算、不进全局计数、不建租约。

### 0.5 本轮约束

- 只动接线相关文件与报告；不改 rotation/supply 策略语义；不改 SNT-2/SNT-4 实现文件。
- Docker/GHCR 由监督执行：本 lane 不打包、不部署、不本地构建镜像；
  终稿注明待监督拉 GHCR 镜像。
- 分块提交、逐块推送并回读远端头；末行 marker 为物理最后一行。

## seg1 · rebase 至现 main（冲突逐项）

**rebase 形态**：`feat/snt3-wiring-20261205 @231986bd` rebase 到 `main @168c5a9c`
（原 merge-base `1e662f9d`；`feat` 分支自身不改写，产物只落合入分支）。6 提交全部重放，
**2 处冲突**，均在 import 块：

| # | 文件 | 冲突性质 | 解决方式 |
|---|------|----------|----------|
| 1 | `harness/kaggle_lease.py` | 文本重叠、语义正交：main 侧 SNT-1 在 `import config` 后加 `import survival_log`，feat 侧接线加 `import sentinel`，同一插入点 | 双侧保留：`import sentinel` / `import survival_log`（字典序） |
| 2 | `harness/modelscope_lease.py` | 同上（同一插入点，SNT-1 vs 接线 import） | 同上，双侧保留 |

**自动合并区（无冲突）的语义保留核查**（Kaggle 供给代码重叠风险专项）：

- main 侧 SNT-1 埋点全在位：kaggle `register_start/death/queued/running/active/alive/draining/successor`，
  modelscope `register_start/wake/death/active/alive/queued/draining/successor`；
- feat 侧哨兵接线全在位：`_sentinel_marker/_apply_sentinel/_settle_lost_sentinel/_sentinel_slot`、
  `kaggle_sentinel_mode`、`not rec.get("skip_drain")` 排空守卫、`_drain_exempt_ids` + MarkDraining 守卫；
- main 侧 Kaggle 供给改动未被覆盖：`DEFAULT_REGISTER_TIMEOUT_S/QUEUE_TIMEOUT_S/CLAIM_TTL_S = 7200`、
  后继补位 `any → all`（单槽退役后整账号仍可补位）—— 两者与接线文件面重叠但改动点不重叠，均实测在位。

**rebase 前后 SHA 映射**（`1e662f9..feat` → `main..rebase`）：

| 旧 | 新 | 提交 |
|----|----|------|
| `cbfe52d` | `202c6ea` | docs: add snt3 wiring lane checkpoint |
| `4906e8c` | `fc95194` | feat: wire sentinel policy into kaggle lease ticks |
| `9ea8e4a` | `ffa9c38` | feat: wire record mode into modelscope lease events |
| `73f01b5` | `91a5bfd` | checkpoint: report skeleton + push-chain proof |
| `e6dbb8d` | `a04798b` | feat: colab drain-exempt recognized by rotation plan |
| `231986b` | `3ec8298` | docs: finalize bilateral reconciliation report |
| — | `440f9c8` | **fix: V3 调和（去旁路文件，见 seg2）** |

**冲突解决后定向自证**（rebase 产物）：

```
env PYTHONPATH=harness python3 -m pytest -q --tb=short -p no:cacheprovider \
  tests/test_sentinel.py tests/test_kaggle_lease.py tests/test_modelscope_lease.py \
  tests/test_rotation.py tests/test_rotation_controller.py
315 passed in 24.26s
```

SNT3-MERGE-PARTIAL
