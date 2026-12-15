# Kaggle 租约 git credential staging 补齐（2026-12-15）

- 分支：`fix/kaggle-cred-staging-20261215`
- 基线：`beta = 7837290f980095141fd59f12d5363f91471fe8ab`
- 隔离目录：`/work/colab-kaggle-cred-1026`
- 临时目录：`/tmp/lane-kaggle-cred-1026/`
- 范围：branch-only；未合并 beta/main，未部署，未重启控制器，未触碰真实凭据值。

## Gate0（开工前置）

全部满足后才在隔离目录建分支并写入：

- `hostname=55a79afdfda1`（不是控制面 `hcss-ecs-47d5`）。
- `/work` 存在可写；隔离目录 `/work/colab-kaggle-cred-1026` 可创建。
- `HOME=/tmp GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/beta`
  → `7837290f980095141fd59f12d5363f91471fe8ab	refs/heads/beta`（rc=0，现场复核）。
- `/work/gitcred-stage/.git-credentials` 存在且 mode=`600`（只 stat，不读取内容）。
- `df -h /work` → `overlay 108G 5.0G 103G 5%`，可用 >= 20G。
- 临时文件仅写 `/tmp/lane-kaggle-cred-1026/`。

## 差异比较与最小实现

Colab 侧（`harness/colab_templates.py::_GIT_CRED_STAGE_TEMPLATE`）已有完整 staging：
`ensure_git_credentials()` 从 `/work/credstage`、`/work/gitcred-stage` 的标准文件复制到
`~/.config/git/credentials`、chmod `0600`、写 `credential.helper=store`、以显式远端做
`git ls-remote` 只记录 rc；`ensure_git_default_credential()` 在 staged 原文件存在时把
`/root`、`/tmp` 的全局 helper 指向 `store --file=/work/gitcred-stage/.git-credentials`；
返回/日志只含路径、mode、bytes、rc，不含凭据值。

Kaggle 侧 `kaggle/bootstrap.py` 是单文件 script kernel（`script.py` 逐字节拷贝，
不能 import harness），原来完全没有 git credential staging。最小改动：

1. 在 `kaggle/bootstrap.py` 逐字镜像同一组常量与两个 helper
   （`GIT_CRED_REMOTE`、`GIT_CRED_STAGE_ROOTS`、`GIT_CRED_STAGE_FILES`、
   `GIT_CRED_DEFAULT_STAGE_FILE`、`GIT_CRED_DEFAULT_HELPER`、
   `GIT_CRED_SESSION_HOMES`、`ensure_git_credentials`、`ensure_git_default_credential`），
   路径/0600/不回显/显式远端语义与 Colab 完全一致。
2. 新增 `stage_git_credentials()`：复用上述 helper；成功返回
   `state=staged, degraded=false` 与路径/mode/bytes/ls-remote rc；staging 缺失或自证
   失败不静默、不中止 bootstrap，而是返回 `state=degraded, degraded=true` 与
   `reason=staging_missing|staging_error|ls_remote_failed`，保留只读/无凭据 lane 可启动。
3. 新增 `emit_git_cred_evidence()`：输出机器可解析的 `__KAGGLE_GITCRED__` /
   `__BRIDGE_GITCRED__` JSON（只元数据），降级时额外输出
   `__KAGGLE_GITCRED_DEGRADED__ reason=... state=degraded` 与一行降级日志。
4. `main()` 在 `ensure_roots()` 之后、安装 node/工件之前执行 staging 并 emit；
   不再把“没有 git 凭据”静默当作正常状态。

## 改动文件

- `kaggle/bootstrap.py`：嵌入 Colab 同源 staging helper，接入 `main()` 与显式降级证据行。
- `tests/test_kaggle_gitcred_staging.py`：新增 6 项离线确定性测试（占位哨兵，不触网、
  不读写真实凭据）。
- `reports/kaggle-cred-staging-20261215.md`：本报告。

## 测试结果

新增测试（占位哨兵 + 假 subprocess + 临时 staging）：

- staging 成功：落位 `~/.config/git/credentials` 权限 0600、显式远端
  `https://github.com/stickland1101/colab-lab.git` 的 `ls-remote` rc 记录、返回值与
  stdout/stderr 均不含哨兵凭据值；
- staging 缺失：`stage_git_credentials` 不抛错退出，返回 `degraded=true,
  reason=staging_missing`，不落凭据文件、不跑 `ls-remote`，emit
  `__KAGGLE_GITCRED_DEGRADED__` 明确降级标记；
- `ls-remote` 自证失败（rc=128）：记录 rc 并显式 `degraded=true,
  reason=ls_remote_failed`；
- 与 Colab `_GIT_CRED_STAGE_TEMPLATE` 常量、调用序列和返回结构逐项一致；
- 直接 helper 在 staging 缺失时与 Colab 一样抛 `RuntimeError("gitcred staging
  missing...")`，由 Kaggle 包装层显式降级；
- 源码安全检查：脚本只含显式远端/路径常量，不含测试哨兵。

执行结果（均 `TMPDIR=/tmp/lane-kaggle-cred-1026`）：

| 套件 | 结果 |
|---|---|
| 分支新增 `tests/test_kaggle_gitcred_staging.py` | **6 passed in 0.33s** |
| 分支相关套件（bootstrap_credstage / kaggle_bootstrap_register_wiring / kaggle_bootstrap_pi_acp_mjs / kaggle_lease / kaggle_f4_input_listing / claim / executor_lease / gitcred_capability） | **408 passed, 23 subtests passed in 61.11s** |
| 基线 beta 同清单首跑 | 407 passed, 1 failed：`test_executor_lease.py::LeaseManagerTest::test_maybe_rotate_switches_before_expiry` 在 tearDown 报既有 `OSError: [Errno 39] Directory not empty` 临时目录清理竞争 |
| 基线同测隔离复跑 / 整清单复跑 | 隔离 **1 passed**；整清单 **408 passed, 23 subtests passed in 55.26s** |

基线失败为既有临时目录清理 flake，同测试隔离与整清单复跑均绿；候选分支同清单全绿，
无新增失败，且新增 6 项全绿。

## Kaggle lane 如何验证 staging

1. 看 kernel 日志中的 bootstrap 证据行：
   - 成功：`__KAGGLE_GITCRED__` / `__BRIDGE_GITCRED__` JSON 含
     `"state": "staged"`、`"degraded": false`、`"dst"`、`"mode": "0o600"`、
     `"bytes"`、`"ls_remote_rc": 0`、`"default_helper"`；
   - 缺失/失败：同一 JSON 含 `"degraded": true` 与 `"reason"`
     （`staging_missing` / `staging_error` / `ls_remote_failed`），并额外出现
     `__KAGGLE_GITCRED_DEGRADED__ reason=... state=degraded`；bootstrap 继续运行，
     仅应按只读/无凭据 lane 使用。
2. lane Gate0 侧复核：
   - `stat -c '%a' "$HOME/.config/git/credentials"` → `600`；
   - `HOME=/tmp GIT_TERMINAL_PROMPT=0 git ls-remote
     https://github.com/stickland1101/colab-lab.git refs/heads/beta` → rc=0 且返回
     beta 头（不打印凭据文件内容）。

## 安全边界与残余风险

- 全程未读取/打印/提交真实凭据值；测试只用合成哨兵；日志/返回值只含路径、mode、
  字节数、ls-remote rc 与错误类型。
- staging 缺失时不创建凭据文件、不跑 ls-remote；降级显式留证而非静默。
- 已推送的旧 Kaggle kernel 仍烘焙旧 `script.py`，本分支不部署、不回填；需后续重建/
  重推 kernel 才生效。
- 本次仅补 staged PAT 路径，未引入 capability-only 分支；后续如需和 Colab capability
  路径对齐可另开 lane。

完成标记：`KAGGLE-CRED-STAGING-DONE`
