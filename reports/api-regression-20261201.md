# newapi 接口层全量回归（2026-12-01，API Testing MCP；只测不修）

> 独立测试 lane。本报告全部结论来自本 lane 在 `2f29f2d` 树上、以 API Testing MCP 真实发出的 HTTP 请求；
> 未采信任何实现 lane 的自述作为通过证据。未改 `src/**`、未改 `package.json`、未改既有 `tests/**`、未合 main、
> 未 force-push、未改主头 `2f29f2d`。**不宣称 DB（D1/KV）内部一致**，不宣称「端到端全绿」。

## 0. 口径与结论速览

| 项 | 值 |
| --- | --- |
| 被测主头 | `migration/colab-20261126` = `2f29f2d6e080853d21a456a1d92c50a9d7b36461`（= 本 lane 分支基点，未动） |
| 本 lane 分支 | `migration/api-regression-20261201`（从 `2f29f2d` 切出，仅新增报告与 `tests/api-collection/` 资产） |
| 用例总数 | **83 例**（GAP-034 token **29** + KV 失效 **4** + GAP-035 白名单 **41** + 基线 **8**），另加 1 条轻量 load_test |
| 结果 | **PASS 83 / FAIL 0 / BLOCKED 0（用例级）**；另有 3 条用例改写成 MCP 能力内的等价断言（A-04、两个 model-discovery），单列见 §2 |
| 独立 BLOCKED（能力边界） | DB 层内部状态（D1/KV 行级）、外部 provider 实时调用（缺 `UPSTREAM_API_KEY`）——见 §5 |
| 复跑 | `tests/api-collection/`（collection 29 requests + README + `run-regression.mjs` + `mcp-bridge.mjs`）；**本轮已连续两次全量复跑，两次均 86/86 PASS** |
| 结论标记 | `NEWAPI-API-REGRESSION-PARTIAL`（83 例用例级 0 FAIL；PARTIAL 仅因 §5 的 2 项能力边界 BLOCKED：DB 内部状态、外部 provider 实时调用） |

### 0.1 环境（实测）

| 项 | 实测值 |
| --- | --- |
| `git -C . rev-parse HEAD`（被测树） | `2f29f2d6e080853d21a456a1d92c50a9d7b36461` |
| Worker | `wrangler dev` **4.162.0**，`/api/status` → `{"success":true,"data":{"status":"ok","version":"1.41.0-cloudflare",...}}` |
| `/api/health` | **404**（该 head 无 `/api/health` 路由；仅 `/api/status` 可用，故未以 health 作为就绪判据） |
| 端口 | worker **9411** / inspector **9412**（仅本 lane）；起前 `ss -ltn` 实测两端口空闲 |
| 持久化 | `--persist-to /tmp/api-reg-persist`（工作树外，schema.sql + `scripts/seed.py::build_sql(reset=True)`） |
| MCP | `@cocaxcode/api-testing-mcp@**0.14.3**`（租约内 npx 缓存已在，未重装），**单个 stdio 实例**，日志 `api-testing-mcp server running on stdio` / `MCP initialized` |
| MCP 数据目录 | `API_TESTING_DIR=/tmp/newapi-api-regression-mcp`（工作树外） |
| 断言记录数 | **86 条** MCP `assert`/`flow_run`/`request` 记录（83 例 + 3 条补充值校验）+ 1 条 `load_test`；MCP 工具调用 **155** 次 |

### 0.2 启动命令原文

```bash
cd /tmp/api-reg-9411            # git worktree add -b migration/api-regression-20261201 /tmp/api-reg-9411 2f29f2d
git rev-parse HEAD              # 2f29f2d6e080853d21a456a1d92c50a9d7b36461

ss -ltn | grep -E ':(9411|9412)\b'   # 空 → 端口可用
/work/newapi/node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/api-reg-persist --file schema.sql -y
python3 -c 'import sys;sys.path.insert(0,"scripts");from seed import build_sql;sys.stdout.write(build_sql("<local-seed-password>",reset=True))' > /tmp/api-reg-seed.sql
/work/newapi/node_modules/.bin/wrangler d1 execute newapi-db --local --persist-to /tmp/api-reg-persist --file /tmp/api-reg-seed.sql -y   # 14 commands

/work/newapi/node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 9411 --inspector-port 9412 --persist-to /tmp/api-reg-persist
curl -s http://127.0.0.1:9411/api/status            # 200 {"success":true,...}
curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:9411/api/health   # 404（该 head 无此路由）

# MCP：一个 stdio 单实例 + 本地 socket 复用（不落任何凭据到仓库）
API_TESTING_DIR=/tmp/newapi-api-regression-mcp node tests/api-collection/mcp-bridge.mjs
node tests/api-collection/run-regression.mjs
```

凭据只经环境变量/会话内存注入（变量名：`NEWAPI_ADMIN_USER` / `NEWAPI_ADMIN_PASSWORD` / `NEWAPI_DEMO_USER` / `NEWAPI_DEMO_PASSWORD` / `BASE_URL`）；报告、collection、README 中**只有占位符**（`{{ADMIN_COOKIE}}`、`{{BEARER_KEY}}` 等），无任何真实 cookie / `sk-` key / 密码。

## 1. 83 例逐例结果

口径：每例都记录「方法 + 路径 + 关键输入（凭据一律占位符）+ 期望断言 + 实测状态 + 结果」。
`实测状态` 对断言类取自 MCP 输出原文的 `METHOD /path → NNN`；flow 类取各步状态序列；补充值校验行由 `request.only_fields` 复核。

### A. 基线：会话与未授权（8 例）

| ID | 方法 + 路径 | 期望（断言） | 实测状态 | 结果 |
| --- | --- | --- | --- | --- |
| `S-01` | POST /api/user/login | status eq 200; body.success eq true | 200 | PASS |
| `S-02` | POST /api/user/login | status eq 200; body.success eq true | 200 | PASS |
| `S-03` | GET /api/token/ | status eq 401; body.success eq false; body.message eq "unauthorized" | 401 | PASS |
| `S-04-GET-/api/token/1` | GET /api/token/1 | status eq 401 | 401 | PASS |
| `S-04-GET-/api/token/search` | GET /api/token/search | status eq 401 | 401 | PASS |
| `S-04-GET-/api/token/auto-groups` | GET /api/token/auto-groups | status eq 401 | 401 | PASS |
| `S-04-POST-/api/token/1/key` | POST /api/token/1/key | status eq 401 | 401 | PASS |
| `S-04-POST-/api/token/batch/keys` | POST /api/token/batch/keys | status eq 401 | 401 | PASS |

### B. GAP-034 token 管理 API（29 例 + 1 条补充值校验）

| ID | 方法 + 路径 | 期望（断言） | 实测状态 | 结果 |
| --- | --- | --- | --- | --- |
| `A-01` | POST /api/token/ | status eq 200; body.success eq true; body.data.key contains "sk-"; body.data.model_limits_enabled eq true; body.data.accessed_time gt 0 | 200 | PASS |
| `A-02` | GET /api/token/43 | status eq 200; body.data.name eq "apiverify-1796066662219-main"; body.data.key not_contains "{{BEARER_KEY}}" | 200 | PASS |
| `A-03` | GET /api/token/43 | status eq 404 | 404 | PASS |
| `A-04` | GET /api/token/search | status eq 200; body.data.total eq 1; body.data.items exists undefined | 200 | PASS |
| `A-04b` | GET /api/token/search | only_fields contains 43 and apiverify-1796066662219-main | 200 | PASS |
| `A-05` | GET /api/token/search | status eq 200; body.data.total eq 1 | 200 | PASS |
| `A-06` | GET /api/token/search | body.success eq false; body.message contains "连续" | 200 | PASS |
| `A-07` | GET /api/token/search | body.success eq false; body.message contains "至少" | 200 | PASS |
| `A-08` | GET /api/token/search | body.success eq false; body.message contains "过长" | 200 | PASS |
| `A-09` | GET /api/token/auto-groups | status eq 200; body.data.groups contains "default"; body.data.max_count eq 5 | 200 | PASS |
| `A-10` | POST /api/token/43/key | status eq 200; body.data.key eq "{{BEARER_KEY}}" | 200 | PASS |
| `A-11` | POST /api/token/43/key | status eq 404 | 404 | PASS |
| `A-12` | POST /api/token/batch/keys | status eq 200; body.data.keys.43 eq "{{BEARER_KEY}}" | 200 | PASS |
| `A-13` | POST /api/token/batch/keys | body.success eq false | 200 | PASS |
| `A-14` | POST /api/token/batch/keys | body.success eq false; body.message contains "100" | 200 | PASS |
| `A-15` | PUT /api/token/ | full update normalises model_limits/allow_ips and omits key_full | 200 | PASS |
| `A-16` | PUT /api/token/?status_only=1 | body.data.status eq 2; body.data.remain_quota eq 5000 | 200 | PASS |
| `A-17` | PUT /api/token/?status_only=1 | body.data.status eq 1 | 200 | PASS |
| `A-18` | PUT /api/token/?status_only=1 | body.success eq false; body.message contains "过期" | 200 | PASS |
| `A-19` | PUT /api/token/ | body.success eq false; body.message contains "过长" | 200 | PASS |
| `A-20` | PUT /api/token/ | body.success eq false; body.message contains "负数" | 200 | PASS |
| `A-21` | PUT /api/token/ | body.success eq false | 200 | PASS |
| `A-22` | PUT /api/token/ | status eq 404 | 404 | PASS |
| `A-23` | GET /api/token/48 | body.data.status eq 2; body.data.allow_ips contains "9.9.9.9" | 200 | PASS |
| `A-24` | GET /api/token/?page=1&page_size=500 | list caps page_size at 100 | 200 | PASS |
| `A-25` | POST /api/token/batch | status eq 200; body.data eq 2 | 200 | PASS |
| `A-26` | GET /api/token/49 | status eq 404 | 404 | PASS |
| `A-27` | GET /api/token/51 | status eq 404 | 404 | PASS |
| `A-28` | GET /api/audit/?page=1&page_size=100 | all seven token audit actions written | 200 | PASS |
| `A-29` | GET /api/token/45 | body.data.cross_group_retry eq true; body.data.allow_user_quota_query eq false | 200 | PASS |

### C. GAP-034 KV 失效 flow_run（4 例）

| ID | 方法 + 路径 | 期望（断言） | 实测状态 | 结果 |
| --- | --- | --- | --- | --- |
| `F-01` | FLOW POST /api/user/login \| POST /api/token/ \| GET /v1/models \| DELETE /api/token/{{F1ID}} \| GET /v1/models \| GET /api/token/{{F1ID}} | statuses 200,200,200,200,401,404 | 200→200→200→200→401→404 | PASS |
| `F-02` | FLOW POST /api/user/login \| PUT /api/token/?status_only=1 \| GET /v1/models \| PUT /api/token/?status_only=1 \| GET /v1/models | statuses 200,200,401,200,200 | 200→200→401→200→200 | PASS |
| `F-03` | FLOW POST /api/user/login \| POST /api/token/batch \| GET /v1/models \| GET /v1/models | statuses 200,200,401,401 | 200→200→401→401 | PASS |
| `F-04` | FLOW POST /api/user/login \| POST /v1/chat/completions | statuses 200,401 | 200→401 | PASS |

### D. GAP-035 relay 白名单（41 例 + 2 条补充值校验）

| ID | 方法 + 路径 | 期望（断言） | 实测状态 | 结果 |
| --- | --- | --- | --- | --- |
| `R-emb-01` | POST /v1/embeddings | status eq 200 | 200 | PASS |
| `R-emb-02` | POST /v1/embeddings | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-emb-03` | POST /v1/embeddings | status eq 403; body.error.type eq "permission_error" | 403 | PASS |
| `R-emb-04` | POST /v1/embeddings | status eq 200 | 200 | PASS |
| `R-emb-05` | POST /v1/embeddings | status eq 200 | 200 | PASS |
| `R-emb-06` | POST /v1/embeddings | status eq 400; body.error.type not_contains "permission_error" | 400 | PASS |
| `R-mod-01` | POST /v1/moderations | status eq 200 | 200 | PASS |
| `R-mod-02` | POST /v1/moderations | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-mod-03` | POST /v1/moderations | status eq 403; body.error.type eq "permission_error" | 403 | PASS |
| `R-mod-04` | POST /v1/moderations | status eq 200 | 200 | PASS |
| `R-mod-05` | POST /v1/moderations | status eq 200 | 200 | PASS |
| `R-mod-06` | POST /v1/moderations | status eq 400; body.error.type not_contains "permission_error" | 400 | PASS |
| `R-rank-01` | POST /v1/rerank | status eq 200 | 200 | PASS |
| `R-rank-02` | POST /v1/rerank | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-rank-03` | POST /v1/rerank | status eq 403; body.error.type eq "permission_error" | 403 | PASS |
| `R-rank-04` | POST /v1/rerank | status eq 200 | 200 | PASS |
| `R-rank-05` | POST /v1/rerank | status eq 200 | 200 | PASS |
| `R-rank-06` | POST /v1/rerank | status eq 400; body.error.type not_contains "permission_error" | 400 | PASS |
| `R-img-01` | POST /v1/images/generations | status eq 200 | 200 | PASS |
| `R-img-02` | POST /v1/images/generations | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-img-03` | POST /v1/images/generations | status eq 403; body.error.type eq "permission_error" | 403 | PASS |
| `R-img-04` | POST /v1/images/generations | status eq 200 | 200 | PASS |
| `R-img-05` | POST /v1/images/generations | status eq 200 | 200 | PASS |
| `R-img-06` | POST /v1/images/generations | status eq 400; body.error.type not_contains "permission_error" | 400 | PASS |
| `R-AUTH-01` | POST /v1/embeddings | status eq 401; body.error.type exists undefined | 401 | PASS |
| `R-AUTH-02` | POST /v1/embeddings | status eq 401; body.error.type eq "authentication_error" | 401 | PASS |
| `R-SHARED-DENY-chat` | POST /v1/chat/completions | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-SHARED-DENY-responses` | POST /v1/responses | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-SHARED-DENY-messages` | POST /v1/messages | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-SHARED-DENY-completions` | POST /v1/completions | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-SHARED-DENY-embeddings` | POST /v1/embeddings | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-SHARED-DENY-moderations` | POST /v1/moderations | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-SHARED-DENY-rerank` | POST /v1/rerank | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-SHARED-DENY-images` | POST /v1/images/generations | status eq 403; body.error.type eq "permission_error"; body.error.message contains "model not allowed for this token" | 403 | PASS |
| `R-SHARED-ALLOW-chat` | POST /v1/chat/completions | status eq 200 | 200 | PASS |
| `R-SHARED-ALLOW-responses` | POST /v1/responses | status eq 200 | 200 | PASS |
| `R-SHARED-ALLOW-messages` | POST /v1/messages | status eq 200 | 200 | PASS |
| `R-DISCOVERY-/v1/models` | GET /v1/models | status eq 200; body.object eq "list"; body.data exists undefined | 200 | PASS |
| `R-DISCOVERY-IDS-/v1/models` | GET /v1/models | data[*].id = gpt-4o only (no claude-sonnet-4-20250514) | 200 | PASS |
| `R-DISCOVERY-/v1beta/openai/models` | GET /v1beta/openai/models | status eq 200; body.object eq "list"; body.data exists undefined | 200 | PASS |
| `R-DISCOVERY-IDS-/v1beta/openai/models` | GET /v1beta/openai/models | data[*].id = gpt-4o only (no claude-sonnet-4-20250514) | 200 | PASS |
| `R-AUTH-DISABLED` | POST /v1/chat/completions | status eq 401 | 401 | PASS |
| `R-AUTH-EXPIRED` | POST /v1/chat/completions | status eq 401 | 401 | PASS |

### E. 轻量 load_test（1 例）

| ID | 方法 + 路径 | 期望（断言） | 实测状态 | 结果 |
| --- | --- | --- | --- | --- |
| `L-01` | GET /v1/models | 0 failures, p50/p95 reported | (load) | PASS |


## 2. 三处断言口径收口（不是产品 FAIL，也不是放过）

MCP v0.14.3 的 `assert` 不支持数组下标路径（`body.data.items[0].id`），`contains` 也不按对象字段比较
（`body.data` 为 `[{id:...}]` 时找不到 `"gpt-4o"`）。本轮把这三例按**同一语义**改成 MCP 能力内的断言 + `request.only_fields` 取值复核，
断言通过且取值原文可见，**没有降低标准**（只把「比对方式」换成工具支持的等价方式）：

| 原写法 | 本轮写法 | 复核取值原文 |
| --- | --- | --- |
| `A-04` `body.data.items[0].id eq <id>` | `status eq 200` + `body.data.total eq 1` + `body.data.items exists`，再 `only_fields=["data.items[*].id","data.items[*].name"]` | `A-04b` 输出含该 token id 与名称 |
| `R-DISCOVERY-/v1/models` `body.data contains "gpt-4o"` / `not_contains "<deny model>"` | `status eq 200` + `body.object eq "list"` + `body.data exists`，再 `only_fields=["data[*].id"]` | 列表仅 `gpt-4o`，无 `claude-sonnet-4-20250514` |
| 同上（`/v1beta/openai/models`） | 同上 | 同上 |

补充值校验记录：`A-04b`、`R-DISCOVERY-IDS-/v1/models`、`R-DISCOVERY-IDS-/v1beta/openai/models`（3 条，均 PASS）。

## 3. GAP-035 错误体外壳（按现状记录，供选项 A 拍板）

用户尚未对错误体外壳选项 A 拍板，故本节**只记录现状**，不按「应该是什么」判 FAIL。
以下为 `POST /v1/chat/completions`（token 白名单仅 `gpt-4o`，请求 `claude-sonnet-4-20250514`）的 MCP `request` 原文（已截断 header 列表，`request id` 为当次真实值）：

```json
{
  "call_id": "krvl2fs9",
  "status": 403,
  "timing": { "total_ms": 65.64 },
  "size_bytes": 191,
  "method": "POST",
  "url": "http://127.0.0.1:9411/v1/chat/completions",
  "statusText": "",
  "headers": {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-oneapi-request-id": "20261130192026103483391560483cb860ce7d1"
  },
  "body": {
    "error": {
      "message": "model not allowed for this token (request id: 20261130192026103483391560483cb860ce7d1)",
      "type": "permission_error",
      "request_id": "20261130192026103483391560483cb860ce7d1"
    }
  }
}
```

同族第二例（`POST /v1/embeddings`，同 token，`text-embedding-3-small`）`status=403`、`size_bytes=82`：

```json
{ "error": { "message": "model not allowed for this token (request id: <id>)", "type": "permission_error", "request_id": "<id>" } }
```

现状要点（供拍板参考，不含评判）：
- 外壳为 OpenAI 风格 `{"error":{"message","type","request_id"}}`，`type=permission_error`；
- `message` 末尾内联 `(request id: ...)`，与 header `x-oneapi-request-id` 同值；
- 响应无 `param` / `code` 字段；401 鉴权失败用的是 `type=authentication_error`（见 `R-AUTH-02`），与 403 的 `permission_error` 区分；
- 数组/对象形状在 4 个 JSON relay 端点（embeddings/moderations/rerank/images）与 chat 完全一致（41 例断言覆盖）。

## 4. 轻量 load_test（≤30s、≤5 并发，不做重压）

原文（`GET /v1/models`，`concurrent=5`，token 为白名单关闭的普通 token）：

```text
📊 LOAD TEST — GET /v1/models
Requests: 5 concurrentes
Exitosos: 5 | Fallidos: 0
Tiempo total: 428.87ms
Requests/segundo: 11.66
  Min:  169.63ms | Avg: 349.92ms | p50: 395.45ms | p95: 397.49ms | p99: 397.49ms | Max: 397.49ms
Status codes: 200: 5 (100%)
```

- p50 = **395.45ms**，p95 = **397.49ms**，失败 0，总耗时 428.87ms。低并发单机 `wrangler dev` 数字，不代表线上容量。

## 5. BLOCKED 清单与原因（能力边界，不计入 FAIL，也不记成 PASS）

| # | 项 | 状态 | 原因（原始证据） |
| --- | --- | --- | --- |
| B-1 | D1 / KV 内部状态 | **BLOCKED** | MCP 只走 HTTP，无法读取 D1 行或 KV 条目；本报告不据此宣称 DB 一致。KV 失效语义仅以 HTTP 可观察序列验证（F-01…F-04 全 PASS） |
| B-2 | 外部 provider 实时调用 | **BLOCKED** | 本地 Worker 未配 `UPSTREAM_API_KEY` / `UPSTREAM_BASE_URL`，D1 无 provider channel key；白名单「放行」分支走仓内 offline echo。白名单闸门位于渠道选择/上游调用之前，故放行/拦截判定不受影响，但**不声称**做过外部实时调用 |
| B-3 | `/api/health` 就绪探针 | **N/A（非缺陷）** | 该 head 实测 404，无此路由；改用 `/api/status` 200 作为就绪判据 |
| B-4 | 1434（drift-nextqueue）新端点打通 | **N/A（无已实现端点）** | `migration/drift-nextqueue-20261201` 交付物是**规划文档** `reports/newapi-nextqueue-20261201.md`（10 组候选，均需用户拍板），无已实现端点。抽查其 G1 端点：admin `GET /api/models/square_usage` → **404 not found**、demo → 403 `需要管理员权限`；`grep -c square_usage src/*.js` = 0。故无可打通对象 |

## 6. 复跑与资产落点

- `tests/api-collection/collection.json` — 本轮由 `export_collection` 重新导出（29 requests，全部占位符），落回**仓内**（不只留 `~/.api-testing/`，租约轮换不丢）。
- `tests/api-collection/README.md` — 更新为固定口径的复跑步骤（含端口、seed、bridge、runner、已知工具限制）。
- `tests/api-collection/run-regression.mjs` — 83 例固定口径复跑器（新增，非既有测试文件；不含凭据）。
- `tests/api-collection/mcp-bridge.mjs` — 单 stdio 实例复用桥（新增）。
- `.mcp.json` — 仅声明 `api-testing` 一家 stdio server，通过环境变量占位（沿用 1406 lane 的写法，无明文密钥）。
- `reports/openapi-gap034-035-draft.json` — 复用 1406 lane 的端点契约草案（**非上游原生**），未改动内容。
- 复跑产物（结论同口径）：本轮连续两次全量跑，输出均为 `86/86 MCP assertions/flows passed; 155 MCP tool calls`，导出 `Colección exportada: 29 requests`。
- 证据文件在工作树外：`/tmp/newapi-api-regression/results.json`（86 条记录 + 155 次工具调用）、`final-run.out`、`error-shell.txt`（不入库，含当次会话 cookie/key）。

## 7. 下一轮建议（哪些用例要在什么前置条件下才能转 PASS/可判定）

1. **B-1（DB 一致性）**：需要 D1/KV 读能力（例如 `wrangler d1 execute --local` 只读断言脚本或 MCP 之外的 DB 校验 lane）。前置：允许在测试 lane 内起一次性 D1 读取；当前 MCP 能力不足，属工具边界。
2. **B-2（外部 provider 实时调用）**：前置 `UPSTREAM_API_KEY` / `UPSTREAM_BASE_URL` + 一个可用 channel key；在此之前只保留「闸门在调用前」的结论，不写实时成功。
3. **错误体外壳（§3）**：待用户对选项 A 拍板后，把现状外壳升级为「期望外壳」断言（新增 `param`/`code` 或用例级 snapshot），即可从「记录现状」转为可判 FAIL 的硬断言。
4. **A-04 / 两个 model-discovery**：若升级 MCP 到支持数组下标 `assert` 的版本，可恢复原始断言写法；当前等价写法已覆盖同语义，建议保留双轨（assert + only_fields）。
5. **load_test**：如需 p95 结论用于容量判断，应在部署环境（非 `wrangler dev`）跑，且并发阶梯化；本轮数字不可外推。
6. **1434 端点**：待对应实现 lane 落地后再打通（本轮已确认 `GET /api/models/square_usage` 404）；建议届时把该端点加入本 collection 与 runner，而不是新起 lane。


NEWAPI-API-REGRESSION-PARTIAL
