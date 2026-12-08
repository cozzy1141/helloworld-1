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
