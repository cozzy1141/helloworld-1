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

SNT3-MERGE-PARTIAL
