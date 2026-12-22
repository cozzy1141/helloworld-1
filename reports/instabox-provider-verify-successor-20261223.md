# INSTABOX-PROVIDER-VERIFY-SUCCESSOR-20261223：前置头/marker 核验 + 真 lane canary 缺口清单

- 任务/分支：`fix/instabox-provider-verify-successor-20261223`
- 隔离目录：`/work/colab-instabox2`（本会话专属；会话临时目录 `/tmp/instabox2-69e886b9`）
- 基线：`origin/main = 7fd7cee4e69fa1fe91daad43ffea5e8d73258c6a`
- 标志：`INSTABOX-PROVIDER-VERIFY-SUCCESSOR-DONE`
- 性质：**纯报告**。不改运行时代码，不合 `main`/`beta`，不部署，不删分支。
- 结论：任务书称 instabox provider 已结算，但**在本仓与本执行端可见范围内找不到可核的头、marker、provider 实现、8075 端点或 instabox 凭据**；因此前置核验与真 lane canary 均为 **UNKNOWN**，不以推测或本地替代品冒充 PASS。

## 0. Gate0 正面核

| 条件 | 实测 | 结论 |
| --- | --- | --- |
| 落租约宿主 | `hostname` → `438b0ee9d9a4`；`workspace_info.control_host=hcss-ecs-47d5`，`remote_root=/work/colab-lab`。12 位 hex 主机名不单独证明沙箱，本会话按租约宿主/工作区映射运行 | 通过（非控制面主机名） |
| `/work` 与 git 仓 | `/work` 存在；`/work/colab-lab` 是 git 工作区；`/work/colab-instabox2` 为独立 clone | 通过 |
| remote 指向 broker | `origin=https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git` | 通过 |
| `insteadOf` | 4 条：`https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` → `code.stickland.top` broker | 通过；未匿名直连 github.com 私仓 |
| `df` | `df -h /work` → overlay `108G`，可用 `107G`（2% used，≥20G） | 通过 |
| 凭据 | 全流程走 capability broker；未读取/回显/提交任何 key/token；无 instabox key 可用 | 通过（无 key，状态 UNKNOWN） |
| 隔离 | 独立 clone `/work/colab-instabox2`，未共享 checkout；会话临时目录 `/tmp/instabox2-69e886b9` | 通过 |
| shallow | `git rev-parse --is-shallow-repository` → `true`；未使用 `--unshallow`/`--no-filter`/`--find-object` | 如实记录 |

## 1. 前置头 / marker 核验

在隔离 clone 内查远端与本地对象：

```text
$ git ls-remote --heads origin | wc -l
40
$ git ls-remote origin 'refs/heads/*instabox*' 'refs/tags/*instabox*' | wc -l
0
$ git log --all --oneline | rg -i 'instabox|provider-verify'
(no matching commit)
$ rg -n -i 'INSTABOX-PROVIDER-VERIFY-SUCCESSOR-DONE|instabox' --hidden -g '!.git' .
(no marker or instabox reference)
$ git tag -l | rg -i 'instabox|successor'
(no matching tag)
```

| 核验项 | 结果 | 判定 |
| --- | --- | --- |
| 前置分支 head | 远端 40 个 head 中无 `*instabox*`；无同名本地分支 | **UNKNOWN**（无对象可核） |
| 前置 marker | 工作树与全 history 均无 `INSTABOX-PROVIDER-VERIFY-SUCCESSOR-DONE` | **UNKNOWN**（marker 不存在） |
| 前置提交 | `git log --all` 无 instabox/provider-verify 提交 | **UNKNOWN** |
| 结论 | 不能确认前置 lane 的头、marker 或“已结算”状态 | 不宣称已验证 |

> 限制：本 clone 为 shallow（depth 1）。分支/tag 以 `ls-remote` 为准，已覆盖全部远端 ref；未为比对而拉全 history。

## 2. instabox provider / 8075 状态

| 检查 | 实测 | 判定 |
| --- | --- | --- |
| 本机 `:8075` 监听 | `ss -ltn` 无 `:8075`（仅有 8080 等其它端口） | 不可达 |
| HTTP 探针 | `curl -sS -m 3 http://127.0.0.1:8075/` → `curl: (7) Failed to connect ...`，`rc=7` | **UNKNOWN** |
| 主机名 | `getent hosts instabox` 无结果 | 不可解析 |
| provider 注册表 | `register_builtins()` → `['prized', 'ssh']`；`get_provider('instabox')` → `ProviderError unknown provider 'instabox'; registered: ['prized', 'ssh']` | 未注册 |
| 凭据 | 本会话无 instabox 专用 key；未索取、未打印；capability broker 的通用凭据不代表 instabox 授权 | **UNKNOWN**，不猜测 |

结论：**provider 状态 UNKNOWN**。没有 key 与可达端点，不能判定 instabox provider 健康、鉴权或版本；本报告不输出任何 key。

## 3. 真 lane canary 缺口清单

| # | 缺口 | 现状/证据 | 影响 | 补齐条件 |
| --- | --- | --- | --- | --- |
| 1 | 前置头/marker | 0 个 instabox ref/tag；无 marker；无相关提交 | 无 canary 基线，无法核“successor” | 前置 lane 重新发布分支 head + marker，并给出可核 commit |
| 2 | provider 实现/注册 | `harness/providers.py` 注册表仅 `prized`、`ssh`；`get_provider('instabox')` 报 unknown | 无法 provision/health/pause/destroy | 提供 instabox provider adapter 并注册 |
| 3 | 8075 端点 | 本执行端无监听；`curl rc=7`；主机名不解析 | 无法探健康或发真请求 | 给出可达 endpoint（经租约/网络可达）并验证 |
| 4 | 凭据 | 无 instabox key；未索取/打印 | 鉴权面不可测 | 经 capability broker 发放 per-provider 凭据 |
| 5 | 状态/健康面 | 无 instabox relay backend、无 provider-status 行、无 `/v1/health` 证据 | 无法观测状态或判 PASS/FAIL | 接入 provider-status/健康探针并留脱敏证据 |
| 6 | canary runner | colab-lab 无 deploy/canary gate；四项 gate（`spawn`、`capability_exact_repo`、`four_repo_read`、`insteadof`）在 bridge 仓，需 `--tag/--sha256/各探针命令` | 本仓不能运行真 lane canary | 在部署环境用 gate 重跑并以其 PASS/FAIL/UNKNOWN 为准 |
| 7 | 真 lane 流量 | 无 instabox lane/账号/租约/会话分配 | 无“真 lane”可灰度 | 提供一个真实 instabox lane 与最小流量 |
| 8 | 生产观测窗口 | 本执行端不部署、不可见生产台数/背压/30min canary | 30min 验收不可做 | 授权部署后观察完整窗口 |

canary 结论：**不能在本 sandbox 判定 PASS**。缺口 1–8 未补齐前，真 lane canary 保持 **UNKNOWN**。

## 4. 冒烟（模块 / 确切命令 / 结果原文 / rc）

本支不改运行时，且不存在 instabox 模块；以下是相关 provider 面的真实调用与测试，**不是** instabox E2E。

### 4.1 provider 注册表真实调用

模块：`harness/providers.py`

```text
$ python3 - <<'PY'
import sys
sys.path.insert(0, 'harness')
import providers
print('register_builtins:', providers.register_builtins())
print('list_providers:', providers.list_providers())
try:
    providers.get_provider('instabox')
except Exception as e:
    print('get_provider(instabox) ->', type(e).__name__, str(e))
PY
register_builtins: ['prized', 'ssh']
list_providers: ['prized', 'ssh']
get_provider(instabox) -> ProviderError unknown provider 'instabox'; registered: ['prized', 'ssh']
registry_probe_rc=0
```

### 4.2 provider 生命周期回归

模块：`tests/test_provider_lifecycle.py`

```text
$ timeout 300 python3 -m pytest -q tests/test_provider_lifecycle.py
................                                                         [100%]
16 passed in 1.14s
pytest_lifecycle_rc=0
```

### 4.3 provider-status 跟踪回归

模块：`tests/test_provider_status_tracking.py`

```text
$ timeout 300 python3 -m pytest -q tests/test_provider_status_tracking.py
..........                                                               [100%]
10 passed in 0.37s
pytest_status_rc=0
```

### 4.4 8075 探针

模块：instabox endpoint（不存在）

```text
$ ss -ltn | rg ':8075'
(nothing listening on :8075)
$ curl -sS -m 3 -o /dev/null -w 'curl_http=%{http_code}\n' http://127.0.0.1:8075/
curl: (7) Failed to connect to 127.0.0.1 port 8075 after 0 ms: Couldn't connect to server
curl_http=000
curl_rc=7
```

冒烟判定：相关 provider 面 **PASS**（16 + 10 passed，注册表探针 rc=0）；instabox provider 真启动/真调用 **UNKNOWN**（无实现、无端点、无 key）。

## 5. 登记面清单

| 面 | 结果 | 判定 |
| --- | --- | --- |
| registry | `harness/providers.py` 未注册 instabox（仅 `prized`/`ssh`）；本 lane 不改注册表 | 无本 lane 改动；instabox 缺口见 §3 |
| env | 无新增/修改环境变量；未使用 `INSTABOX_*`（仅查变量名，未读值）；未使用/打印 key | 无 |
| 双写面 | 无双写；本 lane 只写本报告并推自己的 fix 支，不写 provider/lease/状态文件 | 无 |
| 冲突面 | 无代码改动，无合并，无共享 checkout；独立 clone `/work/colab-instabox2` | 无 |
| schema | 无 DB/表/JSON 状态格式变更 | 无 |

理由：纯报告 lane，且仓内不存在 instabox 实现；因此没有 registry/env/双写/冲突/schema 的产品改动面。

## 6. 新问题

已按 lane 事件记录（milestone seq=1；control-plane inbox：
`/home/collin/.local/state/bridge/lane-inbox/instabox-provider-verify-successor-20261223/1-milestone-20261222T194539Z.json`）。

1. **前置头/marker 不可见**
   - 现象：远端 40 个 head、0 个 instabox ref/tag；全 history 无 instabox 提交；无 marker。
   - 证据：§1 命令原文。
   - 影响：无法核 successor 头/marker，canary 无基线。
   - 建议：前置 lane 重新发布分支头与 marker，给出 commit。
2. **8075 不可达**
   - 现象：本执行端无 `:8075` 监听；`curl rc=7`；`instabox` 主机名不解析。
   - 证据：§2、§4.4。
   - 影响：无法做健康/鉴权/真请求。
   - 建议：提供可达 endpoint 并复核网络/租约映射。
3. **instabox 未注册为 provider**
   - 现象：注册表仅 `prized`/`ssh`；`get_provider('instabox')` → `ProviderError`。
   - 证据：§4.1。
   - 影响：provision/health/pause/destroy 均无实现。
   - 建议：提供 adapter 并注册，补 provider-status 与测试。
4. **无 instabox 凭据**
   - 现象：无 per-provider key；未索取/打印。
   - 影响：鉴权面不可测，保持 UNKNOWN。
   - 建议：经 capability broker 发放，不落日志/报告。

## 7. 结算 / PLAN 欠账

- 本支：纯报告，只推 `fix/instabox-provider-verify-successor-20261223`；未合 `main`/`beta`，未部署，未删任何分支。
- 前置头/marker：**UNKNOWN**（无对象可核）。
- provider/8075/凭据：**UNKNOWN**（不可达、无 key）。
- 真 lane canary：**UNKNOWN**（缺口 1–8）。
- 合并状态：**已结算待合**；合并后才算完成。
- PLAN 欠账：
  1. 前置 lane 重新发布 head + marker；
  2. instabox adapter 注册 + 可达端点 + per-provider 凭据；
  3. provider-status/健康探针与真 lane 流量；
  4. 部署后用 canary gate 四项（`spawn`、`capability_exact_repo`、`four_repo_read`、`insteadof`）重跑 30min 窗口；
  5. 本支报告合并。

`INSTABOX-PROVIDER-VERIFY-SUCCESSOR-DONE`
