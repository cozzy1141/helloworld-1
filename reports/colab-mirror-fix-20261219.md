# colab-lab CNB 镜像缺失修复（2026-12-19）

**Marker:** `COLAB-MIRROR-FIX-DONE`

## 0. 结论摘要

- **任务基线**：`main=68c2311991d4a78b4e60a92421d28ec08063b21e`；GitHub→CNB 镜像连两次未产出
  `68c2311` 镜像（GHCR `MANIFEST_UNKNOWN`），线上仍是 `05b1aba`。
- **根因核对**：读取已结算根因调查 `fix/colab-mirror-sync-rootcause-20261219`
  （已合入 `beta` `5c4464f`；远端源分支已不存在，`ls-remote` 0 行）：`.cnb.yml`
  `main.push.ifModify` 仅 6 条，漏掉 `reports/**`、`docs/**` 及部分 Docker 输入；
  `05b1aba..main` 三个 main merge 共 18 条变更路径全在 `reports/**`，旧过滤命中 0/18，
  导致 CNB 静默跳过构建，不推 `<short-sha>`、不更新 `latest`。
- **本轮仓内修复**：
  1. `.cnb.yml` `main.push.ifModify` 6→11 条，补 `reports/**`、`docs/**`、
     `.dockerignore`、`executor.yaml`、`scripts/**`（修复主根因；main 基线尚无此前 beta 修复）。
  2. `.github/workflows/docker.yml` `pull_request.paths` 补 `.dockerignore`、
     `executor.yaml`、`scripts/**`（同步修掉根因报告中的 CM-1 潜在漏检）。
  3. 新增/落地验收脚本 `tests/test_cnb_trigger_paths_20261219.py`（含真实 git diff dry-run）
     与 `tests/test_cnb_mirror_fix_20261219.py`。
- **边界**：本轮未触发 CNB 构建、未操作仓外 mirror-sync、未推送 main/beta；仓外 CNB 步骤见 §7，
  实际镜像补建/同步状态为 **UNKNOWN**（待主会话执行）。

## 1. Gate0、隔离与远端

- 执行机主机名 `9723be772861`（12 位 hex 仅记录，不单独当作沙箱证明）；`/work/colab-lab`
  存在且为 git 仓；`remote.origin.url` 经 broker rewrite 指向
  `code.stickland.top/v1/cred/v1/git/git/github/...`；`insteadOf` 四条 GitHub/CNB rewrite
  均已在；`df -h /work /tmp` 可用约 `105G`（>=20G）。
- 隔离 clone：`/work/colab-mirror-fix1858`（从 broker 地址全新 clone，非共享 checkout）；
  会话临时目录：`/tmp/lane-colab-mirror-fix-20261219`；全程未改共享 `/work/colab-lab`。
- 远端核对：`main=68c2311991d4a78b4e60a92421d28ec08063b21e`，
  `beta=5c4464f44e2d14bf13ef4c302a554931cada38f4`；
  `fix/colab-mirror-sync-rootcause-20261219` 在 origin 无 ref（已合 beta）。

## 2. 修复前失败验收（命令原文）

镜像缺失探针（GHCR 匿名只读 token，不打印 token）：

```text
latest http=200 digest=sha256:35e77c4f42845d3134d8f9340b90c44af1b2e9f740eac83ac915758ac8c37b01
05b1aba http=200 digest=sha256:35e77c4f42845d3134d8f9340b90c44af1b2e9f740eac83ac915758ac8c37b01
68c2311 http=404 digest=<none>
```

路径过滤验收修复前（真实失败）：

```text
$ python3 -m pytest -q tests/test_cnb_trigger_paths_20261219.py
F.                                                                       [100%]
FAILED tests/test_cnb_trigger_paths_20261219.py::test_cnb_main_ifmodify_covers_image_inputs_and_report_commits
AssertionError: CNB main.push.ifModify misses image-input or report/doc paths:
['.dockerignore', 'reports/acceptance-probe-20261219.md', 'docs/acceptance-probe-20261219.md',
 'executor.yaml', 'scripts/verify_go_toolchain.sh'];
patterns=['Dockerfile', 'requirements.txt', 'pyproject.toml', 'harness/**', 'docker/**', '.cnb.yml']
1 failed, 1 passed in 0.12s
pytest_rc=1

$ python3 tests/test_cnb_trigger_paths_20261219.py --dry-run --range 05b1aba..origin/main
CNB main.push.ifModify (6 patterns): ['Dockerfile', 'requirements.txt', 'pyproject.toml', 'harness/**', 'docker/**', '.cnb.yml']
FAIL: missing required path coverage: ['.dockerignore', 'reports/acceptance-probe-20261219.md',
 'docs/acceptance-probe-20261219.md', 'executor.yaml', 'scripts/verify_go_toolchain.sh']
3330570 Merge pull request #10 from stickland1101/fix/colab-promote-integrate-20261219: changed=5 matched=0
377ac30 Merge pull request #11 from stickland1101/beta: changed=12 matched=0
68c2311 Merge pull request #12 from stickland1101/beta: changed=1 matched=0
range=05b1aba..origin/main commits=3 paths=18 matched_paths=0 skipped_commits=3
FAIL: CNB main.push.ifModify would skip report/doc-only main commits
dry_run_rc=1
```

## 3. 修复后验收（同命令转绿）

```text
$ python3 -m pytest -q tests/test_cnb_trigger_paths_20261219.py tests/test_cnb_mirror_fix_20261219.py
...                                                                      [100%]
3 passed in 0.15s
pytest_rc=0

$ python3 tests/test_cnb_trigger_paths_20261219.py --dry-run --range 05b1aba..origin/main
CNB main.push.ifModify (11 patterns): ['Dockerfile', '.dockerignore', 'requirements.txt',
 'pyproject.toml', 'executor.yaml', 'harness/**', 'docker/**', 'scripts/**', 'docs/**',
 'reports/**', '.cnb.yml']
3330570 Merge pull request #10 from stickland1101/fix/colab-promote-integrate-20261219: changed=5 matched=5
377ac30 Merge pull request #11 from stickland1101/beta: changed=12 matched=12
68c2311 Merge pull request #12 from stickland1101/beta: changed=1 matched=1
range=05b1aba..origin/main commits=3 paths=18 matched_paths=18 skipped_commits=0
PASS: every main commit in range matches CNB main.push.ifModify
dry_run_rc=0

$ git diff --check
diff_check_rc=0
```

GHCR 镜像补建在仓外，修复后**未变化仍为 404/UNKNOWN**，不以本地 dry-run PASS 冒充镜像已产出。

## 4. 冒烟（改动模块真实关键路径，原文脱敏）

- 改动模块：`.cnb.yml`（CNB 配置）与 `.github/workflows/docker.yml`（GHA 配置）；无服务启动入口。
  真实关键路径：解析两份 YAML + 扫描 `Dockerfile` COPY 输入 + 读取真实 git first-parent
  diff `05b1aba..origin/main` 逐提交模拟 CNB `ifModify`。

```text
$ python3 - <<'PY'  # 真实解析 .cnb.yml / .github/workflows/docker.yml
...
PY
.cnb.yml yaml_ok keys= ['main', 'v*']
.github/workflows/docker.yml yaml_ok keys= ['name', True, 'permissions', 'concurrency', 'jobs']
cnb_ifmodify_count= 11
cnb_ifmodify= ['Dockerfile', '.dockerignore', 'requirements.txt', 'pyproject.toml',
 'executor.yaml', 'harness/**', 'docker/**', 'scripts/**', 'docs/**', 'reports/**', '.cnb.yml']
gha_pr_paths= ['Dockerfile', '.dockerignore', 'executor.yaml', 'docker/**', 'harness/**',
 'scripts/**', 'requirements.txt', 'pyproject.toml', '.github/workflows/docker.yml']
gha_push_has_paths= False
yaml_rc=0
```

- 上述 `--dry-run --range 05b1aba..origin/main` 为第二轮真实关键路径冒烟，结果
  `matched_paths=18 skipped_commits=0`、`dry_run_rc=0`。
- **UNKNOWN（未执行）**：真实 CNB 构建/推 GHCR、mirror-sync 同步执行。原因：本 executor 无 CNB
  凭据；只读探针 `cnb_page_http=404`、`cnb_git_info_http=401`，经 broker 的
  `git ls-remote https://cnb.cool/stickland.top/colab-lab.git` 失败
  `error: 400`、`cnb_lsremote_rc=128`。不能从本机触发或读取 CNB 日志/镜像头。

## 5. 改动清单

- `.cnb.yml`：`main.push.ifModify` 补 5 条并加注释说明纯文档提交也必须触发，避免历史复现。
- `.github/workflows/docker.yml`：PR `paths` 补全 Docker 构建输入（主 push 仍无 paths 过滤）。
- `tests/test_cnb_trigger_paths_20261219.py`：CNB 路径覆盖断言 + 逐提交 dry-run CLI。
- `tests/test_cnb_mirror_fix_20261219.py`：GHA PR 路径覆盖断言。
- 实现提交：`e810cdf` `fix(ci): trigger CNB image builds for all main changes; cover PR inputs`。
- 本报告为后续文档提交；分支：`fix/colab-mirror-fix-20261219`。

## 6. 新问题

- **CM-1（既有，本次已修）**：GHA `pull_request.paths` 漏 `.dockerignore`、`executor.yaml`、
  `scripts/**`；已在本次补齐并加测试，不影响 main push。
- **CM-2（既有未解，非新引入）**：executor 无 CNB 凭据/lease 范围，broker CNB 路径 400、
  `cnb.cool` 401，无法读取或触发 CNB；本轮无新增仓外问题。
- **源分支已删**：`fix/colab-mirror-sync-rootcause-20261219` 已不在 origin（内容已在 beta），
  本分支从 main 重新落地配置与测试，非新故障。

## 7. 仓外 CNB 操作（供主会话执行；确切步骤与证据）

以下步骤本 executor 均无法执行，状态 **UNKNOWN**，不猜测 CNB 内部结果：

1. **把修复送到 main**：按既有合并流程将 `fix/colab-mirror-fix-20261219`（或等价补丁）纳入
   beta/main 晋升；确认 main 新树含 `.cnb.yml` 11 条 `ifModify` 与两份测试。验证命令：
   `python3 tests/test_cnb_trigger_paths_20261219.py --dry-run --range 05b1aba..origin/main`
   应 `skipped_commits=0`。本 lane 只推本分支，不碰 main/beta。
2. **GitHub→CNB 镜像同步**：在控制面宿主使用现有 CNB mirror-sync/mirror remote（`git push --mirror`
   流程；凭据只在控制面，勿写入日志）。目标 CNB 仓库按既有探针地址为
   `https://cnb.cool/stickland.top/colab-lab.git`，但本机直连 401/broker 400，**仓外同步未执行**。
   同步后用有权限的 `git ls-remote` 核对 CNB 仓库 main 头 == GitHub main 新头（不是 `68c2311`
   旧头）；若未同步，CNB 不会看到修复。
3. **触发/回补镜像构建**：修复后新的 main 提交修改 `.cnb.yml`，按配置会命中 `ifModify` 触发
   `docker-build-push`；历史 `68c2311` 已错过 push 事件，不会自动回补。若需回补，主会话在 CNB
   网页端对该仓库 `68c2311` 手动触发 `main.push/docker-build-push`（入口本轮无法登录 CNB 核实，
   标记 UNKNOWN）；否则至少验证新 main 头产生 `<short-sha>` 镜像。
4. **结果验证（只读、匿名 GHCR）**：对 GHCR `stickland1101/colab-lab` 取匿名 pull token，HEAD
   `/v2/stickland1101/colab-lab/manifests/<新main短SHA>` 应为 200 且 digest 存在，`latest` digest
   应更新离开旧值 `sha256:35e77c4f42845d3134d8f9340b90c44af1b2e9f740eac83ac915758ac8c37b01`；
   如回补 `68c2311`，该 tag 应从 404 变为 200。当前本地复核仍为 `68c2311 http=404`。
5. **CNB 后验限制**：本轮只读证据 `cnb_page_http=404`、`cnb_git_info_http=401`、broker CNB
   `error: 400`；因此 CNB 是否已同步修复头、构建日志与最终推镜像状态均为 **UNKNOWN**。

## 8. 结算

- 分支：`fix/colab-mirror-fix-20261219`（基于 `main=68c2311`），仅推送本分支，未合 main/beta。
- Marker：`COLAB-MIRROR-FIX-DONE`；推送后以 `git ls-remote` 自核分支头并写 `lane_notify done`。
- 待主会话执行 §7 的合并/CNB 同步/触发后，镜像才算真正补齐；本结算为已修复待合、仓外 UNKNOWN。
