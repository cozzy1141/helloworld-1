# colab-lab CNB 镜像缺失根因：main push `ifModify` 漏掉纯报告/文档提交（2026-12-19）

## 0. 结论摘要

- **现象**：GHCR `stickland1101/colab-lab` 的 `latest` 与 `05b1aba` 同一 index digest
  `sha256:35e77c4f…`；main 后续的 `3330570`、`377ac30`、`68c2311` 均无 tag，匿名
  manifest 请求对后两者/三者返回 `404 MANIFEST_UNKNOWN`。
- **根因（仓内可复现、已证实）**：`.cnb.yml` 的 `main.push` 在 `a179371` 加入
  `ifModify`，只列了 6 个路径。`05b1aba..main` 的 3 个 main merge 共改 18 个文件，
  **全部位于 `reports/**`**，与 `ifModify` 匹配数为 **0/18**；CNB 对非新建分支 main push
  按路径过滤静默跳过流水线，所以不构建、不推 `<short-sha>`，也不更新 `latest`。
- **最小修复**：仅改 `.cnb.yml` 的 `main.push.ifModify`，补 `reports/**`、`docs/**`
  以及原列表遗漏的 Docker 构建输入 `.dockerignore`、`executor.yaml`、`scripts/**`。
- **验收**：先写失败验收脚本，修复前 `pytest` 1 failed / dry-run 3/3 main commits skipped；
  修复后 `pytest` 2 passed / dry-run `18/18` matched、`skipped_commits=0`。
- **边界/UNKNOWN**：本轮**未触发任何 CNB/控制面构建**；只把分支合入 `beta`，不直接改
  `main`。CNB 镜像的实际补建/后续触发结果、以及 CNB 仓库自身镜像头均为 **UNKNOWN**；
  不把本地 dry-run PASS 当作 CNB 构建/部署 PASS。

## 1. Gate0、隔离与远端

- 执行机主机名 `5fe1d45b3776`（非 `hcss-ecs-47d5`）；正验证 `/work/colab-lab` 存在且
  broker git 操作成功；`df -h /work /tmp` 可用约 `104G`（>=20G 阈值）。
- 隔离 clone：`/work/colab-mirror-lane-e567b11d`（唯一后缀），会话/证据目录：
  `/tmp/lane-colab-mirror-sync-rootcause-20261219/`；未改共享 `/work/colab-lab`。
- 现有 `insteadOf` 四条 GitHub/CNB rewrite 均已在，无需手工添加；clone/推送全程走 broker。
- 初始远端：`main=68c2311991d4a78b4e60a92421d28ec08063b21e`；
  `beta=b8663d35edf62de0f620ae125c7dfa14cfe002e5`。

证据（脱敏）：

```text
$ hostname && test -d /work/colab-lab && df -h /work /tmp
5fe1d45b3776
/work/colab-lab exists
overlay  108G  4.6G  104G   5% /
overlay  108G  4.6G  104G   5% /

$ git config --get-regexp 'url\..*\.insteadof'
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
```

## 2. 假设表

| # | 假设 | 判定 | 证据/排除理由 |
| --- | --- | --- | --- |
| H1 | CNB `main.push.ifModify` 路径过滤跳过 `05b1aba` 后的纯 `reports/**` main merges | **CONFIRMED（根因）** | `05b1aba..main` 18 个变更路径均在 `reports/**`，旧 `ifModify` 匹配 `0/18`；`3330570`/`377ac30`/`68c2311` 三个 merge 全部 0 命中 |
| H2 | main 历史缺少 `377ac30`/`68c2311` 或远端 SHA 不一致 | **RULED OUT** | broker `ls-remote` `origin/main=68c2311`，历史含 `3330570`、`377ac30`、`68c2311` |
| H3 | GHCR 已有 newer manifest，只是 API/认证查错 | **RULED OUT** | 匿名只读 token：`latest`/`05b1aba` 200 同 index digest；`3330570`/`377ac30`/`68c2311` 404；tag 列表 192 个不含三者 |
| H4 | GHA main push 的 paths 过滤跳过纯报告提交 | **RULED OUT** | `.github/workflows/docker.yml` 的 `on.push` 只有 `branches: [main]`/`tags: ["v*"]`，**无** `paths` 过滤；只有 `pull_request` 有 paths |
| H5 | 新 main commits 已触发 CNB 但 Docker build/push 失败 | **RULED OUT（触发阶段）** | 路径过滤在流水线触发前即 0 命中，无构建可失败；CNB 侧运行日志因无凭据不可读（H6） |
| H6 | GitHub→CNB `mirror-sync` 延迟/失败/未同步也是原因之一 | **UNKNOWN** | 仓内/executor 无 mirror-sync 脚本；broker CNB 路径 400、`cnb.cool` 直连 401，无法读取 CNB 镜像头/同步状态；不能证明也不能排除延迟，但不影响 H1 的仓内确定性缺陷 |
| H7 | `ifModify` 还漏了真实 Docker 构建输入（非本次缺镜像直接原因） | **CONFIRMED（潜伏缺口，一并修）** | `Dockerfile` COPY `executor.yaml`、`scripts/verify_go_toolchain.sh`，且 `.dockerignore` 影响构建上下文；旧列表未覆盖 |

## 3. Probe 证据（只读）

### 3.1 GHCR manifest/tag 探针（匿名只读 token，不打印 token）

```text
$ python3 ... # GET /v2/stickland1101/colab-lab/tags/list + HEAD manifests
tags_count=192
latest present
05b1aba present
3330570 absent
377ac30 absent
68c2311 absent
latest  http=200 digest=sha256:35e77c4f42845d3134d8f9340b90c44af1b2e9f740eac83ac915758ac8c37b01
05b1aba http=200 digest=sha256:35e77c4f42845d3134d8f9340b90c44af1b2e9f740eac83ac915758ac8c37b01
3330570 http=404 digest=<none>
377ac30 http=404 digest=<none>
68c2311 http=404 digest=<none>
```

`latest` 与 `05b1aba` 的 OCI index 内容一致，子 amd64 manifest digest 为
`sha256:e68f7d30fb3dc5c46df2ee494df31b30afac0ec61302e279554d72b3a73fe38b`。

### 3.2 仓内路径与 `ifModify` 模拟

```text
$ git diff --name-only 05b1aba..origin/main | sed 's#/.*#/#' | sort | uniq -c
     18 reports/

$ git log --oneline 05b1aba..origin/main -- Dockerfile requirements.txt pyproject.toml 'harness/**' 'docker/**' .cnb.yml
(空输出：0 个提交命中旧 ifModify)
```

逐 merge（first-parent diff）：

| main merge | 变更文件数 | 旧 `ifModify` 命中 | 新 `ifModify` 命中 |
| --- | ---: | ---: | ---: |
| `3330570` PR #10 | 5 | 0 | 5 |
| `377ac30` PR #11 | 12 | 0 | 12 |
| `68c2311` PR #12 | 1 | 0 | 1 |
| 合计 | 18 | **0** | **18** |

旧 `.cnb.yml` 相关注释也明确“CNB 只监听 CNB 自己的仓库；GitHub 侧代码需镜像到 CNB
（`git push --mirror`），镜像延迟最长约 1 小时”；`a179371` 引入的 `ifModify` 只有：
`Dockerfile`、`requirements.txt`、`pyproject.toml`、`harness/**`、`docker/**`、`.cnb.yml`。

### 3.3 CNB 远端/同步链探针（只读，结论 UNKNOWN）

```text
$ curl -sS -o /dev/null -w 'page_http=%{http_code}\n' https://cnb.cool/stickland.top/colab-lab
page_http=404
$ curl -sS -o /dev/null -w 'git_info_refs_http=%{http_code}\n' \
    'https://cnb.cool/stickland.top/colab-lab.git/info/refs?service=git-upload-pack'
git_info_refs_http=401
$ git ls-remote https://cnb.cool/stickland.top/colab-lab.git  # 被 gitconfig rewrite 到 broker
fatal: unable to access '<broker-url-redacted>': The requested URL returned error: 400
cnb_lsremote_rc=128
```

- broker 重写后的 CNB entry 无可用凭据/entry，无法读取 CNB 镜像仓 ref、构建日志或触发构建；
  CNB 页面 404、git info/refs 401。因此 **mirror-sync 当前镜像头、延迟、是否包含
  `377ac30`/`68c2311` 均为 UNKNOWN**。
- 仓内及 `/work` 可读范围未找到 `mirror-sync` 可执行/源码；bridge 文档
  `docs/cred-broker-cnb-20261216.md` 记明 `sync-interface` 源/二进制/audit.log 在控制面宿主、
  executor 不可达。本轮未读取任何 token/明文凭据。
- 因禁止控制面构建，本轮**没有**调用 CNB 或外部 `sync-interface`/mirror-sync 脚本；
  下面的 dry-run 是仓内验收脚本对 CNB 路径过滤语义的真实模拟，不冒充外部同步脚本冒烟。

## 4. 最小修复

仅改 `.cnb.yml` 一个配置模块（+ 验收测试 + 本报告）：

```diff
@@ main.push docker-build-push ifModify
       ifModify:
         - "Dockerfile"
+        - ".dockerignore"
         - "requirements.txt"
         - "pyproject.toml"
+        - "executor.yaml"
         - "harness/**"
         - "docker/**"
+        - "scripts/**"
+        - "docs/**"
+        - "reports/**"
         - ".cnb.yml"
```

新增 `tests/test_cnb_trigger_paths_20261219.py`：
- 解析 `.cnb.yml` 与 `Dockerfile` COPY 输入，要求每个镜像输入、`.cnb.yml`、
  `.dockerignore` 以及 `reports/**`/`docs/**` 代表路径都被 `ifModify` 覆盖；
- 同时钉住 GHA `on.push` 无 paths 过滤的边界；
- 支持 `--dry-run --range 05b1aba..origin/main`，按每个 main merge 的 first-parent diff
  逐提交模拟 CNB 路径过滤并返回非零失败码。

未修改 `.github/workflows/docker.yml`（GHA main push 本身无过滤，不是本次根因）。

## 5. 先失败验收 → 修复后验收

修复前（真实失败）：

```text
$ python3 -m pytest -q tests/test_cnb_trigger_paths_20261219.py
F.                                                                       [100%]
FAILED tests/test_cnb_trigger_paths_20261219.py::test_cnb_main_ifmodify_covers_image_inputs_and_report_commits
AssertionError: CNB main.push.ifModify misses image-input or report/doc paths:
['.dockerignore', 'reports/acceptance-probe-20261219.md', 'docs/acceptance-probe-20261219.md',
 'executor.yaml', 'scripts/verify_go_toolchain.sh']
1 failed, 1 passed in 0.21s

$ python3 tests/test_cnb_trigger_paths_20261219.py --dry-run --range 05b1aba..origin/main
CNB main.push.ifModify (6 patterns): ['Dockerfile', 'requirements.txt', 'pyproject.toml', 'harness/**', 'docker/**', '.cnb.yml']
FAIL: missing required path coverage: ['.dockerignore', 'reports/acceptance-probe-20261219.md',
 'docs/acceptance-probe-20261219.md', 'executor.yaml', 'scripts/verify_go_toolchain.sh']
3330570 ...: changed=5 matched=0
377ac30 ...: changed=12 matched=0
68c2311 ...: changed=1 matched=0
range=05b1aba..origin/main commits=3 paths=18 matched_paths=0 skipped_commits=3
FAIL: CNB main.push.ifModify would skip report/doc-only main commits
dry-run rc=1
```

修复后（真实通过）：

```text
$ python3 -m pytest -q tests/test_cnb_trigger_paths_20261219.py
..                                                                       [100%]
2 passed in 0.14s
pytest rc=0

$ python3 tests/test_cnb_trigger_paths_20261219.py --dry-run --range 05b1aba..origin/main
CNB main.push.ifModify (11 patterns): ['Dockerfile', '.dockerignore', 'requirements.txt',
 'pyproject.toml', 'executor.yaml', 'harness/**', 'docker/**', 'scripts/**', 'docs/**',
 'reports/**', '.cnb.yml']
3330570 Merge pull request #10 from stickland1101/fix/colab-promote-integrate-20261219: changed=5 matched=5
377ac30 Merge pull request #11 from stickland1101/beta: changed=12 matched=12
68c2311 Merge pull request #12 from stickland1101/beta: changed=1 matched=1
range=05b1aba..origin/main commits=3 paths=18 matched_paths=18 skipped_commits=0
PASS: every main commit in range matches CNB main.push.ifModify
dry-run rc=0

$ python3 -c 'import yaml; d=yaml.safe_load(open(".cnb.yml")); print(d["main"]["push"][0]["name"], len(d["main"]["push"][0]["ifModify"]))'
docker-build-push 11
```

## 6. 冒烟（改动模块真实关键路径，原文脱敏）

- 改动模块：`.cnb.yml`（CI 配置，无服务启动/API 路由）。按配置模块的“关键路径”真实调用：
  真实解析 `.cnb.yml` + 真实读取 `Dockerfile` + 真实执行 `git diff` 遍历
  `05b1aba..origin/main` 的 18 条路径并模拟 CNB `ifModify`，命令与输出见 §5。
- 单元/验收 pytest 单独**不**充当模块冒烟；上面的 `--dry-run --range` 是实际关键路径调用。
- `mirror-sync` / `sync-interface` 外部同步脚本 dry-run：**UNKNOWN / 未执行**。原因：executor
  无可执行文件、无 CNB 凭据，规则禁止控制面构建；不伪造 PASS。
- 真实 CNB 构建/推 GHCR：**UNKNOWN（未触发）**。本轮只推任务分支并合 `beta`，不改 `main`，
  不触发 main push 构建。

## 7. 新问题

- **CM-1（新发现，非阻断，本次未修）**：`.github/workflows/docker.yml` 的
  `pull_request.paths` 缺 `executor.yaml`、`scripts/verify_go_toolchain.sh`、`.dockerignore`。
  只影响 PR 构建校验覆盖，不影响 main push（main push 无 paths 过滤），不是本次缺镜像根因。
- **CM-2（既有未解，非本轮新引入）**：executor 无 CNB 凭据/lease 范围，broker CNB entry
  返回 400；`cnb.cool` 直接 401。无法读取 CNB 镜像头/构建日志或触发构建，故 mirror-sync
  状态与 CNB 后验保持 **UNKNOWN**（与此前 `cnb-build-colab-main-0731` 记录一致）。
- **CM-3（既有未解，未复核）**：`sync-interface/audit.log` 的明文 token 问题与外部
  sync-interface 源码均在控制面宿主，executor 不可达；本轮未读/未打印任何凭据，也未验证
  其是否已轮换。建议 owner 继续在控制面处置。

## 8. 结算

- 交付分支：`fix/colab-mirror-sync-rootcause-20261219`；仅推该分支，随后合入 `beta`（不直推/main）。
- 代码提交：`7082221`（`.cnb.yml` + 验收脚本）；本报告为紧随其后的文档提交。
- 预合并检查、合入后 beta 关键路径 smoke/判定与源分支删除尝试结果，均如实记录在
  `lane_notify` done 事件和最终结算中；CNB 实际镜像补建为 **UNKNOWN**（未触发/不可观测）。
- Marker：`COLAB-MIRROR-ROOTCAUSE-DONE`
