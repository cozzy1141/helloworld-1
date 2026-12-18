# OKX-WORKSPACE-PROVISION-20261219

分支：`fix/okx-workspace-provision-20261219`  
Merge target：`beta`（本 lane 只推分支，未合并、未部署、未删分支）  
标记：`OKX-WORKSPACE-PROVISION-DONE`

## 问题与根因

前序 lane 6336（blocked，零代码改动）已证明：`/work/.colab-lab/workspace-provision.json`
的 `provisioned=[bridge,colab-lab,newapi,one-agent]` 没有 okx；
`harness/workspace_provision.py` 的 `WORKSPACE_REPOS` 硬编码四仓并注明 okx 排除
（旧路径 `okx_hygiene.clone_lane()` → `/work/.okx-lanes/okx-<id>`）；
`docs/PROVISIONING-4REPO-20261217.md` 同样如此。但 dispatch folder 62 的
`workdir=/work/okx`，所以 okx lane 落到 `/work/okx` 时只有 `.pi/mcp.json`，
被 Gate0 阻断（2026-12-19 已见 5 条：complete32/34/35、integrate、validate-o、
validate-bplus）。bridge 侧没有 provisioning 实现；cred 目录映射包含 okx 是正常的。

## 修复

- `harness/workspace_provision.py`
  - `WORKSPACE_REPOS` 追加 `okx` = `https://github.com/stickland1101/okx.git`；
    四个既有仓的顺序与 URL 完全不变（okx 在最后）。
  - okx 走完全相同的 clone 流程：broker `insteadOf`（cred URL →
    `.../v1/git/git/github/`）+ `credential.helper=!cred-git-helper`，绝不匿名
    clone github；幂等/单仓降级/graft/state 证据逻辑不变。
  - `PROVISION_VERSION` bump 为 `provision-okx-workspace-20261219.1`，部署后
    存量 active 租约按既有版本机制补跑一次。
- 文档：`docs/PROVISIONING-4REPO-20261217.md` 更新 okx 说明与 E2E 仓列表；
  `docs/OKX-LANE-CHECKOUT.md` 注明 `/work/okx` 是常驻派发 checkout，
  OKX lane 隔离工作区仍必须走 `okx_hygiene.clone_lane()`。
- 测试：既有四仓/per-repo 测试显式传四仓列表，保持原作用域；新增
  `tests/test_workspace_provision_okx_20261219.py`。

## FAIL_TO_PASS（修前红 → 修后绿）

修前（当前 main 代码）：

```text
$ python3 -m pytest -q tests/test_workspace_provision_okx_20261219.py
FAILED ...::test_okx_is_appended_to_workspace_repos_without_reordering_four_repo_list
FAILED ...::test_default_provision_creates_work_okx_git_checkout
FAILED ...::test_okx_clone_env_keeps_broker_insteadof_and_cred_helper
3 failed in 0.71s
```

修后：

```text
$ python3 -m pytest -q tests/test_workspace_provision_okx_20261219.py
3 passed in 0.81s
```

覆盖：okx 在 `WORKSPACE_REPOS` 且四仓顺序不变；干净临时根默认 provisioning
真的生成 `<work-root>/okx/.git` 并写入 state；okx clone 子进程 env 含
`credential.helper=!cred-git-helper` 与
`url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadOf=https://github.com/`
（token 不打印）。

## PASS_TO_PASS

能力环境变量清空后（避免 lane 自身真实 `BRIDGE_CRED_TOKEN` 影响
`okx_hygiene.lane_instructions` 的 capability 文案）：

```text
$ env -u BRIDGE_CRED_* python3 -m pytest -q \
  tests/test_workspace_provision_okx_20261219.py \
  tests/test_workspace_provision_4repo_20261217.py \
  tests/test_workspace_provision_per_repo_env_20261218.py \
  tests/test_workspace_provision_stage_repo_env_20261218.py \
  tests/test_gitcred_renew_socket_provision_20261218.py \
  tests/test_gitcred_capability.py tests/test_executor_lease.py \
  tests/test_okx_disk_hygiene.py tests/test_okx_disk_gate_layer_20261211.py \
  tests/test_okx_sweep_lifecycle_20261211.py tests/test_lease_staging_bundle_20261215.py
284 passed, 23 subtests passed in 26.04s
```

首轮未清空能力 env 时有 2 条环境敏感失败：`test_ttl_monitor_stops_expired_lease`
（单独重跑通过）与 `test_lane_instructions_and_docs_force_clone_lane`
（带真实 `BRIDGE_CRED_TOKEN` 时文案变为 `!cred-git-helper`，清空后通过）。
均非本改动引入。

## Smoke（真跑入口，非仅 pytest）

模块：`harness/workspace_provision.py` CLI（bootstrap 内嵌的同一份源码）。
环境：临时根 `/tmp/lane-okx-workspace-provision-20261219/smoke.ozY0CH`，五个本地
bare repo，`GIT_CONFIG_GLOBAL` 用 `insteadOf` 把真实
`https://github.com/stickland1101/<repo>.git` 映射到本地；磁盘预检
`overlay 105G available`（>20 GiB）。

精确命令：

```bash
env HOME=$BASE/home GIT_CONFIG_GLOBAL=$BASE/gitconfig GIT_CONFIG_NOSYSTEM=1 \
  GIT_TERMINAL_PROMPT=0 python3 harness/workspace_provision.py \
  --work-root $BASE/work \
  --state-path $BASE/work/.colab-lab/workspace-provision.json
```

结果原文（无凭据输出）：

```text
rc=0
version= provision-okx-workspace-20261219.1
complete= True degraded= False
provisioned= ['bridge', 'colab-lab', 'newapi', 'one-agent', 'okx']
failed= []
okx_git= True okx_origin= https://github.com/stickland1101/okx.git
okx_head_len= 40
```

即真实入口跑完后 okx 在 `provisioned` 列表，`/work/okx/.git` 存在，origin 是可被
broker `insteadOf` 改写的 github URL；stderr 为空。

## 合并前自检

- 代码分支头：`ebab22814fb0102500735bcd757b330449eaad2b`
  （本报告提交在其后，最终头以 `git ls-remote` 为准）。
- `git ls-remote --heads origin fix/okx-workspace-provision-20261219`：
  `ebab22814fb0102500735bcd757b330449eaad2b refs/heads/fix/okx-workspace-provision-20261219`。
- Merge-before：`git merge-base --is-ancestor origin/main HEAD` → `rc=0`；
  `git log --oneline origin/main..HEAD` 仅本分支提交。目标 `beta` 当前
  `0ec54707c2a61bc1326a97dac6c3799619b2234d`；未执行合并。
- 非 merge lane：无 post-merge smoke、无 source-branch 删除动作。

## New Problems

None。未新增阻塞；既有环境敏感测试现象已在上文记录。
