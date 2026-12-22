# COLAB-BROKER403-AUDIT：capability 选票按 repo 绑定修正 + 审计读通路实测非 403

- 分支：`fix/colab-broker403-audit-20261222`（基线 `main` = `b5533208f8d407ac266155ce8aafab73e4428897`）
- Marker：`COLAB-BROKER403-AUDIT-DONE`
- 仓库：`stickland1101/colab-lab`（`repo=colab-lab`）
- 隔离目录：`/tmp/lane-colab-broker403-audit-20261222/colab-lab`（本 lane 唯一后缀；未写入共享 `/work/colab-lab`）
- 会话临时目录：`/tmp/lane-colab-broker403-audit-20261222/`
- 执行时间：2026-12-22（容器时钟）
- 性质：修复 + 真实 broker 冒烟；只推任务分支，不碰 `beta`/`main`，不合并、不部署

## Gate0 与上下文缺口

| 检查 | 实测 | 判定 |
|---|---|---|
| `workspace_info` | `control_host=hcss-ecs-47d5`，`local_root=/home/collin/colab-lab`，`remote_root=/work/colab-lab` | INFO |
| 容器 hostname | `680cc6b40cab`（并非 `hcss-ecs-47d5`；未只据此判沙箱） | INFO |
| `/work` | 存在；`/work/colab-lab` 为 `main@b553320` 干净共享树 | PASS（未写入） |
| 隔离 clone | `git clone --depth 1 --branch main` 经 broker 到 `/tmp/lane-colab-broker403-audit-20261222/colab-lab`，`rc=0` | PASS |
| `executor-executor.md` / PLAN 行19 | 全盘不存在该文件，仓库内也没有 PLAN 行19 原文（bridge `docs/executor-guides/README.md` 记录 `executor-*.md` 原先只在 Muse workspace） | **缺口登记**：以既有 `reports/colab-audit-scope2-20261221.md` 的 D1–D6 债项作为本任务验收替代 |
| 磁盘/凭据 | 未读取/打印 token 明文；仅用 `ls-remote`、`/v1/capability/self` 与结果脱敏字段 | PASS |

Gate0 正向条件（`/work` 存在）满足，继续；`executor-executor.md` 缺失作为新问题登记并 `lane_notify`。

## 1. 现状与根因定位

### 1.1 真实 broker 能力实测（`GET /v1/capability/self`，全部 HTTP 200）

只记录 token 自身坐标（不返回/不打印 token、token_sha256、上游密钥）：

```text
process_env       HTTP=200 id=f93d803cb149 repo=stickland1101/colab-lab.git lease=lease-cred-colab-lab-20261216 expires=2026-12-22T06:12:32Z status=active
lane.env          HTTP=200 id=e53384cc2059 repo=stickland1101/bridge.git    lease=lease-cred-prod-20261214     expires=2026-12-22T06:22:55Z status=active
lane-colab-lab    HTTP=200 id=88baa4812747 repo=stickland1101/colab-lab.git lease=lease-cred-colab-lab-20261216 expires=2026-12-22T06:22:57Z status=active
lane-newapi       HTTP=200 id=e71c854f6a9b repo=stickland1101/newapi.git    lease=lease-cred-newapi-20261216   expires=2026-12-22T06:22:57Z status=active
lane-okx          HTTP=200 id=962319931ae1 repo=stickland1101/okx.git        lease=lease-cred-okx-20261216      expires=2026-12-22T06:22:58Z status=active
lane-one-agent    HTTP=200 id=637e41251f5c repo=stickland1101/one-agent.git lease=lease-cred-one-agent-20261216 expires=2026-12-22T06:22:57Z status=active
```

六个 token 的 grant 均相同：`entry=git/github`、`ops=["fetch","push"]`、`ref_allow=["refs/heads/fix/*","refs/heads/feat/*","refs/heads/beta","refs/heads/crawl/*"]`、`merge_ref=refs/heads/beta`、`grant_type=merge`。

### 1.2 403 复现与根因

```text
$ git ls-remote https://github.com/stickland1101/bridge.git HEAD   # 用 process env（colab-lab-bound token）
fatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git/': The requested URL returned error: 403
RC=128
```

同一台机器、同一个 broker，换正确 repo 绑定 token：

```text
$ (set -a; . /tmp/.colab-lab/cred-broker/lane.env; set +a; git ls-remote https://github.com/stickland1101/bridge.git HEAD)
0de6d2bce5f1d8269c5f0a3917db0638d08abcbc	HEAD
RC=0

$ git ls-remote https://github.com/stickland1101/colab-lab.git HEAD
b5533208f8d407ac266155ce8aafab73e4428897	HEAD
RC=0
```

根因（`harness/workspace_provision.py`，而不是 grant 放宽需求）：

1. **staging 目录不在默认候选**：`LEASE_ENV_DEFAULT_PATHS` 只有 `/home/colab/...` 与 `/home/collin/...`，没有租约 kernel 的 `/tmp/.colab-lab/cred-broker/lane.env`。未注入 `BRIDGE_CRED_LEASE_ENV_FILE` 的 lane 看不到 staged `lane.env` / `lane-<repo>.env`，直接拿 process env（colab-lab-bound）去 clone 其它仓 → broker 403。
2. **generic 回落只比 `EXPIRES`，不比 repo 绑定**：bridge 没有 `lane-bridge.env`，`lane.env` 是 bridge-bound；当 process env 的 `BRIDGE_CRED_EXPIRES` 晚于 `lane.env` 时，旧 `_select_capability_pairs` 选到 colab-lab-bound 的 process token → bridge clone 403 / `auth_or_403`。
3. **`ref_allow` 不是读审计 403 的原因**：broker 读路径（`info/refs` / `upload-pack`）在 `gitrelay.go` 用 `Authorize(..., ref="")` / `AuthorizeOp` 只判 entry+op+repo，不判 `ref_allow`；`ref_allow` 只约束 push 命令。现网 grant 确实没有 `investigate/*`（历史政策缺口），本 lane **不放宽 grant、不移除 `ref_allow` 校验**，只登记为策略缺口。

## 2. 修复内容

`harness/workspace_provision.py`：

- `LEASE_ENV_DEFAULT_PATHS` 追加 `REPO_ENV_STAGE_DIR + "/lane.env"`（`/tmp/.colab-lab/cred-broker/lane.env`），显式 `BRIDGE_CRED_LEASE_ENV_FILE` 优先语义不变。
- 新增只读 `_capability_self_lookup()`：用候选七值调用 `GET /v1/capability/self`，仅提取 `repo`/`status` 等自身坐标；缓存键只用 `sha256(endpoint\0token)`，不落盘、不打印 token；端点失败返回 `None` 并保留旧 `EXPIRES` 兜底，不阻断 clone。
- `_select_capability_pairs(env, repo=...)` / `_select_repo_capability_pairs`：当进程 env 与 `lane.env` 指向不同 token 且当前仓没有 `lane-<repo>.env` 时，按 `/v1/capability/self` 的真实 `repo` 绑定选票；多候选中优先 repo 匹配且未过期的票；全部不匹配时保留旧取新兜底并写入 `self_check=repo_mismatch`、`repo_binding=<实际仓>` 证据；自服务不可用时写 `self_check=unavailable`。
- clone 准备阶段按选中的 capability 身份（`sha256(url\0token)`，仅本地 dict）复用已准备/已续期的 env，避免同一 token 被五仓重复 renew。
- `PROVISION_VERSION` bump 为 `provision-broker403-audit-20261222.1`（模块注释要求行为变更即 bump，存量租约据此补跑）。

`tests/test_colab_broker403_audit_20261222.py`：新增红先失败、修复后通过的两条回归：

- 默认候选包含租约 staging `lane.env`；
- process env 的 `EXPIRES` 人为晚于 `lane.env` 且绑定 colab-lab 时，bridge 仍按 `/v1/capability/self` 选中 bridge-bound `lane.env` 并 clone 成功（不打印任何 token）。

红先原始失败（修复前）：

```text
$ python3 -m pytest -q tests/test_colab_broker403_audit_20261222.py
FF                                                                       [100%]
FAILED tests/test_colab_broker403_audit_20261222.py::test_default_lane_env_candidates_include_lease_stage_dir
FAILED tests/test_colab_broker403_audit_20261222.py::test_capability_selection_follows_broker_self_repo_binding
2 failed in 1.72s
PYTEST_RC=1
```

## 3. 冒烟（修改模块：`harness/workspace_provision.py`）

### 3.1 真实 broker 读请求（非 403）

```text
$ git ls-remote https://github.com/stickland1101/colab-lab.git HEAD
b5533208f8d407ac266155ce8aafab73e4428897	HEAD
RC=0

$ (set -a; . /tmp/.colab-lab/cred-broker/lane.env; set +a; git ls-remote https://github.com/stickland1101/bridge.git HEAD)
0de6d2bce5f1d8269c5f0a3917db0638d08abcbc	HEAD
RC=0
```

（对照组错误仓 token → bridge 为 `RC=128 / HTTP 403`，见 §1.2；证明非 403 来自正确 repo 绑定选票而非放宽权限。）

### 3.2 修改模块端到端真运行（真实 broker + 真实 git clone）

命令（process env 保持 colab-lab-bound 且 `EXPIRES` 人为改到 `2099` 晚于真实 `lane.env`，故意制造旧代码必 403 的优先级现场；不设 `BRIDGE_CRED_LEASE_ENV_FILE`，走新默认 staging 发现）：

```text
$ cd /tmp/lane-colab-broker403-audit-20261222/colab-lab
$ python3 - <<'PY'
import json, os, sys
sys.path.insert(0, 'harness')
import workspace_provision as wp
env = dict(os.environ)
env.pop(wp.LEASE_ENV_FILE_ENV, None)
env['BRIDGE_CRED_EXPIRES'] = '2099-01-01T00:00:00Z'
env['BRIDGE_CRED_MAX_EXPIRES'] = '2099-01-02T00:00:00Z'
result = wp.provision_workspaces(
    work_root='/tmp/lane-colab-broker403-audit-20261222/smoke-work',
    repos=[{'name': 'bridge', 'url': 'https://github.com/stickland1101/bridge.git'}],
    state_path='/tmp/lane-colab-broker403-audit-20261222/smoke-state.json',
    env=env, timeout_s=180)
print(json.dumps(result, sort_keys=True, ensure_ascii=False))
PY
```

原始输出（脱敏；无 token 值）：

```text
{"capability": {"action": "none", "active": true, "env_file": "/tmp/.colab-lab/cred-broker/lane.env", "helper": "!cred-git-helper", "helper_found": true, "helper_path": "/usr/local/bin/cred-git-helper", "keys": 7, "per_repo": {"bridge": {"action": "none", "active": true, "env_file": "/tmp/.colab-lab/cred-broker/lane.env", "helper": "!cred-git-helper", "helper_found": true, "helper_path": "/usr/local/bin/cred-git-helper", "keys": 7, "repo_binding": "bridge", "self_check": "repo_match", "socket_argv": false, "source": "lane_env", "state": "fresh"}}, "repo_binding": "bridge", "self_check": "repo_match", "socket_argv": false, "source": "lane_env", "state": "fresh"}, "complete": true, "degraded": false, "depth": 1, "existing": [], "failed": [], "ok": ["bridge"], "provisioned": ["bridge"], "repos": {"bridge": {"capability": {"action": "none", "active": true, "env_file": "/tmp/.colab-lab/cred-broker/lane.env", "helper": "!cred-git-helper", "helper_found": true, "helper_path": "/usr/local/bin/cred-git-helper", "keys": 7, "repo_binding": "bridge", "self_check": "repo_match", "socket_argv": false, "source": "lane_env", "state": "fresh"}, "depth": 1, "error": "", "grafted": false, "head": "0de6d2bce5f1d8269c5f0a3917db0638d08abcbc", "name": "bridge", "origin": "https://github.com/stickland1101/bridge.git", "reason": "cloned", "status": "provisioned", "target": "/tmp/lane-colab-broker403-audit-20261222/smoke-work/bridge", "url": "https://github.com/stickland1101/bridge.git"}}, "timestamp": 1797917271, "version": "provision-broker403-audit-20261222.1", "work_root": "/tmp/lane-colab-broker403-audit-20261222/smoke-work"}
SMOKE_RC=0
```

判定：`complete=true`、`provisioned=["bridge"]`、`head=0de6d2b…`（与 `ls-remote` 一致）、`self_check=repo_match`、`source=lane_env`，真实 broker clone 非 403，`SMOKE_RC=0`。

### 3.3 模块入口与单测

```text
$ python3 harness/workspace_provision.py --help | head -4
usage: workspace_provision.py [-h] [--work-root WORK_ROOT]
                              [--state-path STATE_PATH] [--depth DEPTH]
                              [--timeout TIMEOUT] [--repo REPO]
HELP_RC=0

$ python3 -m pytest -q tests/test_workspace_provision_4repo_20261217.py tests/test_workspace_provision_okx_20261219.py tests/test_workspace_provision_per_repo_env_20261218.py tests/test_workspace_provision_stage_repo_env_20261218.py tests/test_gitcred_renew_socket_provision_20261218.py tests/test_colab_broker403_audit_20261222.py
.......................                                                  [100%]
23 passed in 32.71s
PYTEST_RC=0

$ python3 -m pytest -q tests/test_gitcred_capability.py tests/test_gitcred_dead_lease_20261218.py tests/test_lease_bridge_refresh_20261215.py tests/test_cred_refresh_resign_20261217.py tests/test_colab_broker403_audit_20261222.py
........................................................................ [ 97%]
..                                                                       [100%]
74 passed in 32.56s
PYTEST_RC=0

$ python3 -m pytest -q tests/test_executor_lease.py -k "provision or workspace or staging"
....................................................                     [100%]
52 passed, 150 deselected in 22.17s
PYTEST_K_RC=0
```

## 4. 登记面清单（必填四项）

### 4.1 registry / env 注册

- **无新增注册表项/新环境变量**（理由：复用既有七键 `BRIDGE_CRED_URL/TOKEN/EXPIRES/MAX_EXPIRES/ID/LANE/LEASE` 与既有 `BRIDGE_CRED_LEASE_ENV_FILE`；新增的只是默认候选路径 `/tmp/.colab-lab/cred-broker/lane.env`，与 `gitcred_capability.REPO_ENV_STAGE_DIR` 同源）。
- 修改了既有状态版本常量 `PROVISION_VERSION`（`provision-okx-workspace-20261219.1` → `provision-broker403-audit-20261222.1`）；`harness/executor_lease.py` 已 import 同一常量，无独立注册面。
- bridge 侧 registry 中 `cred-audit-jsonl-db` / `cred-audit-jsonl-legacy`（`docs/lifecycle-registry.md`）不涉及本仓改动；本仓不写 bridge `audit.jsonl`/`cred_events`。调用 `/v1/capability/self` 会由 bridge broker 自身产生既有 `cap.self` 审计事件，不需要本仓额外注册。
- 现网环境登记事实（未在本 lane 修复、需政策缺口跟踪）：控制面 staging 有 `lane-colab-lab/newapi/okx/one-agent.env` 与 bridge-bound `lane.env`，**缺 `lane-bridge.env`**；本 lane 容器无 broker `admin.sock`，不能本地重签/补发 per-repo env。

### 4.2 双写面

- 无新增双写面（理由：未新增日志/DB/远端写入；本地写入仍只有既有 `/work/.colab-lab/workspace-provision.json`）。
- 既有版本双写：`workspace_provision.PROVISION_VERSION` 同时写入 provisioning 结果/state，并被 `executor_lease` import 写入租约记录；单一常量同源，自动一致，无需额外双写同步。
- 审计证据里的 `self_check`/`repo_binding` 只在既有结果 JSON 的 `capability`/`per_repo` 字典内附加，不含凭据值；无独立 audit 文件双写。

### 4.3 冲突面（与在飞/已结算未合分支的文件重叠）

| 分支 | 状态/头 | 与本次文件重叠 | 判定 |
|---|---|---|---|
| `fix/cred-lane-bridge-version-20261215` | 远端仍在，`c80f2ce07c`，历史 vs main/beta merge-tree rc=1（`harness/colab_templates.py` 冲突） | 触达 `gitcred_capability.py`、`executor_lease.py`、`colab_templates.py`；**不触达**本次改的 `harness/workspace_provision.py` / 新测试文件 | 无本次文件重叠；该支本身冲突未合，本 lane 不碰 |
| `fix/colab-audit-scope2-20261221` | 远端 `23f988f`，仅新增审计报告与 `tests/test_colab_audit_scope2_20261221.py` / smoke | 无（本次新文件 `tests/test_colab_broker403_audit_20261222.py`、`reports/colab-broker403-audit-20261222.md` 与之不重名） | 无冲突 |
| `fix/provision-auth403-20261218` | 已在批次 bx 合入并删除远端支（结算） | 旧支触达 `gitcred_capability.py`/`executor_lease.py`/历史测试；不触达 `workspace_provision.py` | 已结算无在飞冲突 |
| 同容器 sibling lanes（`fix/dash-bypool-empty-20261222`、`fix/transition-image-cleanup-verify-20261222`、`fix/oa-verify42-session-refresh-20261222`） | 分别操作 bridge/one-agent 隔离目录 | 无 | 未触碰其工作树/`/tmp` 目录 |

### 4.4 schema / 表注册

- **无 schema/表变更**（理由：不涉及 SQLite/DB 建表或迁移；`workspace-provision.json` 仍是既有 dict 结构，仅允许可选元数据键 `self_check`（`repo_match`/`repo_mismatch`/`unavailable`）与 `repo_binding`；既有消费者按 dict/缺失键容错）。无 `cred_events`/lifecycle registry 表项修改。

## 5. `ref_allow` / 策略缺口登记（未放宽）

- 读审计路径不依赖 `ref_allow`（见 §1.2 根因 3）；`ls-remote` 真实请求已证明 `RC=0`。
- 现网所有 grant 的 `ref_allow` 无 `investigate/*`，历史 `scope-exceeded` 仍会拒绝向 `investigate/*` push；这是既有显式 grant 政策，不在本 lane 通过改 grant/放宽校验解决，登记为政策缺口（若要支持需管理员在 broker 侧更新声明/grant，且 `ref_allow` 必须保持 `refs/heads/` 前缀、`kind` 显式 `git`）。
- 未执行任何 push 到 `beta`/`main`/`investigate/*`；本 lane 只准备推送 `fix/colab-broker403-audit-20261222`。

## 6. 新问题（已 `lane_notify`）

1. `executor-executor.md` 与 PLAN 行19 文档在本节点全盘不可得，无法按要求读原文核现状；本 lane 用 `COLAB-AUDIT-SCOPE2` D1–D6 替代验收，建议 owner 补发/落库该文档。
2. 现网缺 `lane-bridge.env` 且本节点无 broker `admin.sock`：bridge 选票依赖 generic `lane.env`；本次用 `/v1/capability/self` 按 repo 绑定兜底选票修复了 403，但长期应铸出 `lane-bridge.env` 或保证 `BRIDGE_CRED_LEASE_ENV_FILE` 注入覆盖。
3. 现网 `ref_allow` 缺 `investigate/*`（策略缺口，非本次读通路阻塞；未放宽 grant）。
4. `COLAB-AUDIT-SCOPE2` 其余债项 D2–D6（beta 提升/部署、replenish-canary 注册、30min canary、挂载/状态目录核验、`docs/PROVISIONING-4REPO-20261217.md` 现状更新）仍在后续 keeper/部署/文档任务中，本 lane 未越权改部署面。

## 7. 结算

- 根因：`workspace_provision` staged `lane.env` 默认候选缺失 + generic capability 仅比 `EXPIRES` 不比 repo 绑定，导致 colab-lab-bound process token 去 clone bridge 时 broker 403。
- 修复：按 `/v1/capability/self` 的 repo 绑定选票（只读、失败保留旧兜底）+ staging 默认路径 + 准备缓存 + 版本 bump；不放宽 grant。
- 冒烟：真实 broker `ls-remote` colab-lab/bridge 均 `RC=0`；修改模块真实 broker clone bridge `complete=true`、`self_check=repo_match`、`SMOKE_RC=0`；相关 pytest `23 passed`、`74 passed`、`52 passed` 全 `rc=0`。
- 标记：`COLAB-BROKER403-AUDIT-DONE`
