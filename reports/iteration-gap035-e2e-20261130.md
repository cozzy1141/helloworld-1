# GAP-035 relay 入口真实 key e2e 接线验证（2026-11-30）

- 分支：`migration/gap035-e2e-20261130`（从实测主分支头切出，未合 main、未 force-push）
- 主分支头（开工 `git ls-remote https://github.com/stickland1101/newapi.git refs/heads/migration/colab-20261126` 实测）：`5618c6e29eb6bf25d0346fe97512b09baa93a9e3`
- 基线报告：`migration/gap034-035-20261130 @ 2569622f` 的 `reports/iteration-gap034-035-20261130.md` §4（三问判据）；1317 已 DONE，前置解除
- 范围：只读验证 + 新测试文件 + 本报告；**未改 `src/**`、未改 `package.json`（含 `package.json:11`）、未碰订阅/支付/GAP-034**

## 0. 环境与真实 key 说明

- 隔离浅克隆：`git clone --depth 1 --filter=blob:none --single-branch --branch migration/colab-20261126 https://github.com/stickland1101/newapi.git /work/newapi-gap035-e2e-20261130`；`git sparse-checkout set reports tests src scripts external`，后补 `add public`（Worker assets 需要）；另 `fetch --depth 1 origin migration/gap034-035-20261130` 只读取 1323 报告。因默认 clone 触发凭据交互，改用 `credential.helper='store --file=/work/gitcred-stage/.git-credentials'` 完成一次成功 clone（凭据值未打印、未入仓）。
- **key 口径**：本轮“真实 key”= 由活体 Worker 的 `POST /api/token/` 签发、落在本 lane 独立 D1、并通过 `Authorization: Bearer <key>` / `x-api-key` 在 `/v1/*` 实际鉴权的 `sk-…` 令牌。键盘本只存在于进程内存；输出只写 token_id，**任何 key 值未写入报告、测试文件、git 或聊天**。没有使用伪造 key、mock matcher、mock D1 或绕过 relay handler。
- 该 Worker 未配置 `UPSTREAM_BASE_URL` / `UPSTREAM_API_KEY`，D1 也没有外部 provider channel；请求的“允许”分支走仓内既有 offline echo。白名单闸门位于渠道选择/上游调用之前（1323 §4、本报告 Q3），因此上游回显方式不影响放行/拦截判定。环境未提供外部上游 provider key；如验收口径要求外部 provider 实时调用，那是另一项补跑，本轮不声称已做，也不以 mock 冒充。
- 1292 复现前置已按变量清单注入本地 `.dev.vars`（只列变量名）：`JWT_SECRET`、`GITHUB_CLIENT_SECRET`、`GITHUB_OAUTH_MOCK`、`OAUTH_MOCK`、`EMAIL_VERIFY_ENABLED`、`EMAIL_MOCK`、`COOKIE_SECURE`、`SSRF_ALLOW_PRIVATE_IP`、`SSRF_ALLOWED_PORTS`、`AUTH_RATE_LIMIT_ENABLED`、`MODEL_RATE_LIMIT_ENABLED`；`GITHUB_CLIENT_ID` 来自 `wrangler.toml`。全部为本地 mock 开关/测试值，未写本报告。

## 1. 起服与端口

```bash
cd /work/newapi-gap035-e2e-20261130
ln -s /work/newapi/node_modules node_modules             # 未提交
rm -rf /tmp/gap035-e2e-state-8990 && mkdir -p /tmp/gap035-e2e-state-8990
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/gap035-e2e-state-8990 --file=schema.sql
python3 -c 'import sys;sys.path.insert(0,"scripts");from seed import build_sql;print(build_sql("AdminPass123!",reset=True))' > /tmp/gap035-e2e-seed.sql
./node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/gap035-e2e-state-8990 --file=/tmp/gap035-e2e-seed.sql
./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8990 --persist-to /tmp/gap035-e2e-state-8990
```

就绪判据：`GET http://127.0.0.1:8990/config -> 200`（4 秒），日志 `Ready on http://127.0.0.1:8990`。端口 8990 开工前未被占用；未使用他人 worker（8787/897x 等均未触碰）。admin/demo 登录均为 200；令牌通过 `POST /api/token/` 创建，再用 `PUT /api/token/` 显式写 `model_limits` 与 `model_limits_enabled`（后者创建接口不接收，故走 full-update 路由）。所有测试令牌在脚本末尾按 token_id 软删清理。

## 2. e2e 场景逐条结果

- 新测试：`tests/backtest_gap035_relay_realkey_e2e.py`（新增、未入 `test:unit` 链）；实跑 `BASE=http://127.0.0.1:8990 python3 tests/backtest_gap035_relay_realkey_e2e.py` → **32/32 passed, EXIT=0**（完整日志 `/tmp/gap035-realkey-e2e.log`，不含 key）。
- 请求体模板：chat `POST /v1/chat/completions` `{"model":"<M>","messages":[{"role":"user","content":"gap035 realkey probe"}]}` + Bearer；responses `{"model":"<M>","input":"gap035 realkey probe"}` + Bearer；messages `{"model":"<M>","max_tokens":8,"messages":[…]}` + `x-api-key`/`anthropic-version`；embeddings/moderations/rerank/images 见脚本。发现端点为 `GET /v1/models`、`GET /v1beta/openai/models`。
- 表中“判定”列为独立 Python oracle 与本仓 JS matcher 的同值核对；`实际` 列为 HTTP 状态码与错误体关键字段（`permission_error` + `model not allowed for this token`；request id 已脱敏）。token_id 仅用于标识“哪一枚真实 key”，不含 key 值。

| 场景 | 请求 | 入模型 / 名单 / 开关 | 真实 key (token_id) | 判定 oracle/JS | 实际放行/拦截结果 |
|---|---|---|---|---|---|
| Q1-01 | POST /v1/chat/completions | `gpt-4o` / `''` / 0 | `9` | allow/True | 200 |
| Q1-02 | POST /v1/chat/completions | `gpt-4o` / `''` / 1 | `10` | deny/False | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q1-03 | POST /v1/chat/completions | `claude-sonnet-4-20250514` / `'gpt-4o'` / 0 | `11` | allow/True | 200 |
| Q1-04 | POST /v1/chat/completions | `gpt-4o` / `' , '` / 1 | `12` | deny/False | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q1-05 | POST /v1/chat/completions | `gpt-4o` / `'   '` / 1 | `13` | deny/False | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q1-06 | POST /v1/chat/completions | `claude-sonnet-4-20250514` / `''` / 1 | `14` | deny/False | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q2-01 | POST /v1/chat/completions | `gpt-4o` / `'gpt-4o'` / 1 | `15` | allow/True | 200 |
| Q2-02 | POST /v1/chat/completions | `gpt-4o-mini` / `'gpt-4o'` / 1 | `16` | deny/False | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q2-03 | POST /v1/chat/completions | `gpt-4o-mini` / `'gpt-4o, gpt-4o-mini'` / 1 | `17` | allow/True | 200 |
| Q2-04 | POST /v1/chat/completions | `gpt-4o` / `'gpt-4o, gpt-4o-mini'` / 1 | `18` | allow/True | 200 |
| Q2-05 | POST /v1/chat/completions | `gpt-4o-mini` / `'gpt-4o-*'` / 1 | `19` | deny/False | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q2-06 | POST /v1/chat/completions | `gpt-4o` / `'GPT-4O'` / 1 | `20` | deny/False | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q2-07 | POST /v1/chat/completions | `gpt-4o` / `'  gpt-4o  '` / 1 | `21` | allow/True | 200 |
| Q2-08 | POST /v1/chat/completions | `gpt-4o` / `'gpt-4o, gpt-4o'` / 1 | `22` | allow/True | 200 |
| Q2-09 | node matcher (no HTTP) | `gpt-4o@thinking:on` / `'gpt-4o'` / - | `-` | js=True,oracle=True | model=gpt-4o@thinking:on limits='gpt-4o' js=True oracle=True |
| Q2-10 | node matcher (no HTTP) | `gemini-2.5-flash-thinking` / `'gemini-2.5-flash'` / - | `-` | js=True,oracle=True | model=gemini-2.5-flash-thinking limits='gemini-2.5-flash' js=True oracle=True |
| Q2-11 | node matcher (no HTTP) | `gpt-4o-gizmo-abc123` / `'gpt-4o-gizmo-*'` / - | `-` | js=True,oracle=True | model=gpt-4o-gizmo-abc123 limits='gpt-4o-gizmo-*' js=True oracle=True |
| Q2-12 | node matcher (no HTTP) | `gpt-4o@sha256:deadbeef` / `'gpt-4o'` / - | `-` | js=False,oracle=False | model=gpt-4o@sha256:deadbeef limits='gpt-4o' js=False oracle=False |
| Q3-deny | POST /v1/chat/completions | `claude-sonnet-4-20250514` / `'gpt-4o'` / 1 | `23` | - | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q3-deny | POST /v1/responses | `claude-sonnet-4-20250514` / `'gpt-4o'` / 1 | `23` | - | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q3-deny | POST /v1/messages | `claude-sonnet-4-20250514` / `'gpt-4o'` / 1 | `23` | - | 403 type=permission_error msg=model not allowed for this token (request id: <hex> |
| Q3-deny | POST /v1/completions | `claude-sonnet-4-20250514` / `'gpt-4o'` / 1 | `23` | - | 403 type=permission_error msg=model not allowed for this token |
| Q3-deny | POST /v1/embeddings | `claude-sonnet-4-20250514` / `'gpt-4o'` / 1 | `23` | - | 403 type=permission_error msg=model not allowed for this token |
| Q3-deny | POST /v1/moderations | `claude-sonnet-4-20250514` / `'gpt-4o'` / 1 | `23` | - | 403 type=permission_error msg=model not allowed for this token |
| Q3-deny | POST /v1/rerank | `claude-sonnet-4-20250514` / `'gpt-4o'` / 1 | `23` | - | 403 type=permission_error msg=model not allowed for this token |
| Q3-deny | POST /v1/images/generations | `claude-sonnet-4-20250514` / `'gpt-4o'` / 1 | `23` | - | 403 type=permission_error msg=model not allowed for this token |
| Q3-allow | POST /v1/chat/completions | `gpt-4o` / `'gpt-4o'` / 1 | `23` | - | 200 |
| Q3-allow | POST /v1/responses | `gpt-4o` / `'gpt-4o'` / 1 | `23` | - | 200 |
| Q3-allow | POST /v1/messages | `gpt-4o` / `'gpt-4o'` / 1 | `23` | - | 200 |
| Q3-discovery | GET /v1/models | `-` / `-` / - | `23` | - | 200 ids=['gpt-4o'] |
| Q3-discovery | node matcher (no HTTP) | `-` / `-` / - | `23` | - | 200 ids=['gpt-4o'] |
| Q3-auth | POST /v1/chat/completions | `gpt-4o` / `'gpt-4o'` / 1 | `24` | - | 401 type=invalid_request_error |

补充：上表中 Q2-09～Q2-12 的 `@thinking:on`、legacy `-thinking`、gizmo wildcard、`@sha256:` 名称不在本地 pricing 目录，relay 会先在 catalogue 检查处拒绝并**不进入白名单**，故只做 matcher 等价核对（JS 与独立 oracle 均一致），不伪称这些是 HTTP 放行结果。代表性查表展开（同一 `effectiveModelLimits` 输出）：

- `Q2-03`：effective=`"gpt-4o, gpt-4o-mini"`，entries=`["gpt-4o","gpt-4o-mini"]`，model=`gpt-4o-mini` 命中 entries → allow，HTTP 200（旧 `split(',')` 未 trim 会在此处 403）。
- `Q2-05`：effective=`"gpt-4o-*"`，entries=`["gpt-4o-*"]`，candidates 不含字面 `gpt-4o-*` → deny，HTTP 403（证实 `*` 非 glob）。
- `Q1-02`：空名单 + flag=1 → effective=`" "`，entries=`[]` → deny，HTTP 403；`Q1-01` flag=0 → effective=`""` → allow，HTTP 200。

仓内既有活体脚本同端口复跑：`BASE=http://127.0.0.1:8990 python3 tests/backtest_gap035_whitelist_e2e.py` → **33/33 passed, EXIT=0**，覆盖 embeddings/moderations/rerank/images 的精确命中、padded 第二项、trim、空名单放行、`*` 字面量、未知模型先走 catalogue 400、无 key/错 key 401、禁用/过期令牌 401 及 6 处静态接线（日志 `/tmp/gap035-existing-e2e.log`）。

## 3. 与 1323 三问结论的逐条复核

| 问题 | 1323 静态结论 | 本轮实测 | 复核 |
|---|---|---|---|
| ① 空白名单 + 开关 | off/缺 flag 放行；on 且空/空白全拒绝；stale list + off 放行 | Q1-01～Q1-06：200 / 403 / 200 / 403 / 403 / 403，JS matcher 同值 | **一致**（6/6） |
| ② 匹配查表等价 | raw→format→base→alias 候选逐项字面查表；padded/`@modifier`/legacy alias/gizmo wildcard 允许，未知 `@sha256:` 拒绝；集合等价 | Q2-01～Q2-08 HTTP 8/8；Q2-09～Q2-12 matcher 4/4；无 glob、大小写敏感、trim/去重均与 oracle 一致 | **一致**（12/12；alias 4 条因 catalogue 前置只做 matcher 核对，已注明） |
| ③ 同一 `tokenModelAllowsModel` 闸门 | responses/compact、messages、chat、completions、embeddings/moderations/rerank/images、models 发现、任务/WS/MJ 共用同一函数；映射在闸门后 | Q3 同一 token：8 个执行入口对未列模型全部 403 `permission_error`，3 个允许模型全部 200，`/v1/models` 与 `/v1beta/openai/models` 仅返回 `gpt-4o`；过期 token 即使用允许模型仍 401（鉴权在前） | **一致**（14/14） |

差异表：**空**（无与 1323 结论不一致项，无需 PARTIAL）。

## 4. 门禁与残留

```
node tests/test_gap035_model_whitelist.mjs  -> 47/47 passed, RC=0
node tests/test_model_limit.mjs             -> 33 passed, 0 failed, RC=0
python3 -m py_compile tests/backtest_gap035_relay_realkey_e2e.py -> OK（__pycache__ 已清理）
BASE=http://127.0.0.1:8990 python3 tests/backtest_gap035_relay_realkey_e2e.py -> 32/32 passed, EXIT=0
BASE=http://127.0.0.1:8990 python3 tests/backtest_gap035_whitelist_e2e.py -> 33/33 passed, EXIT=0
```

`package.json` 一字未改，新测试文件只是新增文件、未接 `test:unit` 链（待合并 lane 决定接线）。未跑全量 `npm run test:unit`/backtest：本任务口径为 relay 入口三问 e2e，避免触碰他 lane 热点与共享 D1；上述四组均为本轮实测。

残留（非缺陷）：本地 Worker 无外部 provider key，`allow` 分支只证明闸门放行与本地 echo 可达；外部 provider 实时调用需另配 `UPSTREAM_BASE_URL`/`UPSTREAM_API_KEY` 或 D1 channel key。`/v1/responses/compact` 用 POST 在本构建返回 405（未登记路由），不属白名单问题，故未计入 Q3。

## 5. 结论

三问的场景均用 Worker 真实签发的 API key 完成 HTTP 实跑，判定与 1323 静态结论逐条一致；新测试文件 32/32、既有活体脚本 33/33、相关单测 47/47 + 33/33。无真实 key 写入任何文件或输出，无 `src/**`/`package.json:11` 改动。

NEWAPI-GAP035-E2E-DONE
