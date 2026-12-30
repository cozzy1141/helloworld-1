# 上游 / 本地路由差异表（GAP-057 自动生成）

- 上游基准：`QuantumNous/new-api` @ `185e1e51a0110b09098f466cebbdf4633cea2855`（源码只读，位于本仓之外）
- 本地基准：本仓 `e774a98`；输入 `src/index.js` 及其静态 import 可达的 `src/**/*.js`
- 生成命令：`python3 scripts/route_diff.py`（每次运行覆盖本文件；输出固定为 `reports/route-diff.md`）
- 更新上游基准：修改 `scripts/route_diff.py` 的 `PINNED_COMMIT` / `PINNED_SHORT`，或运行 `python3 scripts/route_diff.py --commit <sha> --update`，然后重新生成
- 手工对照表检查默认开启；`--no-manual-check` 只在调试解析器时使用
- 图例：状态 = 已实现 / 待办 / 上游已废弃 / 本地独有；P0 = 核心管理与计费，P1 = 运营安全数据，P2 = 兼容与体验

## 摘要

| 类别 | 条数 |
| --- | ---: |
| 上游有 / 本地缺 | 118 |
| 本地有 / 上游缺 | 87 |
| 方法不一致 | 4 |
| 路径参数形式不一致 | 0 |
| 已实现（逐条匹配） | 232 |

已实现路由不在差异表中；「上游已废弃」指上游注册到 `RelayNotImplemented`，不计为缺失。

## 上游有 / 本地缺

| 优先级 | 方法 | 路径 | 状态 | 上游证据 | 本地证据 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| P0 | GET | `/api/deployments` | 待办 | upstream:api-router.go:433 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/deployments` | 待办 | upstream:api-router.go:441 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/available-replicas` | 待办 | upstream:api-router.go:438 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/check-name` | 待办 | upstream:api-router.go:440 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/hardware-types` | 待办 | upstream:api-router.go:436 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/locations` | 待办 | upstream:api-router.go:437 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/deployments/price-estimation` | 待办 | upstream:api-router.go:439 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/search` | 待办 | upstream:api-router.go:434 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/settings` | 待办 | upstream:api-router.go:431 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/deployments/settings/test-connection` | 待办 | upstream:api-router.go:432 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/deployments/test-connection` | 待办 | upstream:api-router.go:435 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | DELETE | `/api/deployments/{id}` | 待办 | upstream:api-router.go:450 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/{id}` | 待办 | upstream:api-router.go:443 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | PUT | `/api/deployments/{id}` | 待办 | upstream:api-router.go:447 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/{id}/containers` | 待办 | upstream:api-router.go:445 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/{id}/containers/{container_id}` | 待办 | upstream:api-router.go:446 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/deployments/{id}/extend` | 待办 | upstream:api-router.go:449 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/deployments/{id}/logs` | 待办 | upstream:api-router.go:444 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | PUT | `/api/deployments/{id}/name` | 待办 | upstream:api-router.go:448 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/models/delete` | 待办 | upstream:api-router.go:417 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/models/search` | 待办 | upstream:api-router.go:420 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/models/sync_upstream` | 待办 | upstream:api-router.go:416 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/models/sync_upstream/preview` | 待办 | upstream:api-router.go:415 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | DELETE | `/api/models/{id}` | 待办 | upstream:api-router.go:424 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/models/{id}` | 待办 | upstream:api-router.go:421 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/admin/bind` | 待办 | upstream:api-router.go:196 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/subscription/admin/plans` | 待办 | upstream:api-router.go:192 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/admin/plans` | 待办 | upstream:api-router.go:193 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | PATCH | `/api/subscription/admin/plans/{id}` | 待办 | upstream:api-router.go:195 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | PUT | `/api/subscription/admin/plans/{id}` | 待办 | upstream:api-router.go:194 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/admin/plans/{id}/subscriptions/reset` | 待办 | upstream:api-router.go:197 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | DELETE | `/api/subscription/admin/user_subscriptions/{id}` | 待办 | upstream:api-router.go:204 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/admin/user_subscriptions/{id}/invalidate` | 待办 | upstream:api-router.go:203 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/subscription/admin/users/{id}/subscriptions` | 待办 | upstream:api-router.go:200 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/admin/users/{id}/subscriptions` | 待办 | upstream:api-router.go:201 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/admin/users/{id}/subscriptions/reset` | 待办 | upstream:api-router.go:202 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/creem/pay` | 待办 | upstream:api-router.go:186 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/epay/pay` | 待办 | upstream:api-router.go:184 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/stripe/pay` | 待办 | upstream:api-router.go:185 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/subscription/waffo-pancake/pay` | 待办 | upstream:api-router.go:187 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | DELETE | `/api/user/access_tokens/legacy` | 待办 | upstream:api-router.go:113 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/user/aff` | 待办 | upstream:api-router.go:121 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/auth/logout` | 待办 | upstream:api-router.go:78 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/auth/refresh` | 待办 | upstream:api-router.go:77 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/user/login/encryption-key` | 待办 | upstream:api-router.go:80 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/login/passkey/begin` | 待办 | upstream:api-router.go:84 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/login/passkey/finish` | 待办 | upstream:api-router.go:85 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/login/verify` | 待办 | upstream:api-router.go:83 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/user/oauth/bindings` | 待办 | upstream:api-router.go:149 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | DELETE | `/api/user/oauth/bindings/{provider_id}` | 待办 | upstream:api-router.go:150 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/passkey/login/begin` | 待办 | upstream:api-router.go:86 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/passkey/login/finish` | 待办 | upstream:api-router.go:87 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/passkey/register/begin` | 待办 | upstream:api-router.go:116 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/passkey/register/finish` | 待办 | upstream:api-router.go:117 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/passkey/verify/begin` | 待办 | upstream:api-router.go:118 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/user/passkey/verify/finish` | 待办 | upstream:api-router.go:119 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/user/self/groups` | 待办 | upstream:api-router.go:99 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | PUT | `/api/user/setting` | 待办 | upstream:api-router.go:135 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | DELETE | `/api/user/{id}/bindings/{binding_type}` | 待办 | upstream:api-router.go:162 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/user/{id}/oauth/bindings` | 待办 | upstream:api-router.go:160 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | DELETE | `/api/user/{id}/oauth/bindings/{provider_id}` | 待办 | upstream:api-router.go:161 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/vendors/operations` | 待办 | upstream:api-router.go:403 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/api/vendors/operations/preview` | 待办 | upstream:api-router.go:402 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/vendors/search` | 待办 | upstream:api-router.go:405 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | DELETE | `/api/vendors/{id}` | 待办 | upstream:api-router.go:409 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | GET | `/api/vendors/{id}` | 待办 | upstream:api-router.go:406 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P0 | POST | `/v1/images/variations` | 上游已废弃 | upstream:relay-router.go:169 | local:src/index.js:5427 | 上游注册到 RelayNotImplemented；本地实现可选，不算缺失 |
| P0 | DELETE | `/v1/models/{model}` | 上游已废弃 | upstream:relay-router.go:179 | local:src/model_endpoint.js:26 | 上游注册到 RelayNotImplemented；本地实现可选，不算缺失 |
| P1 | GET | `/api/custom-oauth-provider` | 待办 | upstream:api-router.go:241 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/custom-oauth-provider` | 待办 | upstream:api-router.go:243 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/custom-oauth-provider/discovery` | 待办 | upstream:api-router.go:240 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | DELETE | `/api/custom-oauth-provider/{id}` | 待办 | upstream:api-router.go:245 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/custom-oauth-provider/{id}` | 待办 | upstream:api-router.go:242 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | PUT | `/api/custom-oauth-provider/{id}` | 待办 | upstream:api-router.go:244 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/data/flow` | 待办 | upstream:api-router.go:366 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/data/flow/self` | 待办 | upstream:api-router.go:367 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/data/self` | 待办 | upstream:api-router.go:365 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/data/users` | 待办 | upstream:api-router.go:364 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/oauth/email/bind` | 待办 | upstream:api-router.go:53 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/oauth/email/bind/resend` | 待办 | upstream:api-router.go:52 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/oauth/email/bind/start` | 待办 | upstream:api-router.go:51 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/oauth/telegram/bind/start` | 待办 | upstream:api-router.go:58 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/oauth/telegram/bind/{flow_token}` | 待办 | upstream:api-router.go:59 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/oauth/telegram/login` | 待办 | upstream:api-router.go:57 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/oauth/wechat` | 待办 | upstream:api-router.go:55 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/oauth/wechat/bind` | 待办 | upstream:api-router.go:56 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/oauth/{provider}` | 待办 | upstream:api-router.go:61 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | DELETE | `/api/option/channel_affinity_cache` | 待办 | upstream:api-router.go:227 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/option/channel_affinity_cache` | 待办 | upstream:api-router.go:226 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/option/model_pricing` | 待办 | upstream:api-router.go:220 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | PATCH | `/api/option/model_pricing` | 待办 | upstream:api-router.go:222 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/option/model_pricing/convert` | 待办 | upstream:api-router.go:223 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/option/model_pricing/issues` | 待办 | upstream:api-router.go:221 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/option/model_pricing/preview` | 待办 | upstream:api-router.go:224 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/option/request_policy` | 待办 | upstream:api-router.go:216 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | PATCH | `/api/option/request_policy` | 待办 | upstream:api-router.go:217 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/option/rest_model_ratio` | 待办 | upstream:api-router.go:228 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/plugin/task/runtime/status` | 待办 | upstream:api-router.go:269 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/plugin/task/{key}` | 待办 | upstream:api-router.go:272 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/plugin/task/{key}/activate` | 待办 | upstream:api-router.go:275 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/plugin/task/{key}/dryrun` | 待办 | upstream:api-router.go:277 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/plugin/task/{key}/icon` | 待办 | upstream:api-router.go:273 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/plugin/task/{key}/status` | 待办 | upstream:api-router.go:276 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/plugin/task/{key}/versions` | 待办 | upstream:api-router.go:274 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | DELETE | `/api/plugin/task/{key}/versions/{version}` | 待办 | upstream:api-router.go:278 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | DELETE | `/api/prefill_group/{id}` | 待办 | upstream:api-router.go:385 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | GET | `/api/ratio_sync/channels` | 待办 | upstream:api-router.go:260 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | POST | `/api/ratio_sync/fetch` | 待办 | upstream:api-router.go:261 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P1 | DELETE | `/api/system-info/instances/{node_name}` | 待办 | upstream:api-router.go:358 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P2 | GET | `/v1/files` | 上游已废弃 | upstream:relay-router.go:170 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P2 | POST | `/v1/files` | 上游已废弃 | upstream:relay-router.go:171 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P2 | DELETE | `/v1/files/{id}` | 上游已废弃 | upstream:relay-router.go:172 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P2 | GET | `/v1/files/{id}/content` | 上游已废弃 | upstream:relay-router.go:173 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P2 | GET | `/v1/fine-tunes` | 上游已废弃 | upstream:relay-router.go:175 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P2 | POST | `/v1/fine-tunes` | 上游已废弃 | upstream:relay-router.go:174 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P2 | GET | `/v1/fine-tunes/{id}` | 上游已废弃 | upstream:relay-router.go:176 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P2 | POST | `/v1/fine-tunes/{id}/cancel` | 上游已废弃 | upstream:relay-router.go:177 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |
| P2 | GET | `/v1/fine-tunes/{id}/events` | 上游已废弃 | upstream:relay-router.go:178 | — | 上游有 / 本地无（含已写未接线模块：不计入已实现） |

## 本地有 / 上游缺

| 优先级 | 方法 | 路径 | 状态 | 上游证据 | 本地证据 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| P0 | DELETE | `/api/channel` | 本地独有 | — | local:src/auth/authz_guard.js:10;local:src/index.js:446 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/batch` | 本地独有 | — | local:src/index.js:2249 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/batch/tag` | 本地独有 | — | local:src/index.js:2300 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/channel/default_base_urls` | 本地独有 | — | local:src/index.js:2150 | 本地有 / 上游静态注册无 |
| P0 | DELETE | `/api/channel/disabled` | 本地独有 | — | local:src/index.js:2240 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/fix` | 本地独有 | — | local:src/index.js:2261 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/channel/models` | 本地独有 | — | local:src/index.js:2133 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/channel/models_enabled` | 本地独有 | — | local:src/index.js:2142 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/channel/multi_key/manage` | 本地独有 | — | local:src/index.js:2622 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/channel/ollama/pull` | 本地独有 | — | local:src/index.js:2532 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/channel/ollama/version/{*}` | 本地独有 | — | local:src/index.js:2561 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/channel/ops` | 本地独有 | — | local:src/index.js:2115 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/channel/priority/order` | 本地独有 | — | local:src/index.js:2083 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/priority/reorder` | 本地独有 | — | local:src/index.js:2094 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/search` | 本地独有 | — | local:src/index.js:2314;local:src/index.js:2325 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/status/batch` | 本地独有 | — | local:src/index.js:2340 | 本地有 / 上游静态注册无 |
| P0 | PUT | `/api/channel/tag` | 本地独有 | — | local:src/index.js:2286 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/tag/disabled` | 本地独有 | — | local:src/index.js:2271;local:src/index.js:2275 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/tag/enabled` | 本地独有 | — | local:src/index.js:2271 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/channel/tag/models` | 本地独有 | — | local:src/index.js:2158 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/channel/test` | 本地独有 | — | local:src/index.js:2357 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/channel/test/{*}` | 本地独有 | — | local:src/index.js:2357 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/channel/update_balance/task/{*}` | 本地独有 | — | local:src/index.js:2169 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/upstream_updates/apply` | 本地独有 | — | local:src/index.js:2214 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/upstream_updates/apply_all` | 本地独有 | — | local:src/index.js:2229 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/upstream_updates/detect` | 本地独有 | — | local:src/index.js:2186 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/channel/upstream_updates/detect_all` | 本地独有 | — | local:src/index.js:2202 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/channel/{*}/codex/refresh` | 本地独有 | — | local:src/index.js:2517 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/channel/{*}/plugin_credentials` | 本地独有 | — | local:src/index.js:2603 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/channel/{*}/vllm/status` | 本地独有 | — | local:src/index.js:2584 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/subscription` | 本地独有 | — | local:src/billing/index.js:1095 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/subscription/admin` | 本地独有 | — | local:src/billing/activation.js:55;local:src/billing/index.js:149;local:src/index.js:354 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/subscription/invoices` | 本地独有 | — | local:src/billing/index.js:147;local:src/billing/index.js:1085 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/subscription/invoices/{*}` | 本地独有 | — | local:src/billing/index.js:1087 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/subscription/orders` | 本地独有 | — | local:src/billing/index.js:1078 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/user/auth/invalidate` | 本地独有 | — | local:src/index.js:1297 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/user/critical-audit` | 本地独有 | — | local:src/index.js:1209 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/user/fields` | 本地独有 | — | local:src/index.js:1217 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/api/user/logout` | 本地独有 | — | local:src/index.js:960 | 本地有 / 上游静态注册无 |
| P0 | GET | `/api/user/query` | 本地独有 | — | local:src/index.js:1199 | 本地有 / 上游静态注册无 |
| P0 | POST | `/api/waffo-pancake/webhook` | 本地独有 | — | local:src/billing/activation.js:56;local:src/billing/index.js:146;local:src/billing/index.js:932 | 本地有 / 上游静态注册无 |
| P0 | ALL | `/v1beta/models/[^/:]+\:predictLongRunning` | 本地独有 | — | local:src/tasks/routes_gap003.js:527 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/audit` | 本地独有 | — | local:src/index.js:445 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/cron-tasks` | 本地独有 | — | local:src/index.js:472 | 本地有 / 上游静态注册无 |
| P1 | POST | `/api/cron-tasks/disable` | 本地独有 | — | local:src/index.js:4682;local:src/index.js:4691 | 本地有 / 上游静态注册无 |
| P1 | POST | `/api/cron-tasks/enable` | 本地独有 | — | local:src/index.js:4682;local:src/index.js:4691 | 本地有 / 上游静态注册无 |
| P1 | GET | `/api/cron-tasks/list` | 本地独有 | — | local:src/index.js:4663 | 本地有 / 上游静态注册无 |
| P1 | POST | `/api/cron-tasks/run` | 本地独有 | — | local:src/index.js:4682 | 本地有 / 上游静态注册无 |
| P1 | GET | `/api/cron-tasks/runs` | 本地独有 | — | local:src/index.js:4668 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/cron-tasks/{*}` | 本地独有 | — | local:src/index.js:4662 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/group/ratio` | 本地独有 | — | local:src/index.js:3563 | 本地有 / 上游静态注册无 |
| P1 | POST | `/api/log/cleanup` | 本地独有 | — | local:src/index.js:3138 | 本地有 / 上游静态注册无 |
| P1 | GET | `/api/log/cleanup/preview` | 本地独有 | — | local:src/index.js:3129 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/oauth` | 本地独有 | — | local:src/index.js:477 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/oauth/github` | 本地独有 | — | local:src/index.js:3358 | 本地有 / 上游静态注册无 |
| P1 | GET,POST,PUT | `/api/option/payment_config` | 本地独有 | — | local:src/billing/index.js:81;local:src/billing/index.js:1112;local:src/billing/index.js:1124 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/option/waffo-pancake` | 本地独有 | — | local:src/billing/index.js:116 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/option/waffo-pancake/{*}` | 本地独有 | — | local:src/billing/index.js:1133 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/performance` | 本地独有 | — | local:src/index.js:476 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/performance/{*}` | 本地独有 | — | local:src/index.js:4815 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/plugin` | 本地独有 | — | local:src/index.js:403 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/plugin/marketplace` | 本地独有 | — | local:src/index.js:4162 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/plugin/sources` | 本地独有 | — | local:src/index.js:4180 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/plugin/task/marketplace` | 本地独有 | — | local:src/index.js:4162 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/pricing/sync` | 本地独有 | — | local:src/index.js:482 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/ratio_sync` | 本地独有 | — | local:src/index.js:457 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/request_plugin` | 本地独有 | — | local:src/index.js:404 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/system-info` | 本地独有 | — | local:src/index.js:475 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/system-info/{*}` | 本地独有 | — | local:src/index.js:4779 | 本地有 / 上游静态注册无 |
| P1 | ALL | `/api/system-task` | 本地独有 | — | local:src/index.js:474 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api.json` | 本地独有 | — | local:src/pricing_sync.js:103;local:src/ratio_sync_gap037.js:206 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api/__runtime_info` | 本地独有 | — | local:src/billing/index.js:926 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api/auto-groups` | 本地独有 | — | local:src/index.js:451 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api/auto-groups/config` | 本地独有 | — | local:src/index.js:3613 | 本地有 / 上游静态注册无 |
| P2 | GET | `/api/auto-groups/resolve` | 本地独有 | — | local:src/index.js:3664 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api/auto-groups/token/{*}` | 本地独有 | — | local:src/index.js:3635 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api/config` | 本地独有 | — | local:src/index.js:383 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api/internal/maintenance` | 本地独有 | — | local:src/billing/index.js:944 | 本地有 / 上游静态注册无 |
| P2 | POST | `/api/redemption/status` | 本地独有 | — | local:src/index.js:2697 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api/redemption/usage` | 本地独有 | — | local:src/index.js:2480 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api/redemption/usage/reset-credits` | 本地独有 | — | local:src/index.js:2480 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/api/task_plugin_options` | 本地独有 | — | local:src/index.js:404 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/config` | 本地独有 | — | local:src/index.js:383 | 本地有 / 上游静态注册无 |
| P2 | ALL | `/v1/tasks` | 本地独有 | — | local:src/tasks/veo.js:294 | 本地有 / 上游静态注册无 |
| P2 | POST | `/v1/videos` | 本地独有 | — | local:src/tasks/routes_gap003.js:513;local:src/tasks/routes.js:41 | 本地有 / 上游静态注册无 |
| P2 | GET | `/v1/videos/{video_id}` | 本地独有 | — | local:src/tasks/routes.js:41 | 本地有 / 上游静态注册无 |
| P2 | GET | `/v1/videos/{video_id}/content` | 本地独有 | — | local:src/tasks/routes.js:41 | 本地有 / 上游静态注册无 |

## 方法不一致

| 优先级 | 方法 | 路径 | 状态 | 上游证据 | 本地证据 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| P0 | POST | `/api/models` | 待办 | upstream:api-router.go:422 | local:src/index.js:461;local:src/model_admin_route.js:33 | 上游 POST vs 本地 GET |
| P0 | PUT | `/api/models` | 待办 | upstream:api-router.go:423 | local:src/index.js:461;local:src/model_admin_route.js:33 | 上游 PUT vs 本地 GET |
| P0 | GET | `/api/token` | 待办 | upstream:api-router.go:296 | local:src/index.js:426;local:src/index.js:2877 | 上游 GET vs 本地 PATCH,PUT |
| P0 | POST | `/api/token` | 待办 | upstream:api-router.go:301 | local:src/index.js:426;local:src/index.js:2877 | 上游 POST vs 本地 PATCH,PUT |

## 路径参数形式不一致

| 优先级 | 方法 | 路径 | 状态 | 上游证据 | 本地证据 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| — | — | — | — | — | — | 无 |

## 手工对照表（upstream-gap-queue.md §3）覆盖检查

| 方法 | 路径 | 期望 | 脚本实际 | 结果 | 备注 |
| --- | --- | --- | --- | --- | --- |
| GET | `/v1/models` | match | match | OK | §3 已实现 |
| GET | `/v1/models/:model` | match | match | OK | §3 已实现（单模型查询） |
| GET | `/v1/responses` | match | match | OK | §3 缺 → GAP-010 已实现 |
| GET | `/v1/realtime` | match | match | OK | §3 缺 → GAP-009 已实现 |
| POST | `/v1/messages` | match | match | OK | §3 已实现 |
| POST | `/v1/completions` | match | match | OK | §3 已实现 |
| POST | `/v1/edits` | match | match | OK | §3 已实现（NEXT-2 文本 edits） |
| POST | `/v1/chat/completions` | match | match | OK | §3 已实现 |
| POST | `/v1/responses/compact` | match | match | OK | §3 已实现 |
| POST | `/v1/alpha/search` | match | match | OK | §3 已实现 |
| POST | `/v1/tools/search` | match | match | OK | §3 已实现 |
| POST | `/v1/tools/fetch` | match | match | OK | §3 已实现 |
| POST | `/v1/embeddings` | match | match | OK | §3 已实现 |
| POST | `/v1/audio/speech` | match | match | OK | §3 已实现 |
| POST | `/v1/rerank` | match | match | OK | §3 已实现 |
| POST | `/v1/moderations` | match | match | OK | §3 已实现 |
| POST | `/v1/engines/:model/embeddings` | match | match | OK | §3 已实现 |
| POST | `/v1/images/generations` | match | match | OK | §3 已实现（插件认领为动态路由） |
| POST | `/v1/images/edits` | match | match | OK | §3 已实现（插件认领为动态路由） |
| POST | `/v1/files` | deprecated | upstream_only | OK | §3 上游 RelayNotImplemented |
| GET | `/v1/files` | deprecated | upstream_only | OK | §3 上游 RelayNotImplemented |
| GET | `/v1/files/:id/content` | deprecated | upstream_only | OK | §3 上游 RelayNotImplemented |
| DELETE | `/v1/files/:id` | deprecated | upstream_only | OK | §3 上游 RelayNotImplemented |
| POST | `/v1/fine-tunes` | deprecated | upstream_only | OK | §3 上游 RelayNotImplemented |
| POST | `/v1/images/variations` | deprecated | upstream_only | OK | §3 上游 RelayNotImplemented |
| POST | `/pg/chat/completions` | match | match | OK | §3 缺 → GAP-011 已实现 |
| POST | `/mj/submit/imagine` | match | match | OK | §3 缺 → GAP-004 已实现 |
| GET | `/mj/image/:id` | match | match | OK | §3 缺 → GAP-004 已实现 |
| POST | `/v1beta/models/*path` | match | match | OK | §3 本地 chat/embed/list 已实现 |
| GET | `/dashboard/billing/subscription` | match | match | OK | §3 缺 → GAP-012 已实现 |
| GET | `/v1/dashboard/billing/usage` | match | match | OK | §3 缺 → GAP-012 已实现 |
| POST | `/v1/tasks/:key` | match | match | OK | §3 记为已写未接线；现已由 routeTaskRequest 接线 |
| GET | `/v1/tasks/:key/artifacts` | match | match | OK | §3 记为已写未接线；现已由 routeTaskRequest 接线 |
| POST | `/v1/video/generations` | match | match | OK | §3 记为已写未接线；现已由 routeTaskRequest 接线 |
| POST | `/v1/videos/:video_id/remix` | match | match | OK | §3 记为已写未接线；现已由 routeTaskRequest 接线 |

期望 `match` 但脚本给出差异（或反之）时，`结果` 列为 `CHECK`，需要人工复核手工表是否已过时或路由是否回归。
