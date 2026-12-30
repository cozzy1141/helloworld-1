# GAP-034 / GAP-035 API Testing MCP collection (replay)

由 API Testing MCP (`@cocaxcode/api-testing-mcp@0.14.3`) `collection_save` 保存、`export_collection` 导出（29 requests）。仅包含请求模板，不含任何凭据值；会话 cookie / API key / 用户名密码均以占位符保存。

- 导出物：`collection.json`
- 端点契约草案：`reports/openapi-gap034-035-draft.json`（由端点清单生成，非上游原生）
- 验证报告：`reports/api-verify-gap034-035-20261130.md`

## 需要的环境变量 / MCP 变量

`.mcp.json`（项目根）以环境变量占位，不写任何密钥明文：

| 变量名 | 用途 |
| --- | --- |
| `NEWAPI_API_TESTING_DIR` | MCP 本地存储目录（`API_TESTING_DIR`），保持在工作树之外 |
| `NEWAPI_BASE_URL` | 被测 Worker base URL；本 lane 为 `http://127.0.0.1:9411` |
| `NEWAPI_ADMIN_USER` / `NEWAPI_ADMIN_PASSWORD` | 管理员登录（默认 admin / AdminPass123!，仅本地 seed） |
| `NEWAPI_DEMO_USER` / `NEWAPI_DEMO_PASSWORD` | 普通用户登录（默认 demo / DemoPass123，仅本地 seed） |

collection 模板使用的 MCP 变量：`BASE_URL`、`ADMIN_COOKIE`、`DEMO_COOKIE`、`BEARER_KEY`、`X_API_KEY`、`TOKEN_ID`、`TOKEN_NAME`、`KEYWORD`、`ADMIN_USER`、`ADMIN_PASSWORD`、`DEMO_USER`、`DEMO_PASSWORD`。这些值应在 MCP 环境（`env_set`）或本地 shell 注入，不写入本目录。

## 复跑要点（本 lane 的隔离端口）

```bash
# 1) 只使用本 lane 专用端口 9411（inspector 9412），不碰 8787/8990/8992
mkdir -p /tmp/api-verify-gap034-035/persist
./node_modules/.bin/wrangler d1 execute newapi-db --local \
  --persist-to /tmp/api-verify-gap034-035/persist --file schema.sql -y
python3 -c 'import sys;sys.path.insert(0,"scripts");from seed import build_sql;print(build_sql("AdminPass123!",reset=True))' \
  > /tmp/api-verify-gap034-035/seed.sql
./node_modules/.bin/wrangler d1 execute newapi-db --local \
  --persist-to /tmp/api-verify-gap034-035/persist --file /tmp/api-verify-gap034-035/seed.sql -y
./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 9411 --inspector-port 9412 \
  --persist-to /tmp/api-verify-gap034-035/persist

# 2) MCP：导入草案与集合，建立环境
# api_import { name:"newapi-gap034-035-draft", source:"reports/openapi-gap034-035-draft.json" }
# import_collection { ... collection.json ... }
# env_create/env_switch + env_set { BASE_URL, ADMIN_*, DEMO_* }
# 3) 登录请求后把 Set-Cookie 首段写入 ADMIN_COOKIE / DEMO_COOKIE；
#    把 POST /api/token/ 返回的 sk-... 写入 BEARER_KEY / X_API_KEY。
# 4) request / assert 逐条核对；GAP-034 KV 用 flow_run 串联；
#    load_test 只做轻量（concurrent<=5，<=30s）。
```

注意：`assert` 的数组下标路径（如 `body.data.items[0].id`）在本 MCP 版本返回 undefined；数组元素语义改用 `request` 的 `only_fields`（如 `data.items[*].id`）核对，`assert` 只用于其支持的标量与 `exists` 路径。详情见报告「工具限制」章节。

本 collection 只覆盖 HTTP 外部可观察行为；**DB 层未验证**，不据本报告宣称 D1/KV 内部状态一致。
