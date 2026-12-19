# COLAB-PROMOTE-DEPLOY-MANIFEST-20261219：beta→main 整提部署 manifest / 回滚 / canary 核验

- Lane：`fix/colab-promote-deploy-manifest-20261219`
- Marker：`COLAB-PROMOTE-DEPLOY-MANIFEST-DONE`
- 仓库：`stickland1101/colab-lab`
- 性质：**纯报告**。本 lane 未合并 main、未部署/重启服务、未推送 main/beta、未删除任何分支；只推本报告分支。
- 基点：`origin/fix/colab-beta-promote-integrate-20261219`（`fb05771`）；该提交已在本 lane 期间被 PR #9 合入 main `05b1aba`。本报告分支保留原基点并追加提交：broker 对非快进推送返回 `403`，本 lane 未改写远端历史。
- 并发说明：本 lane 运行期间，另一 merge lane 已把 PR #9 合入 main（`05b1aba`），并在远端不再广告集成支；**均非本 lane 所为**。本 lane 仍只推自己的报告分支。
- 隔离 clone：`/work/colab-manifest-0918`（唯一后缀 `0918`；未修改共享 `/work/colab-lab` checkout，其头仍为 `d61da98` 且工作树干净）。
- 会话临时目录：`/tmp/colab-manifest-0918/`（smoke、manifest、导出树、kaggle 状态均在此）。

## Gate0（继续前正向条件）

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `618299bb79fc` | 12 位 hex **未单独据此判沙箱**；仅作记录 |
| 沙箱/隔离正向证据 | 隔离目录 `/work/colab-manifest-0918`（唯一后缀）+ 会话 `/tmp/colab-manifest-0918`；未用共享 checkout | PASS |
| `/work/colab-lab` | `git rev-parse --is-inside-work-tree` → `true`；`.git` 存在；`HEAD=d61da98`，`status --porcelain` 空 | PASS |
| remote | `git -C /work/colab-lab remote get-url origin` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | PASS |
| insteadOf | `git config --show-origin --get-regexp '^url\..*\.insteadof$'` → 4 条（GitHub HTTPS / `git@github.com:` / CNB HTTPS / `git@cnb.cool:`），origin 均为 `file:/tmp/.gitconfig` | PASS |
| credential helper | `git config --get credential.helper` → `!cred-git-helper`（凭据走 capability broker，未写入日志/报告） | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 `104G`（≥ 20G） | PASS |
| clone 纪律 | 经 broker rewrite clone；未匿名直连 GitHub 私仓；未用 `--no-filter`/`--unshallow`/`--find-object`；只推本 lane 分支 | PASS |

Gate0 正向条件全部满足，继续。

## 头与祖先方向（隔离 clone 内实测）

### lane 起始（任务给定头）

```text
main=d61da98f3642e8a68e3d2792d5f79684a6e7a601
beta=443c88ba7a7862ee36377587bca0d21061580a58
integration=fb05771b427874e92a3bb226b0e47df62e9ed397

$ git merge-base --is-ancestor origin/main origin/beta
rc=0

$ git merge-base origin/main origin/beta
d61da98f3642e8a68e3d2792d5f79684a6e7a601

$ git rev-list --count origin/main..origin/beta
60
$ git rev-list --count origin/beta..origin/main
0
```

起始判定：**整提 GO**。`main` 是 `beta` 的祖先，`main-only=0`，`beta-only=60`；集成支 `fb05771` 已含最新 beta。

### 结算前复核（远端已并发推进）

```text
$ git ls-remote origin refs/heads/main refs/heads/beta refs/heads/fix/colab-beta-promote-integrate-20261219
443c88ba7a7862ee36377587bca0d21061580a58	refs/heads/beta
05b1abaeed54b8c28d157e230e481ab8407c1b1c	refs/heads/main
（集成支 ref 不再出现）

$ git log --oneline -1 origin/main
05b1aba Merge pull request #9 from stickland1101/fix/colab-beta-promote-integrate-20261219

$ git rev-list --parents -1 origin/main
05b1abaeed54b8c28d157e230e481ab8407c1b1c d61da98f3642e8a68e3d2792d5f79684a6e7a601 fb05771b427874e92a3bb226b0e47df62e9ed397

$ git merge-base --is-ancestor origin/beta origin/main
rc=0
$ git rev-list --count origin/main..origin/beta
0
$ git rev-list --count origin/beta..origin/main
4
```

- 结算时：`main=05b1aba`（PR #9，父提交为旧 main `d61da98` 与集成支 `fb05771`），**beta 已是 main 祖先**，整提已由并发 merge lane 完成；本 lane 未执行该合并。
- 集成支 ref 在远端不再广告（由该 merge 流程处理），但 `fb05771` 仍可达：它是 `05b1aba` 的第二父，也是本报告分支的基点。
- 本 lane 只核验部署/回滚/canary 文档与工具，不重做代码评审；代码门禁沿用集成支报告。

## 部署 manifest 核验

manifest 工具在 `bridge` 仓（本沙箱 `/work/bridge`）：`deploy/deploy-manifest.py`、`deploy/deploy-atomic.py`、
`deploy/deploy_canary_gate.py`、`internal/deploymanifest/`。本仓只消费 `colab_harness` 这一件。

### Schema（version=1）

`deploy/deploy-manifest.py` 生成的结构（实跑默认参数，`GEN_RC=0`）：

```json
{
  "version": 1,
  "created_at": "2026-12-19T01:30:51Z",
  "release_id": "probe-defaults",
  "components": {
    "bridge_image": {"tag": "UNKNOWN", "sha256": "UNKNOWN"},
    "acp_remote": {"version": "UNKNOWN", "sha256": "UNKNOWN"},
    "lease_bin": {"version": "UNKNOWN", "sha256": "UNKNOWN"},
    "local_bin": {"version": "UNKNOWN", "sha256": "UNKNOWN"},
    "colab_harness": {"tag": "UNKNOWN", "sha256": "UNKNOWN"}
  },
  "config": {"keys": []},
  "known_good": null,
  "rollback": {}
}
```

`deploy-atomic.py` 把 `known_good` 当作 baseline 指针；`config.keys` 只记 env **键名**，不记值。

### 五件套版本/sha

`colab_harness` 用官方工具对 `git archive <ref> harness` 导出树计算（不是手写 hash）：

| 组件 | 本 lane 可核值 | 判定 |
|---|---|---|
| `bridge_image` | 无可读镜像/registry | **UNKNOWN** |
| `acp_remote` | 生产路径不可见 | **UNKNOWN** |
| `lease_bin` | 生产路径不可见 | **UNKNOWN** |
| `local_bin` | 生产路径不可见（本沙箱 `bridge version` = `bridge 4c29f40` 是执行端本地二进制，**不是**控制面部署值） | **UNKNOWN** |
| `colab_harness` | 起始 `main=d61da98`：`sha256=eb09081d5fe97c0552fd18b30fff0d5675d2e81a0f38fd5f8b2de4a1475a970f`；`beta` 与 `integration`：`sha256=5dd381b389f8e522f71cc26eec51e4230b8530704bd2eeb32779bc6c3f43ede7`；结算时 `main=05b1aba`：`sha256=5dd381b389f8e522f71cc26eec51e4230b8530704bd2eeb32779bc6c3f43ede7`；`tag=UNKNOWN` | 部分：sha 已核（新 main 与 beta 一致），tag **UNKNOWN** |

- `beta` 与 `integration` 的 harness sha 相同（集成支只加文档，符合预期）；与起始 `main` 不同，说明提升确实改变 harness 内容；结算时新 `main` 已等于该 beta sha。
- `tag=UNKNOWN` 的原因：`harness/` 下没有 VERSION sidecar，也没有传 `BRIDGE_COLAB_HARNESS_VERSION`；此值必须由部署 lane 用镜像 tag/release id 显式提供，不能猜。
- 用 UNKNOWN 件跑原子 preflight 的原文（`PREFLIGHT_RC=2`；JSON 为节选，`...` 与 `[...]` 处省略，完整输出在会话目录 `manifest-integration.json` 与 smoke 日志）：

```text
$ python3 /work/bridge/deploy/deploy-atomic.py preflight \
    --manifest /tmp/colab-manifest-0918/manifest-integration.json \
    --observe-dir /tmp/colab-manifest-0918/observe --json
{
  "status": "UNKNOWN",
  "manifest_sha256": "65b8bcabb5fbb717a158cf1cd0308a8cda392ac7d1b451baf9e14b28e3dcb1f2",
  "release_id": "probe-integration",
  "reason": "component bridge_image: tag missing or UNKNOWN; ...; component colab_harness: tag missing or UNKNOWN",
  "readback": {"summary": {"PASS": 0, "FAIL": 0, "UNKNOWN": 5},
               "checks": [..., {"name": "component:colab_harness",
                                "actual": "UNKNOWN@5dd381b389f8e522f71cc26eec51e4230b8530704bd2eeb32779bc6c3f43ede7",
                                "expected": "UNKNOWN@5dd381b389f8e522f71cc26eec51e4230b8530704bd2eeb32779bc6c3f43ede7",
                                "state": "UNKNOWN",
                                "reason": "tag missing or UNKNOWN; tag missing or UNKNOWN"}]},
  "drift": null
}
```

即使 `colab_harness` 的 sha 两侧一致，只要 tag 是 UNKNOWN，状态就是 **UNKNOWN，绝不 PASS**；这正是“缺口不猜”的门禁行为。

### ops env 三键 + 11 mounts（保留项）

| 项目 | 本 lane 实测 | 判定 |
|---|---|---|
| ops env #1、#2、#3 的键名/值 | 仓库内无 `OPS_*` 或名为 ops 的 env 组；生产容器不可 inspect | 逐项 **UNKNOWN** |
| mount #1 … #11 的宿主/容器路径与读写模式 | 生产容器不可 inspect | 逐项 **UNKNOWN** |

本仓文档能引用的只有以下证据，**不足以**填满“三键 + 11 mounts”：

- 5 个去重后的 admin/控制面挂载（`docs/PROVISIONING-4REPO-20261217.md` §部署/合并同步清单列 5 条；`docs/LEASE-ROTATION.md` §部署接线另证其中 `~/.local/state/bridge:ro` 一条）：
  - `~/.config/colab-lab:/home/colab/.config/colab-lab`
  - `~/.local/state/colab-lab:/home/colab/.local/state/colab-lab`
  - `~/.config/bridge:/home/colab/.config/bridge`
  - `~/.local/state/bridge:/home/colab/.local/state/bridge:ro`
  - `~/newapi:/home/collin/newapi:ro`
  - 逻辑路径不变：`~/.local/state/bridge/lane-inbox`、`~/.local/state/colab-lab`
- env（按现有部署保留）：`BRIDGE_CRED_URL`；启用 capability 时 `COLAB_LEASE_GITCRED_CAPABILITY=1` 与既有 `BRIDGE_CRED_*` 七值（token 只走 env/0600 文件，不进 argv/日志）。本分支没有新增必需 env。
- 差集：本仓只能提供 5 个挂载作为候选；11 个挂载的完整清单（以及是否包含这 5 个）未知。3 个 ops env 键名同样未知。
- 未猜：`docs/CONFIG.md` 前三项是 `COLAB_LAB_CONFIG`/`COLAB_LAB_STATE`/`COLAB_LAB_LOG_DIR`，但没有任何文档称其为“ops env 三键”，故不采用该猜测。

结论：**保留项无法在本 sandbox 证实**。需要控制面 `docker inspect`/compose/run 参数（或运维提供的 manifest）逐项填入；填入前一律 UNKNOWN。

### known-good 指针

`deploy-atomic.py run --known-good-pointer` 写出的格式（源码 `deploy/deploy-atomic.py` 约 820-833 行）：

```json
{
  "release_id": "<release>",
  "manifest": "/abs/path/<manifest>.json",
  "manifest_sha256": "<64 hex>",
  "updated_at": "<UTC ISO-8601>"
}
```

本 lane 实际指针：**UNKNOWN**（无生产 state 目录/指针文件可读）。没有 known-good 基线时不得声称 drift=PASS。

### 回滚清单

| 层次 | 命令（占位符需部署 lane 填实） | 证据级别 |
|---|---|---|
| manifest/原子回滚 | `python3 deploy/deploy-atomic.py rollback --rollback-manifest <prev-manifest.json> --docker <docker> --dry-run --json` | CLI `--help` rc=0；**未执行** |
| executor loader | `python3 harness/sync_executor_loader.py --rollback --backup <backup> --target <target>` | CLI `--help` rc=0；**未执行** |
| admin 镜像 | `docker pull ghcr.io/stickland1101/colab-lab:<previous-tag>` → `docker compose -f <既有 compose> up -d --no-build colab-lab` | 文档命令；previous tag **UNKNOWN**；**未执行** |
| main 分支（需显式批准） | `git reset --hard d61da98 && git push --force-with-lease origin main`，或保留历史 `git revert <range>` | 集成支报告 §6；**未执行** |
| 状态文件 | `workspace-provision.json` 可重建；`kaggle-lease.json` 不删；`executor-telemetry.jsonl` 手工轮转 | 文档语义 |

回滚原则：先回滚部署（恢复上一版 harness/镜像），再判断是否回滚 main；main 是公共分支，禁止本 lane 直接改写。

## 部署后 canary 四项（`deploy/deploy_canary_gate.py`）

权威名单：`CHECK_NAMES = ("spawn", "capability_exact_repo", "four_repo_read", "insteadof")`；
`FOUR_REPOS = ("bridge", "colab-lab", "one-agent", "newapi")`。

| 探针 | 通过条件（源码语义） | 本 lane 实测 |
|---|---|---|
| `spawn` | 配置 `DEPLOY_CANARY_SPAWN_CMD`；transcript 根可读；命令 exit=0；至少一个 transcript 增长且内容“有用”（非 placeholder） | **UNKNOWN**：未配置 spawn 命令，无部署后环境 |
| `capability_exact_repo` | 正向读 exit=0 且含 ref hash；**同一 capability** 读另一仓必须非 0 且命中 denial 类（不得 exit=0）；可选 delete-branch/merge-protected shape 探针必须被拒 | **本地探针 PASS，正式 gate UNKNOWN**：正向 `colab-lab` rc=0（HEAD `d61da98`）；反向 `bridge` rc=128 且 `403`；shape 探针未配置（探针会 PASS 但附 `shape-probes=absent: gap` 注记，不能当作 shape 已验证） |
| `four_repo_read` | 四仓各自的 per-repo capability 命令均 exit=0 且含 hash；不得复用 bridge capability | **PARTIAL/不满足**：`colab-lab` rc=0、`newapi` rc=0（`c0b357a`）、`one-agent` rc=0（`3a8c244`）；`bridge` 用当前 process-env capability 读为 **403 rc=128**（无独立 bridge capability 文件），故 gate 会 FAIL(bridge) |
| `insteadof` | `git config` 存在 broker insteadOf；有效 rewrite 等于 `broker_base + repo_path` | **PASS（只读）**：4 条 insteadOf；`git ls-remote --get-url https://github.com/stickland1101/colab-lab.git` → `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git`，rc=0 |

原始证据（已脱敏，无 token）：

```text
$ git ls-remote https://github.com/stickland1101/colab-lab.git HEAD
d61da98f3642e8a68e3d2792d5f79684a6e7a601	HEAD
POS_RC=0

$ git ls-remote https://github.com/stickland1101/bridge.git HEAD
fatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git/':
The requested URL returned error: 403
DENY_RC=128

$ (per-repo env) git ls-remote https://github.com/stickland1101/<repo>.git HEAD
colab-lab rc=0 out=d61da98f3642e8a68e3d2792d5f79684a6e7a601	HEAD
newapi    rc=0 out=c0b357adda8d753c804e88b477c53ddf0a729356	HEAD
one-agent rc=0 out=3a8c24422b27be5cdafda9020de4a05da7d85845	HEAD

$ (newapi env) git ls-remote https://github.com/stickland1101/one-agent.git HEAD
cross rc=128 err=... 403

$ git config --show-origin --get-regexp '^url\..*\.insteadof$'
file:/tmp/.gitconfig	url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
file:/tmp/.gitconfig	url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
file:/tmp/.gitconfig	url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
file:/tmp/.gitconfig	url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
git config --get credential.helper → !cred-git-helper
```

整体 canary 结论：**不可在本 sandbox 判定 PASS**；四项状态分别为 UNKNOWN / 本地PASS但gate UNKNOWN / 不满足(bridge) / PASS。部署后必须在真实环境用 `--tag`、`--sha256`、各探针命令重跑，结果以 gate 的 PASS/FAIL/UNKNOWN 为准。

## 冒烟（真实 CLI/harness，确切命令 + 原文 + rc）

执行目录 `/work/colab-manifest-0918`（除 manifest 工具在 `/work/bridge`）。日志：`/tmp/colab-manifest-0918/smoke*.log`。

| 模块 | 命令 | 结果原文（节选）/ rc |
|---|---|---|
| harness 入口 | `python3 -m harness` | 打印工具清单 `用法：python3 -m harness <tool> [args...]`，`RC=2`（无子命令，符合预期） |
| cred | `python3 -m harness cred --help` | `usage: cred.py [-h] ... {init,put,get,list,rm,rotate,materialize-rclone,doctor}`，`RC=0` |
| env-report | `python3 -m harness env-report --help` | `usage: env_report.py [-h] [--out OUT] [--quiet] [--skip-net]`，`RC=0` |
| kaggle-lease status | `python3 -m harness kaggle-lease --state-dir /tmp/colab-manifest-0918/state status` | JSON：`"leases": []`, `"started": 0`, `"last_error": ""`, `"min_push_gap_s": 14400`, `"effective_interval_s": 14400`；账号名已脱敏 `<account>`。`RC=0` |
| workspace provision | `python3 harness/workspace_provision.py --help` | `usage: workspace_provision.py [-h] [--work-root WORK_ROOT] ...`，`RC=0` |
| executor loader manifest | `python3 harness/executor_loader.py --config executor.yaml --profile default` | `{"default_model": "pi/1.8.0", "profile": "default", "units": [{"installer": "npm", "kind": "agent", "name": "pi"}, {"installer": "artifact", "kind": "artifact", "name": "pi-acp-pkg"}]}`，`RC=0` |
| loader 同步检查 | `python3 harness/sync_executor_loader.py --check --target /work/colab-manifest-0918/harness/executor_loader.py` | source/target sha256 均 `a471b7049cd1a4f2923f961addaab850a21a5a7f43b3327ba6f52e334cc42af0`；`contract: PASS (evidence.line=True evidence_json_line=True state_ok=True)`；`status: UP_TO_DATE`，`RC=0` |
| bridge 二进制 | `bridge version` | `bridge 4c29f40`，`RC=0` |
| deploy canary CLI | `python3 /work/bridge/deploy/deploy_canary_gate.py --help` | usage 原文含四项所需参数（`--tag --sha256 --spawn-cmd --capability-cmd --repo-cmd --insteadof-* --rollback-*`），`RC=0` |
| deploy atomic rollback CLI | `python3 /work/bridge/deploy/deploy-atomic.py rollback --help` | usage 原文含 `--rollback-manifest --rollback-cmd --sync-script --docker --dry-run --json`，`RC=0` |

说明：以上为真实进程调用；未调用任何会写生产状态的 deploy/rollback/canary 主流程。

## 新问题

1. **生产部署事实在 sandbox 不可观测（非阻塞本报告，阻塞真实部署判定）**：
   `ops env` 三键、11 mounts、五件套中四件（`bridge_image`/`acp_remote`/`lease_bin`/`local_bin`）、`colab_harness.tag`、known-good 指针均无权威来源。
   影响：manifest 只能是 UNKNOWN，preflight 正确返回 rc=2；不得把 UNKNOWN 当作 PASS。
2. **`four_repo_read` 的 bridge capability 缺口（非阻塞代码整提，阻塞 canary 宣称四仓可读）**：
   `/work/.colab-lab/workspace-provision.json` 把 `bridge` 记为 `source=process_env`，但当前 process-env capability 读 `bridge` 实测 403（读 `colab-lab` 成功）。
   影响：部署后 canary 会 FAIL(bridge)；应给 bridge 独立 per-repo capability 后再跑，不得复用其它仓 capability。
3. **`colab_harness.tag` 无 sidecar（非阻塞）**：`harness/` 无 VERSION 文件；部署时必须显式传 tag，否则 manifest 永远 UNKNOWN。
4. **admin 容器挂载文档不全（非阻塞）**：本仓只记录 5 个挂载，`docs/PROVISIONING-4REPO-20261217.md` 明确说该部署“不在本仓代码内”；11 mounts 的完整清单无权威文档依据。
5. **并发推进 main（非阻塞，需部署前重核）**：本 lane 运行期间 `main` 由 `d61da98` 推进到 `05b1aba`（PR #9），集成支 ref 不再广告。本 lane 未做该合并。影响：任何部署/回滚记录必须重新 `ls-remote` 取最终头，不得再用任务起始 SHA 硬编码。
6. **未发现阻塞代码缺陷**：本 lane 未部署，故无部署后判定；无非阻塞以上的新代码问题。

## 结算

- 只推本报告分支：`fix/colab-promote-deploy-manifest-20261219`（基于 `fb05771`；该提交现已是 main `05b1aba` 的第二父）。
- 推送：首次推送 `a11ca7e`。因并发 main 推进需更新报告，`git push --force-with-lease` 被 broker 拒绝：`error: RPC failed; HTTP 403`（未改写远端历史）。改为在 `a11ca7e` 之上追加本更新提交。
- done 前执行 `git ls-remote origin refs/heads/fix/colab-promote-deploy-manifest-20261219` 与 `git rev-parse HEAD` 比对，两侧一致（具体 commit 见 lane done 通知）。
- 状态：报告已结算待合；未合并 main、未部署。

`COLAB-PROMOTE-DEPLOY-MANIFEST-DONE`
