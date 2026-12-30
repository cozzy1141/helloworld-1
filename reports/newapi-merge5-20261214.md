# newapi merge5 · 20261214（目标 beta，不合 main）

Lane: `/work/newapi-merge5-1797194436-19502`（clone 用 staged 凭据 + `--filter=tree:0 --single-branch --branch beta`，
其余候选支按显式 refspec `+refs/heads/<b>:refs/remotes/origin/<b>` 单独抓取）

## Gate0

- 宿主：executor 租约宿主（`/work/.executor/state.json`、`/work/bridge-cred-stage2-merge-068670cc` 在租约宿主上；
  主机名 12 位 hex 仅作辅证，不单独定沙箱）；控制面 `hcss-ecs-47d5` 不参与。
- `/work` 存在；staged 凭据 `/work/gitcred-stage/.git-credentials`（root 0600）用于 clone/ls-remote/push。
- 磁盘：overlay `/work` 可用 106G ≥ 20G。
- 结论：**PASS**（无 BLOCKED）。

## 候选支核对（合入前 ls-remote 实测）

| 分支 | 实测 SHA | 是否 beta 祖先 | 处理 |
|---|---|---|---|
| fix/newapi-fe-admin-settings-20261214 | 5a06b2a51ffec7ef547bf42ecbc4f301d2502a62 | YES（并入 8d45e77，二父即 5a06b2a） | 跳过 |
| fix/newapi-task-plugins-20261214 | 4622de6d4000e684c7237f05426aeef5f8045f68 | YES（并入 2047934，二父即 4622de6） | 跳过 |
| investigate/newapi-gap-fe-be-20261214 | dff89ee3e78c12f0420302984d432258e06623b2 | YES（并入 09d545c，二父即 dff89ee） | 跳过 |

补充自证（防 `-s ours` 类假并）：`git diff --diff-filter=D <branch> <merge>` 三对均为 0，
即三支 tip 的文件在对应 merge 树中无删除式丢失。

## 合入结果

- beta 起点：`6f80f067b63f115f77a9979f1371e7a5c7d55e7e`（与任务给定一致）。
- 未合入者：0 → **本轮无代码合入、无 merge commit、无 force push**。
- 未触碰：`fix/newapi-cnb-deploy-trigger-20261213`、`investigate/newapi-key-simtest-20261211`、
  `fix/newapi-plugin-market-write-20261214`（均未 fetch 到本地 ref 之外做任何写操作）。
- 不删分支、不合 main、不部署生产。

## 回测

`npm run test:unit`（node v22.23.5）在 beta `6f80f06` 全链：**EXIT=0**，无 `not ok`；
含 channel-types / channel-type-frontend-lock / request-plugins / tasks-vendor-plugins 等锁测试。
