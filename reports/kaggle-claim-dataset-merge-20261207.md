# Kaggle claim dataset 挂载竞态修复 — 合入报告（merge 车）

- 分支：`merge/kaggle-claim-dataset-mount-20261207`
- 远端（显式）：https://github.com/stickland1101/colab-lab.git
- 候选：`fix/kaggle-claim-dataset-mount-20261207` @ `62bb37d414f4504cfdba1435dad4c50477a3cda9`
  （代码 checkpoint `d57d42b`；62bb37d 相对 d57d42b 仅报告文件差异）
- 前提 main：`b5d9650ef0dadbecfce41d1f1d5d68e0fb03a011`
- 独立复验：`verify/kaggle-claim-dataset-mount-20261207` @ `4c7ce6a`，总判定 **PASS**（V1–V5 全 PASS，
  报告 `reports/kaggle-claim-dataset-step6-20261207.md`）
- 时间：2026-12-07（本机 UTC）
- 角色：本仓唯一 main 写者；只合入不部署（部署由监督判定）。

> 硬约束遵守声明：未本地打包 Docker、未在控制面构建、未部署、未重启控制器、
> 未启动任何 Kaggle kernel、未改候选代码语义（本刀合入无冲突，无取舍）。

## 修复语义（合入后应生效的三项）

1. nonce dataset 首次 RUNNING **不删**：claim 消费后删；未消费则 `nonce_dataset_delete_grace_s=2700` 宽限到期删。
2. dataset ready 判定须 `datasets files` 清单含 `bridge-claim.json`（状态 ready 不等于已挂载）。
3. bootstrap claim dataset 等待上限 1800s、poll 15s（原 600s 不足以覆盖挂载滞后）。

## Gate0：凭据自证 + 远端头一致

```
$ mkdir -p ~/.config/git
$ install -m 600 /work/credstage/.git-credentials ~/.config/git/credentials
$ install -m 600 /work/credstage/.git-credentials ~/.git-credentials
$ git config --global credential.helper store
$ GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git \
    refs/heads/main refs/heads/fix/kaggle-claim-dataset-mount-20261207
62bb37d414f4504cfdba1435dad4c50477a3cda9	refs/heads/fix/kaggle-claim-dataset-mount-20261207
b5d9650ef0dadbecfce41d1f1d5d68e0fb03a011	refs/heads/main
rc=0
```

- rc=0；main 头 `b5d9650…` 与前提一致（**无漂移，无需 rebase**）；候选头 `62bb37d…` 与任务一致。
- 凭据只落盘 0600 于 `~/.config/git/credentials`、`~/.git-credentials`，未打印内容、未进任何日志。
- 判定：**PASS**

## S0：骨架

- 进行中。

## M1：合入

- 待执行。

## M2：双侧对账

- 待执行。

## M3：语义抽查 + 密钥扫描

- 待执行。

## M4：推 main + 部署交接

- 待执行。

## 总判定

- 进行中（骨架）。