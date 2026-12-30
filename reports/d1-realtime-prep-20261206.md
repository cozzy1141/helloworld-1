# newapi · D1 实时面解堵准备（分支-only）· 2026-12-06

- 任务：D1 行级 / realtime 项 `BLOCKED-REALTIME`（MCP 工具边界）的解堵准备；只做**可离线验证面**与**真需 `UPSTREAM_API_KEY` 的最小清单**，不做真实环境核查、不冒充已验。
- 显式远端：`https://github.com/stickland1101/newapi.git`（Gate0 用 `git ls-remote` 回读；**未从任何租约文件推断远端**）。
- 活动主线（基线）：`migration/colab-20261126` @ `aceacd72eeb6a07f4eb25011c3899b437a5a6985`。
- 工作分支：`prep/newapi-d1-realtime-20261206`（基于上述基线新建；合入前远端不存在同名分支）。
- 范围：只写本分支。未合入主线、未部署、未请求生产 D1 / 真实 OAuth provider / 真实 relay 上游；未写任何密钥。
- 终稿标记：见文末 `NEWAPI-D1-PREP-DONE`。

## 0. Gate0（先做，失败即 BLOCKED）

状态：**PASS**。

| 项 | 实测 | 结果 |
|---|---|---|
| 显式远端可达 | `git ls-remote https://github.com/stickland1101/newapi.git refs/heads/migration/colab-20261126 refs/heads/main` | rc=0；`migration/colab-20261126`=`aceacd7…`，`main`=`5ede693…`（`main` 是旧快照，本线活动主线取前者） |
| 基线与任务背景一致 | 重审计报告头 `aceacd7`、GAP-033 切片1合入报告主头 `f310006` 的下一笔即 `aceacd7` | 一致 |
| 分支不存在（新建） | `ls-remote ... refs/heads/prep/newapi-d1-realtime-20261206` | 无输出（不存在），本地新建 |
| 取仓方式 | 显式 URL 克隆；`--filter=blob:none` + cone sparse（`reports src tests scripts public tools`）；未用 lease 文件推断远端 | 符合 |
| 凭据处理 | 仅使用环境已有 git 凭据完成只读回读；未 `cat` 凭据文件、未输出凭据值、未写 `.dev.vars` | 符合 |
| 入仓凭据扫描 | `node tools/scan-credentials.mjs --quiet` | rc=0（树内零真凭据形态；测试内仅 dummy 字面量） |
| 工作区 | 改动仅本报告 + 新测试/脚本/清单 + `package.json` 两条 script；无 `src/**` 改动 | 符合 |

> 基线选择说明：初始克隆默认落在旧 `main`；Gate0 对照本线重审计/合入报告后改用活动主线 `migration/colab-20261126`（`aceacd7`），并在该头上重建 `prep/newapi-d1-realtime-20261206`。未沿用旧 `main` 作为基线。

## 1. 被解堵的项与口径

M7（GAP-033 切片1合入报告）与重审计 `NEXT-7 / B-REALTIME` 的未验面：

1. 远程/生产 D1：`authz_proof_nonces` 行级单次消费、条件 `DELETE` 的 `meta.changes`、剩余登录方式计数 SQL、provider `enabled` JOIN、审计行；
2. 真实 OAuth provider：授权 / token / userinfo 交换、回调、真实通知投递；
3. `/v1/realtime`：真实上游 WebSocket 握手、真实事件/用量、以及 workerd 的 `response.webSocket` 路径。

本刀只回答：**哪些能离线钉死、哪些必须 live、live 中哪些真需 `UPSTREAM_API_KEY`、哪些其实是别的凭据**。

## 2. 离线可验证面（本分支新增）

### 2.1 新增资产

| 文件 | 作用 |
|---|---|
| `tests/test_d1_rowlevel_contract.mjs` | D1 行级契约：nonce 单次消费/重放/并发/过期/绑定失败不烧行；条件 DELETE `meta.changes`；剩余登录方式矩阵（password / builtin id / passkey / enabled JOIN / disabled provider）；admin 审计行 |
| `tests/test_oauth_provider_contract.mjs` | 真实 Worker OAuth 客户端 ↔ loopback mock provider：state URL、code 换 token、userinfo、find-or-create / bind、`auth_style=2` Basic、disabled provider、token 失败、state 不匹配 |
| `tests/test_realtime_upstream_contract.mjs` | `/v1/realtime` 上游线契约：OpenAI/Azure URL、Bearer/`OpenAI-Beta`/子协议、`session.update` 首帧定 model、双向事件透传、`response.done` 计费、settle-once、握手 401 映射、畸形帧 |
| `tests/mocks/oauth_provider.mjs` | 仅 `node:http` 的 loopback OAuth provider mock；记录每个请求；不读 env、不含真凭据 |
| `tests/mocks/realtime_upstream.mjs` | 可复用 mock realtime 上游 socket + `REALTIME_UPSTREAM_CONTRACT` 常量 |
| `scripts/d1-realtime-offline-gate.mjs` | 离线门禁 runner（6 套件；可选 `--json` / `--out`） |
| `scripts/d1-realtime-live-checklist.mjs` | live 清单读取器：只检查 env **是否存在**，从不打印值、不发网络请求 |
| `reports/d1-realtime-true-key-checklist.json` | 最小真 key 清单 + 非 key live 项 + 离线缺口（供脚本/机器读取） |

`package.json` 只新增两条独立 script（不改 `test:unit` 链，不改变 154 段链位）：

```
npm run test:d1-realtime-offline
npm run checklist:d1-realtime-live
```

### 2.2 M7 面 → 离线证据 → 仍余 live

| M7 面 | 离线能证什么 | 证据（suite#case） | 仍需 live / 备注 |
|---|---|---|---|
| `authz_proof_nonces` 行级单次消费 | 发行恰一行；消费即 `DELETE ... RETURNING`；重放 `SECURITY_PROOF_CONSUMED`；两路并发恰一胜；绑定/scope/context 失败**不**烧行；过期与 cleanup 计数 | D1-rowlevel A1–A5 | 生产 D1 多连接并发、重试、部署 schema → LIVE-D1-1 |
| 条件 `DELETE` 的 `meta.changes` | 首次 changes=1、再次 0；证据在验证后被抢删 → 409 且 proof 已烧 | D1-rowlevel B1/B2；E1 源码谓词 | 部署 D1 的 `meta.changes` 行为 → LIVE-D1-2 |
| 剩余登录方式计数 SQL | password / builtin OAuth id / passkey / 另一 `enabled=1` binding 均可放行；`enabled=0` 不放行 | D1-rowlevel C1–C3 | 部署 schema/数据 → LIVE-D1-2 |
| provider `enabled` JOIN | disabled provider 被 JOIN 过滤；置 enabled 后同一操作放行 | D1-rowlevel C1/C2；E1 | 同上 |
| 审计行 | admin 清除自定义 binding 写 1 行 `user.binding_clear`，detail 仅 `binding_type/provider_id/username`，无 secret/subject；空操作不写 | D1-rowlevel D1/D2 | 部署 `admin_audit` → LIVE-D1-2 |
| 真实 OAuth 三方交换 | 我方 state/token/userinfo 请求形状、Basic vs form、find-or-create/bind、disabled/state 错误处理 | OAuth-wire 7 例 | 真 provider 的同意页/redirect/scope/token 轮换 → LIVE-OAUTH-1（**不是** `UPSTREAM_API_KEY`） |
| `/v1/realtime` relay | 上游 URL/auth/beta/子协议、事件映射、双向透传、计费/结算、401 映射、畸形帧 | Realtime-wire 8 例 + Realtime-existing 23 例 | 真 provider 接受 key/model → KEY-RT-1/2；workerd `response.webSocket` 路径 → OG-2（无需 key） |
| 通知投递 | 只能断言现有 `notification_warning:false` 字段 | OAuth-existing 10 例（字段级） | 真实投递 → LIVE-NOTIFY-1（通知凭据，**不是** `UPSTREAM_API_KEY`） |

### 2.3 离线门禁实测

```
$ node scripts/d1-realtime-offline-gate.mjs
D1 realtime offline gate
  PASS D1-rowlevel            0   7251ms  D1 row-level contract: 13 passed, 0 failed
  PASS OAuth-wire             0   6054ms  OAuth provider wire contract: 7 passed, 0 failed
  PASS Realtime-wire          0   1140ms  Realtime upstream wire contract: 8 passed, 0 failed
  PASS Realtime-existing      0   2251ms  GAP-009 unit suite: 23 passed, 0 failed
  PASS OAuth-existing         0   5773ms  10 passed, 0 failed
  PASS Proof-existing         0   1276ms  passkey_flow: 21 passed, 0 failed

6/6 suites passed — offline verdict PASS
```

合计 **82** 个离线断言（13+7+8+23+10+21）全绿；仅 loopback OAuth 流量，无外部网络、无真实 D1、无真实 key。

## 3. 真需 `UPSTREAM_API_KEY` 的最小清单

只有两项。清单同时落到 `reports/d1-realtime-true-key-checklist.json`，`scripts/d1-realtime-live-checklist.mjs` 只按**变量名**检查。

| ID | 要证什么 | 为什么 mock 不够 | 最小动作 | 验收 |
|---|---|---|---|---|
| **KEY-RT-1** | 真实上游接受 realtime 握手并返回 `session.created` | mock 永远接受 Bearer；只有真 provider 知道 key 对该账号/model 是否有效，以及 `OpenAI-Beta`/子协议组合是否被接受 | 在已部署或本地 workerd Worker 上，用一个真实 channel：`GET /v1/realtime?model=<真实可用模型>` + `Upgrade: websocket`，收到一帧 `session.created` 后 close 1000；**不**发 `response.create` | 101 + 真实 socket；有效 `session.created`；无 `upstream_http_401/403/404`；双端清理、registry 归零 |
| **KEY-RT-2** | 真实 `response.done` usage → 本地 quota / consume log | mock 的 usage 是编造的；真实 token 明细/数值只能由真 provider 返回 | 同一 channel 发一次短文本响应（能关音频就关），收到 `response.done` 后 close；只记录 request id、token 数、quota、log id | usage 字段无损解析；`computeQuota` 收到 prompt/completion；恰好一次 settle；无 double settle/release；total=input+output |

命令形态（**值只在 shell/CI 密钥存储中，绝不入仓/入报告/入聊天**）：

```
# 1) 离线门禁必须先 PASS
npm run test:d1-realtime-offline

# 2) 只检查变量是否存在（不打印值）
node scripts/d1-realtime-live-checklist.mjs --require-key

# 3) KEY-RT-1/2 的 live 探针/记录在具备 UPSTREAM_API_KEY 的环境另行执行
#    UPSTREAM_API_KEY=<由运行环境注入>
#    UPSTREAM_BASE_URL=<可选；否则用 channel.base_url>
#    UPSTREAM_REALTIME_MODEL=<真实可用 realtime 模型>
```

> `--require-key` 在无 key 时 rc=1；设置后 rc=0。本次未设置真实 key，故两项均为 `BLOCKED`，未做任何 live 调用。

## 4. 不属于 `UPSTREAM_API_KEY` 的 live 项（不要混账）

| ID | 需要的凭据/环境 | 为什么离线不够 |
|---|---|---|
| LIVE-D1-1 | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | 生产 D1 的多连接并发/重试；离线是单连接 `node:sqlite` |
| LIVE-D1-2 | 同上 | 部署 schema、`meta.changes` 实际行为、禁用 provider 的真实数据、`admin_audit` 表 |
| LIVE-OAUTH-1 | 具体 provider 的 `*_CLIENT_ID` / `*_CLIENT_SECRET` + 已登记 redirect URI | loopback mock 证我方请求/解析契约，不证真 provider 的同意页、scope、token 轮换、userinfo 差异 |
| LIVE-NOTIFY-1 | 通知/邮件 provider 凭据 | 当前切片只返回 `notification_warning:false`，离线只能断言字段；真实投递未实现/未验证 |
| KEY-RT-3（可选，不计入最小集） | `UPSTREAM_API_KEY` + `UPSTREAM_API_KEY_2` | 多 key 轮换/自动禁用/故障转移；只有发布声明“realtime 多 key 已验”时才需要 |

## 5. 离线缺口（不靠 key 解决，登记不冒充）

| ID | 缺口 | 关闭方式 |
|---|---|---|
| OG-1 | `node:sqlite` 单连接，未模拟 D1 多连接竞争 | LIVE-D1-1 或 wrangler/workerd 本地 D1 e2e |
| OG-2 | Node `fetch` 无 `response.webSocket`，离线 suite 注入 `connectUpstream`，未真正执行 `defaultConnectUpstream` 的 101 分支 | `wrangler dev`（workerd）+ 本地 mock WebSocket 上游；**不需要真 key** |
| OG-3 | OAuth mock 不能复现真 provider 的同意页/scope/token 轮换/限流 | LIVE-OAUTH-1 |

## 6. 结论与边界

- 本次是 **prep**：离线面已固定为可重复门禁（6 套件/82 断言），最小真 key 面收敛为 **KEY-RT-1、KEY-RT-2** 两项；D1 生产并发、真 OAuth、通知投递均为**其他凭据面**，不再笼统归为 “缺 `UPSTREAM_API_KEY`”。
- **未做**：任何真实上游/真实 OAuth/生产 D1 调用；未部署；未合入主线；未设置或读取真实 key。
- **未验仍不冒充**：M7 的实时面仍为 `BLOCKED-REALTIME`；本刀只把“可离线证”的部分证掉，把“必须 live 且真需 key”的部分缩到两项。
- 改动范围：`tests/**`（3 个新 suite + 2 个 mock）、`scripts/**`（2 个新脚本）、`reports/**`（本报告 + 清单）、`package.json`（2 条 script）。零 `src/**` 生产代码改动。
- 回滚：删除本分支即可；主线与生产均未被触碰。

NEWAPI-D1-PREP-DONE
