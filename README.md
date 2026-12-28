# account-node-daemon（无头账号节点）

用户 2026-12-28 选③：fork 抽叠号无头 daemon 上新服务器 8.221.108.244，
替代桌面 GUI。协议层抽自 ldjx7/multi-agent-account-manager @ d71eb80
（Apache-2.0，见 LICENSE/NOTICE），daemon 层新写。

## API（只绑 127.0.0.1:19733，Bearer 鉴权）

| 路由 | 鉴权 | 说明 |
|---|---|---|
| GET /healthz | 无 | 存活 |
| GET /accounts | Bearer | 脱敏列表（uuid/alias/auth_state/quota_percent/busy），永不回 cookie |
| POST /accounts | Bearer | 注入账号 {uuid,alias,cookie_header,proxy_url?}，落盘 600，响应不回显 cookie |
| POST /ask | Bearer | {account_uuid,prompt} 单飞 claim、quota>=90 熔断 429、needs_auth 401、busy 409、needs_approval 409 |
| POST /canary | Bearer | {account_uuid} fetch_account_status 更新 auth/quota |

env：`ACCOUNT_NODE_TOKEN`（必填，缺失 fail-closed 退出）、
`ACCOUNT_NODE_PORT`（默认 19733）、`ACCOUNT_NODE_DATA`（默认 /data/accounts.json）。

## 已知偏差（相对上游 GUI 版）

- 代理：只支持直连 + http/https CONNECT；socks5、{rand} 轮换模板显式报错
  （上游靠 sing-box sidecar 桥接，未抽）。需要 socks 时在前面放 HTTP 代理。
- TLS 根证书只用 webpki roots（上游桌面版合并系统根证书）。
- 附件本地路径上传走 non-desktop 分支（拒绝），daemon 只收文本 prompt。
- 账号存储 JSON 600（上游 SQLite 明文 payload，未照抄）。

## 状态

未编译验证（本机无 cargo，按任务约束不装工具链）。静态检查
`python3 check_static.py`。编译/部署待办：GitHub Actions 或新服务器
docker build → 注入单 Muse 号 cookie → /canary 真行 → /ask 真行。
ToS/封号风险在账号本身，注入前需用户确认接受。
