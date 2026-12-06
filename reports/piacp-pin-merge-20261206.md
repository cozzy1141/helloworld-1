# bridge pi-acp pin 对齐合入报告（20261206，串行 main 写者，只合入不部署）

- 显式远端（唯一认，未从租约文件推断）：`https://github.com/stickland1101/bridge.git`
- 候选：`fix/piacp-pin-align-20261206` @ `7efc1846c517b93468c9c67ffbb4529cc9293ffc`（3696 DONE）
- 第6步复验：`verify/piacp-pin-align-step6-20261206` @ `124e3c73ad98a9f6bc5457ffcbe4f48c5dd792c3`
  （3731 `PIACP-PIN-ALIGN-STEP6-PASS`；三处 `a5d02238` 对齐、47 包 1824 pass/0 fail
  对称差 0、对旧 main merge-tree 0 冲突）
- 前提 main：`287abdf3a43b0182abc88051c1b50ae6a19d3cbc`（3812 runtime 合入已落地，本刀串行承接；
  序 runtime→pin→ui→flake）
- 检查点/骨架分支：`merge/piacp-pin-align-20261206`（ls-remote 回读时尚不存在，本提交先建先推防双写）
- 本刀纪律：本仓（bridge）串行 main 唯一写者；只合入不部署；未部署、未重启容器、未本地打包 Docker；
  禁 force-push；禁 `blob:none`、禁全量 clone（取仓见 Gate0）；此前复验法（3731 PASS）与
  gated 等待法（3812 在飞时改排其后）之后，本刀改合入法。

## Gate0（PASS，骨架时点）

- `mkdir -p ~/.config/git` rc=0；从 `/work/credstage/.git-credentials` 复制凭据文件到
  `~/.config/git/credentials` 并 `chmod 600`（凭据值永不回显、未落盘入报告）；
  `git config --global credential.helper store` rc=0。
- `timeout 60 git ls-remote https://github.com/stickland1101/bridge.git HEAD` rc=0，
  回读 `HEAD` = `287abdf3a43b0182abc88051c1b50ae6a19d3cbc`，自证通过后才开工。
- 四头回读（同式 ls-remote rc=0）：main=`287abdf3a43b0182abc88051c1b50ae6a19d3cbc`、
  candidate=`7efc1846c517b93468c9c67ffbb4529cc9293ffc`、
  verify=`124e3c73ad98a9f6bc5457ffcbe4f48c5dd792c3`、
  `merge/piacp-pin-align-20261206` 不存在 —— 与任务书前提逐字一致，无漂移。

## 计划（合入法）

1. 独占克隆：路径含本任务名 `/work/bridge-piacp-pin-merge-20261206`（开工前不存在、未复用他人目录），
   `git clone --filter=tree:0 --no-checkout --sparse <显式 URL>`（禁 blob:none、禁全量 clone）。
2. 候选 rebase 现 main `287abdf`（漂移则停手重对账，不预设）→ merge-tree 复核。
3. 双侧全量对账：合并后头 vs `287abdf` 基线，同命令 `go test -count=1 ./...`，
   失败集对称差 0；flake 隔离复跑只登记、不改测试。
4. 三处 pin 断言（sidecar、agents.json、实际 bundle 文件均为 `a5d02238…`，逐处 grep 回读）；
   colab-lab 侧 pin 同步面只核对登记（其 main 写者 3829 在飞，本刀不写 colab-lab main）；
   3822 新 bundle（`b42489eb…`）repin 面与本刀旧 bundle 对齐面分栏，不混同、不提前改 pin 到新 bundle。
5. 一次 FF 推 main（禁 force-push）→ ls-remote 回读 → 本报告终稿 docs 提交入 main。
   分段 push 回读，检查点先推（即本骨架）。

## 状态

- 骨架检查点（IN PROGRESS）：Gate0 PASS、三头一致、骨架分支先建先推，合入/双侧对账/pin 断言待执行后回填本报告。

PIACP-PIN-MERGE-IN-PROGRESS
