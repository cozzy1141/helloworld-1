# PLUG-PROVIDER「随接随用」provider 泛用适配（feat/plug-provider-20261206）

完成标记：**PLUG-PROVIDER-DONE**

只推分支不合 main；lane 内未调用真实 Prized API、未做控制面操作、密钥未进命令串/报告/git。

## Gate0（通过）

1. `mkdir -p ~/.config/git`，凭据从可达等价路径
   `/work/credstage/.config/git/credentials` 拷入 `~/.config/git/credentials`
   并 `chmod 600`（任务字面路径 `/work/credstage/credentials` 不存在，目录下另有
   `.git-credentials` 同内容；两等价源任一可达即满足约束）。
2. `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD` rc=0，
   显式 URL，未从租约文件推断远端。
3. 克隆到会话目录 `/work/colab-lab-plug-provider-20261206`，基于 `origin/main`
   （e9ddb0344b171b4ec28da9832e532eac30a8bdcc）建分支 `feat/plug-provider-20261206`，
   先推骨架提交并 ls-remote 核对，再写代码；每批 push，均核对远端头：

| 批次 | 本地 HEAD | 远端 ls-remote 核对 |
| --- | --- | --- |
| 骨架（本报告占位） | afc6b3a70cf0542f70657c81977e3b693acf9dc8 | 一致 |
| 代码+测试批 | 0adf6317ae7392be67b58b5c24575e13919f5b30 | 一致 |
| 本报告批 | 见完成消息（报告内记录前批头；本批头在 push 后以 ls-remote 核对为准） | push 后核对 |

## 1. 审计：现有接线可复用清单与差异表

| 既有件 | 可复用（已复用） | 差异 / 不动点 |
| --- | --- | --- |
| `executor_lease.py` + `colab_templates.py`（Colab bootstrap） | `_pi_version_from_package` 抽到 `provider_bootstrap.pi_version_from_package`，executor_lease 改委托（语义/正则不变，存量 84 个 lease 测试全过）；serve argv 口径（`-max-jobs/-max-sessions/-session-idle/-session-mem-mb/-timeout/-session-detach-grace/-session-suspend-ttl`、token 只进 env 不进 argv）由 `provider_bootstrap.build_serve_argv` 对齐复刻；artifacts 清单读取口径对齐 `load_artifacts`（空清单语义一致） | Colab 模板本体（kernel 内 Python 全量 bootstrap）在 Colab 控制器内不动；通用路径只新写渲染器，不改其行为。存量默认 pi 为 **1.8.0**，与任务书共享契约所述 1.5.2 不一致（见下「口径差异」） |
| `kaggle_lease.py` + `kaggle/bootstrap.py` | nonce-claim 语义（claim_config：POST `{nonce, backend}`、只回 relay 配置、失败只报 HTTP 码/异常类型）；kernel-blocking 阻塞语义（serve 前台、退出即退出、60s 心跳）写入 kernel-blocking 渲染器；`LocalClaimIssuer`→`claim.NonceStore.issue` 签发口径原样复用 | Kaggle 控制器（排队/预算/接班）不重写；adapter 只对齐接口：provision=触发 `reconcile()` 后按 backend 找行，health=`snapshot()` 行状态，destroy 无公开 stop 入口时明确报错交其 reconcile 退休 |
| `modelscope_lease.py` | 同上 nonce-claim（secrets 通道）；adapter 用其公开 `start_lease(slug, slot)` 起租 | 同上，不重写 Studio 部署/预算状态机 |
| `claim.py`（`NonceStore`） | 直接复用签发/消费：只存 sha256、单次、绑定 backend、TTL≤25200 | provider 名正则与 `BACKEND_RE` 对齐（小写开头≤32位），nonce-claim 可直接用 provider 名签发 |
| `relay_policy.py` / PORTFIX | **未复用、未改动**：它解决的是 relay 侧后端端口映射（策略目录对齐），与 executor 侧 provision 接口正交；resident provider 经 `register-<provider>` 反向隧道注册，不占 relay 后端端口分配逻辑 | 审计结论：PORTFIX 不进本 lane 渲染产物，reserved 说明避免误以为遗漏 |
| `lease_health.py` / 各 `*-lease.json` 公开视图 | dash 状态文件 schema 对齐其风格（无秘密、int 时间戳、原子写 0600） | 三池页读取的 dash 文件由 `provider_lifecycle.publish_dash_state` 新写（balance/runway/state） |

### 口径差异（审计发现，未单方改存量）

任务书称 pi 现行口径为 1.5.2，但当前 main 的 `executor_lease.DEFAULT_PI_PACKAGE`
与 `kaggle/bootstrap.py` 默认均为 `@earendil-works/pi-coding-agent@1.8.0`。
处理：**不改存量**；新通用路径默认 `DEFAULT_PI_PACKAGE=@earendil-works/pi-coding-agent@1.5.2`
（按任务共享契约，参数化单点）；如 bridge 侧确认以 1.8.0 为准，改
`provider_bootstrap.py` 一行即可。artifacts 清单沿用 `harness/artifacts-colab.json`
全部条目的 url+sha256（渲染逐条校验落盘），无自创 sha。

## 2. 接口（共享契约，同口径实现）

kind `resident|leased`；provider 字符串（正则与 claim backend 同口径）；
register 路由 `wss://code.stickland.top/v1/tunnel/register-<provider>`
（`provider_bootstrap.register_url` 单点生成）；bootstrap profile
`vm-systemd|kernel-blocking|docker`；token 交付 `file|nonce-claim`。

`harness/providers.py`：

- `ProvisionSpec{provider,name,kind,profile,region,size,account,auto_pause,extra}`
- `Instance{id, exec_endpoint, region, size, provider, kind, profile, name, extra}`（`to_public/from_public`，无秘密）
- `Provider` 接口：`provision(spec)->Instance`；`bootstrap(instance, profile, token_delivery, token|nonce, channel)`（缺省委托 `provider_bootstrap.deploy`）；`health(instance)->HealthResult`；`pause/resume/destroy(instance)`；`balance()->{amount, runway_h}|None`；`capabilities()->{kind, resident, leased, systemd, docker, outbound}`
- 注册表 `register_provider/get_provider/list_providers/register_builtins()`（懒导入 prized/ssh，注册不读密钥）
- Leased adapters（只对齐、不重写）：`ColabProviderAdapter`（LeaseManager.create/get/stop；create 内部已做 kernel-blocking bootstrap，adapter.bootstrap 幂等对齐；pause/resume 明确不支持）、`KaggleProviderAdapter`、`ModelScopeProviderAdapter`（委托各自公开 reconcile/snapshot/start_lease）

## 3. 通用 bootstrap（`harness/provider_bootstrap.py`）

抽取共享：`pi_version_from_package`（executor_lease 委托）、serve argv 对齐、
artifacts 清单读取（`load_artifacts_manifest` 读 `artifacts-colab.json`，sha 无效条目渲染层明示跳过、绝不无校验安装）。

渲染产物路径（`render_bootstrap(spec)` 的 bundle，部署时经通道落位，**不落 git**、无秘密）：

| profile | 产物路径 | 内容 |
| --- | --- | --- |
| vm-systemd | `systemd/<unit>.service` | system unit：`EnvironmentFile=<0600 env>`、`ExecStart=bridge serve -connect wss://code.stickland.top/v1/tunnel/register-<provider> -name <name> -roots /work,/tmp -session-suspend-ttl 2h ...`、`Restart=always`、`WantedBy=multi-user.target` |
| vm-systemd | `bootstrap/install.sh` | 装 Node 22（官方 tarball，`NODE_SHA256` 非空时校验）→ npm 装 pi（契约版本、幂等跳过已装版本）→ bridge 下载+sha256 校验 → artifacts 逐条 sha256 校验落盘（内容寻址缓存）→ `ensure_roots` 建 `/work,/tmp` → nonce-claim 时实例侧 claim 领取并写 0600 env → `daemon-reload/enable/restart` + is-active 等待 |
| vm-systemd | `env/<unit>.env.template` | 仅占位符 `__BRIDGE_TOKEN_DELIVERED_SEPARATELY__`，真 token 只经 `write_file` 字节通道落 0600 文件 |
| kernel-blocking | `bootstrap/bootstrap.py` | 保留 Colab/Kaggle 阻塞保活语义：serve 前台、退出即脚本退出、60s 心跳；token 经 env 文件/nonce-claim 进入子进程环境 |
| docker | `Dockerfile` + `entrypoint.sh` | node:22 镜像 + entrypoint 前台 serve |

token 交付：`file` 模式 token 经 provisioning 通道 `write_file(path, bytes, 0o600)` 落文件（SSH 走 scp、Prized 走 edge exec 的 `stdin_b64`，均不进命令串）；`nonce-claim` 模式 nonce 经同通道落 0600 文件，实例侧 `POST /v1/executor/claim` 领取，token 写 0600 env，nonce 文件随即删除。`deploy()` 返回摘要不含秘密，错误信息打码。

## 4. Provisioners

### Prized（`harness/prized_provider.py`，resident/vm-systemd，lane 内全 mock）

- 客户端基址 `https://api.prized.dev/api/v1`；Bearer key **只**从控制面 0600 文件读（构造只记路径、首次调用读并校验权限位，>0600 拒绝读；永不进 argv/日志/报告/git）。
- create box `{name,size,region,auto_pause}` → poll `GET /boxes/{id}` 到 `running`（超时/failed 明确报错）；pause/resume/delete；balance `GET /balance` + `runway_h=amount/burn_rate`；**4 小时舰队余额门** `ensure_fleet_balance(min_runway_h=4.0)`（不足或燃速未知均抛 `InsufficientBalance`）；capacity **503/429 指数退避重试**（注入 sleep 可断言序列）；auto-pause off 开关 `POST /boxes/{id}/auto-pause {auto_pause:false}`，`disable_auto_pause_after_topup()` 供 plan/topup 后武装。
- exec 通道二选一结论：**edge `/exec` 为主，放弃 prized CLI**。理由：同基址同 Bearer 的 HTTPS REST，无需在控制面另装二进制与维护其交互登录态，cron/headless 更稳；文件写入走 `stdin_b64` 独立字段，秘密不进 command 串。
- ⚠️ 端点路径（`/boxes`、`/balance`、`/exec` 等）是本 lane 的 mock 契约（本地无 Prized API 文档可核）；真实路径只需改 `PrizedClient` 路径字面量，provider/lifecycle 层不受影响，未调用任何真实 API。

### SSH（`harness/ssh_provider.py`，resident/vm-systemd，第二个实例）

- provision 直通：host/user/key **路径**（`spec.extra`）即 Instance（`ssh://user@host`）；key 内容永不读。
- bootstrap 经 ssh+scp：脚本经 stdin 喂 `bash -s`，文件经 scp 0600 临时文件 + `install -m` 落位。
- health 经 ssh：`systemctl is-active <unit>` + `bridge serve` 进程在册；pause/resume=service stop/start；destroy=stop+disable+删 unit/env（不抹服务器）；balance=None。

## 5. 生命周期状态机（`harness/provider_lifecycle.py`）

- onboard：`provision → bootstrap → register → verify`；verify 四门＝health 200 / 真会话回合（注入 `session_turn_check`，未注入记 skipped 不伪造）/ 构建计时（provision 起总时长 vs 预算）/ 暂停迁移（pause→resume→health，不支持 pause 记 skipped）。
- offboard：`drain → 迁移确认 → deregister → destroy → 吊销 token/route`（drain/迁移为注入探针，缺省放行记账；deregister/revoke_token 走 provider 钩子）。
- 落盘：原子写 0600 JSON + flock；`steps_done` 幂等跳过，失败记 `failed+failed_stage+retryable`，`retry()` 从失败步续跑且不重复 provision；token/nonce 只在内存经参数传递，永不落记录。
- pause/resume（resident）：停/起服务并落状态。
- dash：`publish_dash_state(path)` 写 `{updated, provider, name, kind, profile, state, balance:{amount,runway_h}, runway_h, amount, instance_id, region, size, exec_endpoint}` 供三池页读取（无秘密）。

## 6. 测试与对称差

新增三组（全 mock 离线）：`tests/test_plug_provider_bootstrap.py`（14）、
`tests/test_prized_provider.py`（18，含 SSH）、`tests/test_provider_lifecycle.py`（14）
共 **46 passed**。覆盖：provisioner create/pause/resume/delete/balance/舰队门/
503 重试次数与退避序列/auto-pause off/0600 key 文件/exec 秘密不进命令串；
vm-systemd 渲染产物（unit/serve 命令/安装脚本含清单全 sha）**bash -n + shellcheck 通过**
（本环境 apt 装 shellcheck 0.9.0 实测 rc=0；测试中有 shellcheck 时才断言，无则跳过该断言）；
状态机迁移/四门失败重试/offboard 顺序幂等/读盘恢复/dash/token 不落盘；
leased 三 adapter 对齐。

全量基线同步重跑（`python3 -m pytest tests -q`）：

| | failed | passed |
| --- | --- | --- |
| 基线（origin/main+骨架，改动前） | 25 | 1292 |
| 改动后 | 25 | 1338（+46 新增） |

**失败集对称差 = 0**：改动后 25 个失败与基线逐条一致（`test_admin_app` 可选依赖 1、
`test_colab_auth` 7、`test_config` 1、`test_env_report` 2、`test_login_finish` 3、
`test_login_start` 4、`test_remote_runner` 2、`test_run_remote` 5；根因均为本环境缺
`mcp_server_colab_exec` 等既有可选依赖，与本 lane 无关）。受影响存量文件
`test_executor_lease/test_claim/test_kaggle_lease/test_modelscope_lease` 单跑 226 passed。

PLUG-PROVIDER-DONE
