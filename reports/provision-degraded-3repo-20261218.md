# PROVISION-DEGRADED-3REPO-20261218：per-repo capability env 未下发到租约 kernel

分支：`fix/provision-degraded-3repo-20261218`  
标记：`PROVISION-DEGRADED-3REPO-DONE`  
范围：根因取证 + 单机制最小修复（只推本分支；未部署，不声称现网 provisioning 已通）。

## 结论

根因不是 `workspace_provision` 的 per-repo 选择算法（PR #6 已实现按仓读
`lane-<repo>.env`），而是**控制面缺失下发链路**：

1. 现网 per-repo env 只在控制面 cred-broker 目录（admin 容器只读挂载
   `/home/colab/.local/state/bridge`，见 `docs/PROVISIONING-4REPO-20261217.md:69-76`）；
2. 租约 kernel 无宿主挂载（同文 `:79-84`），Colab runtime 里没有
   `/home/colab`、`/home/collin`、`lane-*.env`、`admin.sock`；
3. PR #6 只在租约内查找 `lane-<repo>.env`，找不到就回落 process_env；
4. 修复前注入链路 `gitcred_capability.injection_code()` 只把**单个**
   exact-repo capability 七值写入 kernel `os.environ`，从不携带控制面的
   per-repo env 文件；于是四仓都拿到同一张单仓票（现网 dispatch env 为
   bridge-bound），非绑定仓一律 broker 403；`/work/bridge/.git` 已存在走了
   `existing_git` 跳过克隆，所以唯一成功的 `ok=[bridge]` 掩盖了真实 403。

修复：在控制面注入 capability 时新增 `collect_repo_envs()` 收集
`lane-<repo>.env`，`injection_code()` 随同七值把 `lane.env` 与
`lane-<repo>.env` 以 0600 写入租约 kernel 的私有 staging 目录
`/tmp/.colab-lab/cred-broker`，并把 `BRIDGE_CRED_LEASE_ENV_FILE` 指向该目录；
既有 `workspace_provision` per-repo 逻辑即可按仓取票。未放宽 capability 边界、
未回退 PAT/staged 凭据、未改权限范围。

## Gate0

- `hostname` = `cdcef71f9462`（≠ `hcss-ecs-47d5`）
- `/work` 存在；overlay 108G / 可用 106G（>20G 门槛）
- 隔离 clone：`/work/colab-lab-provision-degraded-3repo`（HEAD `818c0e7`）
- 会话临时目录：`/tmp/lane-provision-degraded-3repo/`

## 取证原文（脱敏；凭据值未输出）

### 1) 状态文件

`/work/.colab-lab/workspace-provision.json` 首次 mtime `2026-12-18 00:30:02Z`；
调查中途重读 mtime 更新为 `2026-12-18 00:50:31Z`（degraded 调度重试，内容仍同）：

- `version=provision-retry-20261218.1`
- 顶层：`complete=false, degraded=true, failed=[colab-lab,newapi,one-agent], ok=[bridge]`
- 四仓 `capability` 均为：`source=process_env, env_file=none, state=fresh, socket_argv=false, keys=7`
- `bridge`: `status=existing, reason=existing_git, error=""`
- `colab-lab`: `status=failed, reason=auth_or_403`，error 原文：
  ```
  Cloning into '/work/.colab-lab/provision-tmp/.colab-lab.rua_fkot/checkout'...
  fatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git/': The requested URL returned error: 403
  ```
- `newapi`: `status=failed, reason=auth_or_403`，error 原文：
  ```
  Cloning into '/work/.colab-lab/provision-tmp/.newapi.8iwigu74/checkout'...
  fatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/newapi.git/': The requested URL returned error: 403
  ```
- `one-agent`: `status=failed, reason=auth_or_403`，error 原文：
  ```
  Cloning into '/work/.colab-lab/provision-tmp/.one-agent.xofg_v81/checkout'...
  fatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git/': The requested URL returned error: 403
  ```

### 2) `/work` 四仓 `.git`

| 仓 | `/work/<repo>/.git` |
|---|---|
| colab-lab | 不存在（仅有 `.pi`） |
| newapi | 不存在 |
| one-agent | 不存在 |
| bridge | 存在（origin/HEAD `4ec3e6c...`，remote 已 rewrite 到 `code.stickland.top/v1/cred/v1/git/git/github/...`） |

`/work/colab-lab` 本身不是 git 仓库；bridge 因 `.git` 已存在，provisioning
直接 `existing_git` 跳过，未验证 capability 是否真能 clone。

### 3) per-repo env / socket / 进程

- `find` 全机未命中生产 `cred-broker/lane-*.env`（仅命中冒烟/测试临时目录）。
- `/root/.local/state/bridge` 只有 `shim.log`；无 `cred-broker`、无 `lane.env`、
  无 `lane-<repo>.env`、无 `admin.sock`；`/home/colab` 不存在；
  `/home/collin/bridge -> /work/bridge`。
- 当前 shell env：`BRIDGE_CRED_*` 七值齐全，`HOME=/tmp`，
  `BRIDGE_CRED_LEASE=lease-cred-colab-lab-20261216`、`LANE=a2a9e91d`、
  `EXPIRES=2026-12-18T01:37:14Z`；无 `BRIDGE_CRED_LEASE_ENV_FILE`、无
  `GIT_CONFIG_*`。
- bridge serve 进程（PID 10503）env：`BRIDGE_CRED_LEASE=lease-cred-prod-20261214`、
  `LANE=lane-cred-prod`、`EXPIRES=2026-12-17T23:01:02Z`、`HOME=/root`；
  `/proc/1/environ` 无 `BRIDGE_CRED_*`。无 `cred-lease`/`cred-broker` 进程。
- git 配置（`/tmp/.gitconfig` 与 `/root/.gitconfig` 一致）：
  `credential.helper=!cred-git-helper`；`url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadOf`
  覆盖 `https://github.com/` 与 `git@github.com:`（目标 host 为
  `code.stickland.top`，不输出任何 token/userinfo）。
- `/usr/local/bin/cred-git-helper` 为 230 字节 shell，`exec '/usr/local/bin/bridge' cred git-helper "$@"`；
  无 `/opt/bridge-bin/bridge`。

### 4) 逐仓复现（隔离目录，按 provisioning 相同 env 选择方式）

用 `wp._prepare_capability_env(env, repo=repo)` 后跑真 `git clone --depth 1`
与 `git ls-remote <repo> HEAD`（隔离目录 `/tmp/lane-provision-degraded-3repo/repro`）：

| 仓 | capability 选择 | ls-remote rc | clone rc | 结果/错误原文（脱敏） |
|---|---|---|---|---|
| bridge | `source=process_env, state=fresh, keys=7` | 128 | 128 | `fatal: unable to access 'https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/bridge.git/': The requested URL returned error: 403` |
| colab-lab | 同上 | 0 | 0 | `.git` 存在，返回 `818c0e753055...` |
| newapi | 同上 | 128 | 128 | 同上，路径为 `.../stickland1101/newapi.git/`，403 |
| one-agent | 同上 | 128 | 128 | 同上，路径为 `.../stickland1101/one-agent.git/`，403 |

当前 shell 的票是 colab-lab-bound，故复现中 colab-lab 可用；现网状态三仓
（含 colab-lab）全 403，且 `source=process_env`，说明 kernel 侧拿到的是
另一个单仓 exact-repo capability（dispatch env 为 bridge-bound），绑定仓之外
全部 403；两者共同证明：**单仓票被复用到四仓，且租约内不存在 per-repo env
文件可纠正选择**。

## 假设表

| # | 假设 | 探针 | 结论 |
|---|---|---|---|
| H1 | PR #6 的 per-repo 选择逻辑未生效/有 bug | 直接构造 per-repo 文件跑既有测试与真 CLI 冒烟，四仓均 `source=repo_env` | **否**。选择逻辑正常；问题是租约里根本没有文件 |
| H2 | 租约 kernel 能读到控制面 cred-broker 目录 | `find`/路径探测：无 `/home/colab`、无 `lane-*.env`、无 `admin.sock`；状态四仓 `source=process_env, env_file=none` | **确认缺失**。Colab runtime 无宿主挂载（文档 `:79`），控制面文件不会自动出现 |
| H3 | per-repo env 文件已由 cred-lease watch 写到控制面，但注入链路没带过去 | 代码：`gitcred_capability.injection_code()` 仅 set 七值，不改 `BRIDGE_CRED_LEASE_ENV_FILE`、不写 per-repo 文件；admin 挂载文档 `:73` | **确认主因**。控制面文件存在性在租约内不可直探（UNKNOWN，未当 PASS）；修复按文档挂载契约从控制面收集并 stage，缺失则保持旧降级 |
| H4 | bridge 成功说明 capability 能 clone | 状态 `bridge status=existing, reason=existing_git`，`/work/bridge/.git` 存在 | **否**。未执行 clone，是假阳性 |
| H5 | 单仓 exact-repo capability 复用到四仓导致 403 | 状态三仓皆为同一形态 403；逐仓复现同一 token 仅绑定仓成功，其余 403 | **确认**。403 来自 broker 对 repo 作用域的拒绝，不是网络/DNS |
| H6 | 只是 retry 周期没到/状态永久短路 | 前序 PR #7 已加 retry/version 补跑；本次重读状态 mtime 从 00:30 变 00:50，仍 degraded 且 version 为旧 `provision-retry-20261218.1` | **否（已由前序修复）**。重试在跑，但每次都因缺 per-repo env 重复 403 |
| H7 | 靠租约内 admin.sock 自动 renew 补 per-repo 票 | 状态四仓 `socket_argv=false`；全机无 `admin.sock`，无 `/home/colab`/`/home/collin` 状态目录 | **否**。租约侧拿不到 socket；必须在控制面注入阶段带票 |

## 根因定位（修复前代码路径）

- `harness/workspace_provision.py:198-210`：`_read_repo_lane_env()` 只在
  `BRIDGE_CRED_LEASE_ENV_FILE` 同目录或 `/home/colab|/home/collin` 默认路径
  读 `lane-<repo>.env`；租约内这些路径不存在。
- `harness/workspace_provision.py:213-233`：`_select_repo_capability_pairs()`
  读不到 repo 文件时回落 generic `process_env`。
- `harness/workspace_provision.py:790-796`：provisioning 主循环据此把单仓
  generic capability 复用到所有仓。
- `harness/gitcred_capability.py:429-447`（修复前）：`injection_code()` 只
  `os.environ.update(_GIT_CRED_PAIRS)` + scrub + helper 指针，从不 stage
  per-repo env，也不设置 `BRIDGE_CRED_LEASE_ENV_FILE`。
- `harness/executor_lease.py:4615-4713`（修复前调用点）：维护/租约
  bootstrap 前注入 capability 时直接调用上述 `injection_code()`。

## 修复内容（最小单机制）

1. `harness/gitcred_capability.py`
   - 新增 `repo_env_filename()`、`collect_repo_envs()`（`:376-424`）：从控制面
     `BRIDGE_CRED_LEASE_ENV_FILE` 同目录/默认挂载路径收集四仓
     `lane-<repo>.env`，校验七值；缺失/非法只跳过该仓并回落 generic（不
     新增 fail-closed，日志只含仓名/路径/异常类型/错误码，不含值）。
   - 新增 `REPO_ENV_STAGE_DIR = "/tmp/.colab-lab/cred-broker"`（`:78-81`）。
   - `injection_code()`（`:491-550`）新增可选 `repo_envs`/`stage_dir`：有
     per-repo env 时把 `lane.env` + `lane-<repo>.env` 以 0600（目录 0700）
     原子写入租约 kernel staging 目录，并设置
     `BRIDGE_CRED_LEASE_ENV_FILE=<stage>/lane.env`；仍不写 `.git-credentials`、
     不设 store helper、不回退 PAT。
2. `harness/executor_lease.py`
   - 新增 `_gitcred_injection_code()`（`:4618-4639`）：控制面校验/刷新七值
     后收集四仓 per-repo env 并传给 `injection_code()`；收集失败只降级旧行为。
   - `_inject_gitcred_capability()`（`:4739`）与 `refresh_lease_credentials()`
     （`:8609`）统一走该入口。
3. `harness/workspace_provision.py:57`
   - `PROVISION_VERSION` bump 为 `provision-stage-repo-env-20261218.1`，部署
     新版 harness 后对存量 active 租约触发一次即时补跑（无需等退避窗口）。

## 测试（FAIL_TO_PASS 先行）

新增 `tests/test_workspace_provision_stage_repo_env_20261218.py`：模拟控制面
cred-broker 目录（generic `lane.env` 为 bridge-bound + 四份 per-repo 文件），
收集后执行 `injection_code()` 到隔离 kernel staging 目录，再跑
`workspace_provision.provision_workspaces()`，断言四仓各自用对应 token、
`capability.source=repo_env`、env 文件为对应 `lane-<repo>.env`、complete=true。

红（修前）：
```
python3 -m pytest -q tests/test_workspace_provision_stage_repo_env_20261218.py
# 1 failed: AttributeError: module 'gitcred_capability' has no attribute 'collect_repo_envs'
```

绿（修后）：
```
python3 -m pytest -q tests/test_workspace_provision_stage_repo_env_20261218.py
# 1 passed
python3 -m pytest -q \
  tests/test_workspace_provision_stage_repo_env_20261218.py \
  tests/test_workspace_provision_per_repo_env_20261218.py \
  tests/test_gitcred_capability.py \
  tests/test_gitcred_renew_socket_provision_20261218.py
# 44 passed
python3 -m pytest -q tests/test_executor_lease.py -k 'provision or capability or gitcred'
# 14 passed, 187 deselected
```
（随后按 filename 规则微调后复跑
`test_workspace_provision_stage_repo_env_20261218.py` +
`test_gitcred_capability.py`：`36 passed`。）

## 冒烟（真 CLI + 真 clone）

环境：`/tmp/lane-provision-degraded-3repo/smoke`，隔离 `HOME`，不碰 `/work`。
把当前 shell 的真实 capability 七值写入控制面形态 `control-cred/lane.env` 与
四份 `lane-<repo>.env`，用新增 `collect_repo_envs()` + `injection_code()` 真
stage 到 `smoke/stage`（0600），再真跑 CLI：

```
python3 harness/workspace_provision.py \
  --work-root /tmp/lane-provision-degraded-3repo/smoke/work \
  --state-path /tmp/lane-provision-degraded-3repo/smoke/state.json \
  --timeout 120
```

说明：本机只有 colab-lab-bound 的真票，因此 `colab-lab` 走真实远端 GitHub
（经 broker rewrite）clone；`bridge/newapi/one-agent` 用
`GIT_CONFIG_* url.file://...insteadOf` 重写到同目录临时 bare repo，仍由真
`git clone` 执行（避免拿错仓票造成无关 403）。wrapper `git` 记录真实 `rc`：

```
rc=0 argv= clone --depth 1 --no-tags --single-branch https://github.com/stickland1101/bridge.git .../.bridge.02a2eu14/checkout
rc=0 argv= clone --depth 1 --no-tags --single-branch https://github.com/stickland1101/colab-lab.git .../.colab-lab.l4yfocmw/checkout
rc=0 argv= clone --depth 1 --no-tags --single-branch https://github.com/stickland1101/newapi.git .../.newapi.crl70gh4/checkout
rc=0 argv= clone --depth 1 --no-tags --single-branch https://github.com/stickland1101/one-agent.git .../.one-agent.e_ndgrjn/checkout
```

CLI 结果（`__BRIDGE_WORKSPACE_PROVISION__` 落盘 summary）：

- `version=provision-stage-repo-env-20261218.1`
- `complete=true, degraded=false, ok=[bridge,colab-lab,newapi,one-agent], failed=[]`
- 四仓均：`status=provisioned, reason=cloned, source=repo_env, state=fresh,
  helper_found=true`，`env_file` 分别指向
  `smoke/stage/lane-{bridge,colab-lab,newapi,one-agent}.env`
- `colab-lab` 真远端 clone：`head=818c0e753055bd26e52004087dcf9dc5ce19e09a`，
  `work/colab-lab/.git` 存在（真实 `.git` 与 origin）
- 结论：修复链路在真 CLI 下四仓 `repo_env` 选取与 `complete` 判定生效，且至少
  一仓真远端 clone rc=0；单元测试之外得到实跑证据。

## 新问题 / 部署后复验边界

1. **尚未部署**：本分支只推 checkpoint；现网 `/work/.colab-lab/workspace-provision.json`
   仍是旧版 `provision-retry-20261218.1` + degraded。部署后仍需 keeper/主会话
   复验四仓 `.git` 与 `provision.json`；未部署前不声称 provisioning 已通。
2. **控制面 per-repo 文件存在性在租约内不可直探（UNKNOWN）**：修复依赖
   admin 容器只读挂载 `/home/colab/.local/state/bridge` 下确有 cred-lease
   watch 写出的四份 `cred-broker/lane-<repo>.env`。若部署后仍 `source=process_env`，
   先查控制面该目录/挂载；缺失时 `collect_repo_envs()` 会按设计回落旧行为
   （不会放宽权限，也不会回退 PAT）。
3. **部署后验收点**：kernel 下 `/tmp/.colab-lab/cred-broker/lane-*.env` 应为
   0600 且 `BRIDGE_CRED_LEASE_ENV_FILE` 指向该目录；`provision.json` 应显示
   四仓 `capability.source=repo_env`、对应 env 文件与 `complete=true`。
4. `harness/provider_bootstrap.py` 的 standalone `kernel-blocking` 入口不走
   `executor_lease` 注入链路，未纳入本次最小修复；当前租约维护/结构性
   bootstrap 已由 `executor_lease._gitcred_injection_code()` 覆盖。

PROVISION-DEGRADED-3REPO-DONE

## Addendum: live control-plane per-repo env smoke (2026-12-18)

The earlier smoke fixture in this branch used five copies of the single
colab-lab-bound capability with a local bare-repo rewrite; it proved only the
staging/selection wiring, not cross-repo authorization. Re-ran the final smoke
against the live control-plane cred-broker files (`lane.env` = bridge-bound
`lane-cred-prod`; `lane-colab-lab.env`, `lane-newapi.env`,
`lane-one-agent.env` each exact-repo bound; no `lane-bridge.env`, bridge falls
back to `lane.env`). Secret bytes were copied host-to-host by a script and never
printed.

- Command (modified CLI):
  `python harness/workspace_provision.py --work-root /tmp/lane-provision-auth403-tmrZOR/work --state-path /tmp/lane-provision-auth403-tmrZOR/state.json`
  invoked with the staged env file (`BRIDGE_CRED_LEASE_ENV_FILE=.../stage/lane.env`) and a temp HOME containing `credential.helper=!cred-git-helper` + broker `insteadOf`.
- rc: `0`; `cli_stderr` empty.
- Raw masked result: `complete=true`, `degraded=false`,
  `provisioned=["bridge","colab-lab","newapi","one-agent"]`, `failed=[]`.
- Per-repo clone evidence (`/tmp/lane-provision-auth403-tmrZOR/git.log`):
  all four `git clone --depth 1 --no-tags --single-branch https://github.com/stickland1101/<repo>.git ...` and `rev-parse --verify HEAD` returned `rc=0`:
  - bridge `4ec3e6c6664f16a31b03c3b2249497ad9ffeaed8` (capability source `process_env`, generic bridge-bound `lane.env`)
  - colab-lab `d61da98f3642e8a68e3d2792d5f79684a6e7a601` (source `repo_env`)
  - newapi `c0b357adda8d753c804e88b477c53ddf0a729356` (source `repo_env`)
  - one-agent `666b198c2d2197ab50b5240587656652a3708f05` (source `repo_env`)
- Staged env files created mode `0600`; `scrub_code()` now removes the staged
  capability env directory on stop/failure scrub.
- Test suite after addendum: `51 passed` (stage/per-repo env, capability,
  renew-socket-provision, dead-lease).
