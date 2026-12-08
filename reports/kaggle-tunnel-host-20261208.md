# Kaggle tunnel 死主机缺陷修复报告（2026-12-08）

## 1. 根因

gen8（09:05-09:30 CST）准入后 claim 4/4 消费、挂载修复再次实证通过，但 serve 从未到达 relay：
claim meta 的 `tunnel` 指向 `wss://kaggle-relay.stickland.top/v1/tunnel/register`，该主机无 DNS
记录（本地 `getent` rc=2；Cloudflare DoH `Status=3` NXDOMAIN），WebSocket 在 DNS 阶段即失败。
死主机出处三类：
1. `harness/executor-kaggle.json` 的 `tunnel` 字段——claim meta 的直接来源；
2. `kaggle/bootstrap.py:62` 的 `BRIDGE_RELAY_URL` 默认值——未收到 claim tunnel 时的回退；
3. `admin_app.backend_tunnel()` 逐 claim 读 `executor-{backend}.json`，文件缺失时回退
   `lease_config.relay_url`（源于 `executor_lease.DEFAULT_RELAY_URL`），旧值
   `wss://colab-relay.stickland.top/v1/tunnel/register` 同为无 DNS 死主机。
线上已在容器与宿主两处热修复（备份 `.bak-20261208-0930`）；本分支把热修复固化进仓库。
gen8 已 manual_stop 退役，gen9 四台 QUEUED（预算 4/20，预计 14:12-15:02 CST），本修复须先合入部署。

## 2. 死主机全仓清单与存活判定

证据采集 2026-12-08 01:31-01:33 UTC（09:31-09:33 CST）。DNS（`getent hosts` / Cloudflare DoH A）：

| 主机 | getent | DoH Status | 判定 |
|---|---|---|---|
| kaggle-relay.stickland.top | rc=2，无输出 | 3 (NXDOMAIN) | **死** |
| colab-relay.stickland.top | rc=2，无输出 | 3 (NXDOMAIN) | **死** |
| code.stickland.top | rc=0；2606:4700:3032::6815:23dd / 2606:4700:3036::ac43:b43c | 0 | 活 |
| colab.uglycat.cc | rc=0；2606:4700:3030::6815:3af9 / 2606:4700:3037::ac43:a682 | 0 | 活 |
| colab.stickland.top | rc=0（同 code 的 CF IP） | 0 | 活（admin 公网根，非 tunnel） |

端点探测（HTTPS GET 与 HTTP/1.1 `Upgrade: websocket`）：

| 端点 | GET | WS Upgrade | 判定 |
|---|---|---|---|
| code.stickland.top/v1/tunnel/register-kaggle | 426 + `sec-websocket-version: 13` | **101 Switching Protocols** | 活（正确端点） |
| code.stickland.top/v1/tunnel/register | 426 | 101 | 活（通用 register） |
| colab.uglycat.cc/v1/tunnel/register | 400 | 101 | 活（Colab 专用） |
| code.stickland.top/v1/tunnel/register-colab | 200 HTML 前端兜底 | — | 非 WS 路由，不可用作 tunnel |
| code.stickland.top/v1/tunnel/register-unknownxyz、/nope | 200 HTML 前端兜底 | — | 非 WS 路由 |

全仓 `grep kaggle-relay / colab-relay / *.stickland.top` 命中逐项处置：

| 位置 | 性质 | 处置 |
|---|---|---|
| harness/executor-kaggle.json:7 | kaggle tunnel 字段 | 改为 register-kaggle |
| kaggle/bootstrap.py:62 | BRIDGE_RELAY_URL 默认值 | 改为 register-kaggle |
| harness/executor_lease.py:91 | DEFAULT_RELAY_URL 默认值 | 改为 code 通用 register（见 §3 取舍） |
| harness/admin_app.py:626 backend_tunnel | kaggle 末级回退 | 新增 kaggle 专用兜底常量 |
| harness/modelscope_lease.py:246 | relay_fallback 默认值 | 改为 code 通用 register |
| docs/EXECUTOR.md:20/23/179/288 | 用户-facing URL 示例 | 改为存活端点，标注死主机 |
| tests/test_claim.py:580 | `kaggle-relay.example` 测试夹具（非 stickland.top） | 保留 |
| harness/deploy_cf.py:414、tests/test_deploy_cf_routes.py:38/46 | `--route` 语法示例/夹具，非 tunnel 默认值 | 保留 |
| reports/nonce-claim-20261202.md:42/61/149 | 历史报告 | 保留（记录原状） |

结论：**代码与配置中已无指向无 DNS 记录主机的 tunnel 默认值**（测试/历史文档中的死主机名仅作负面断言或史料）。

## 3. 改动文件与双语境取舍

改动文件：
- `harness/executor-kaggle.json`、`kaggle/bootstrap.py`：kaggle 两处值统一到 `wss://code.stickland.top/v1/tunnel/register-kaggle`。
- `harness/executor_lease.py`：`DEFAULT_RELAY_URL` 改为 `wss://code.stickland.top/v1/tunnel/register`（通用 register，DNS 正常、WS 101）；
  新增 `DEFAULT_KAGGLE_RELAY_URL = wss://code.stickland.top/v1/tunnel/register-kaggle`。
- `harness/admin_app.py`：`backend_tunnel()` 在配置文件缺失且 `backend == "kaggle"` 时返回 kaggle 专用兜底，
  绝不落回 Colab/通用端点。
- `harness/modelscope_lease.py`、`docs/EXECUTOR.md`：清理死主机默认值/建议值。
- `tests/test_kaggle_tunnel_host_20261208.py`：新增 6 条确定性断言。

取舍说明：`DEFAULT_RELAY_URL` 同时服务 Colab（`LeaseConfig.relay_url` 默认）与 admin `backend_tunnel()`
末级回退（含 kaggle）。把它设成 `register-kaggle` 会让 Colab 租约注册错端点；保留死主机更不行。
双语境安全值取 **code-host 通用 `wss://code.stickland.top/v1/tunnel/register`**（存活、WS 101），
Colab 的专用存活端点仍由 `executor-colab.json` / `relay-backends/*.json`（`colab.uglycat.cc`）与
`run_lab.sh` 显式 `--lease-relay-url` 提供；kaggle 语境则由专用配置 + `backend_tunnel` 专用兜底
强制落到 `register-kaggle`。

## 4. 测试证据

新增确定性测试（无 sleep / retry / Skip / 放宽断言）：
```
$ python3 -m pytest -q tests/test_kaggle_tunnel_host_20261208.py
......                                                                   [100%]
6 passed in 0.42s
```
覆盖：executor-kaggle.json tunnel 值、bootstrap 默认值、backend_tunnel 解析到 code-host、
配置文件缺失时的 kaggle 专用兜底、DEFAULT_RELAY_URL 与 modelscope fallback 不含死主机。
长测试按 detached 方式后台运行并轮询日志（`nohup ... > *.log 2>&1; echo $? > *.rc`），
两边均使用全量 checkout 的同版本 pytest 9.2.0。

## 5. 双边对账原文

候选分支（本次改动）与同步 main 4889e9c 全量 `pytest -q --junitxml`：

```
main   rc=1  ; 25 failed, 1449 passed, 8 skipped, 60 subtests passed in 397.87s (0:06:37)
cand   rc=1  ; 25 failed, 1455 passed, 8 skipped, 60 subtests passed in 388.60s (0:06:28)
```

失败集（node ID 排序后）对称差原文：
```
$ comm -13 main-ref-failures.txt candidate-failures.txt   # candidate - main
（空）
$ comm -23 main-ref-failures.txt candidate-failures.txt   # main - candidate
（空）
$ diff -u main-ref-failures.txt candidate-failures.txt
（无输出，两集合逐行一致）
```
`grep '^FAILED '` 原始行 `diff` 亦完全一致（25 行逐行相同）。
新增失败 = **0**，通过条件成立。两边 rc 均为 1，原因相同：main 4889e9c 上已存在的
21 条 `ModuleNotFoundError: mcp_server_colab_exec`（可选依赖未安装）与 4 条环境相关
AssertionError（HOME=/tmp 与 /root 预期差、env/deps 状态），与本次改动无关。
失败集双边逐行一致，未观察到时序 flake，故无需同 blob 隔离重跑证伪；此项记录为“未触发”。
候选多出的 6 条 passed 即新增测试文件，全部通过。

完成标记：KAGGLE-TUNNEL-FIX-DONE
