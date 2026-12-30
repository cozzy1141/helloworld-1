# GAP-033 任务插件内置生态：补齐 8 家厂商（2026-12-14）

- 上游仓库：`QuantumNous/new-api`（本分支基线 `origin/beta` @ `09d545c`）
- 工作分支：`fix/newapi-task-plugins-20261214`（仅分支，未合并 `beta`/`main`）
- 工作目录：`/work/newapi-task-plugins-184327`；临时目录 `/tmp/lane-newapi-task-plugins/`
- 代码提交：`93ab7dd`（功能）+ `c0179fe`（厂商插件"仅 mock 验证"注释）
- 本报告为同一分支上的文档提交；分支最终 head 见 `lane_notify` done 事件

## 1. Gate0

| 检查 | 结果 |
| --- | --- |
| 执行主机非控制面 `hcss-ecs-47d5` | 通过，主机 `45ff738df99c` |
| 存在 `/work` | 通过（可用 107G，> 20G 门槛） |
| 预置凭据 `/work/gitcred-stage/.git-credentials` | 存在（`0600`），仅通过 `git -c credential.helper="store --file=..."` 使用 |
| 克隆方式 | `--filter=blob:none`，未使用 `--no-filter`/`--unshallow`/批量 blob 对比 |
| 推送方式 | 普通 `git push`，未 force push |

## 2. 缺口报告结论（`reports/newapi-gap-frontend-backend-20261214.md`）

§6 第 33 行：**任务插件内置生态 | 缺失 | 上游 `plugins/tasks/`（11 个厂商） | 本侧 `src/tasks/plugins.js` 仅 video/image/veo 3 个 | 上游能直连的 8 家视频/音乐厂商，CF 侧无法用 | P0 | L | 依赖账单、渠道类型**。

第 180 行同时把渠道类型 `36/50-57/61` 标为"无适配器（任务插件侧仅 3 个）"。本轮只补**任务插件**这一条链路（`/v1/tasks` + 引擎提交/轮询/计费/产物），不触碰 relay 聊天适配器，因此第 180 行的 relay 侧结论不在本轮范围内。上游 11 个厂商中 `google` / `sora` / `vertex-ai` 已由本侧 `google_veo` / `openai_video`（含 Sora 渠道类型 55）覆盖，实际补齐 8 个：`alibaba`、`doubao`、`hailuo`、`jimeng`、`kling`、`sunoapi`、`vidu`、`xai`。

## 3. 完成清单

新增 `src/tasks/vendors/`：

| 文件 | 内容 |
| --- | --- |
| `alibaba.js` | DashScope 万相（渠道 17）：文生/图生视频，`video-synthesis` + `X-DashScope-Async`，`/api/v1/tasks/:id` 轮询，解析 `output.task_status/video_url` |
| `doubao.js` | 火山方舟 Seedance（渠道 54）：`/api/v3/contents/generations/tasks`，`content[]` 图文混排，`duration=-1` 自动时长，`content.video_url` |
| `hailuo.js` | MiniMax 海螺（渠道 35）：`/v1/video_generation` + `query/video_generation`，首尾帧；成功后**再跳一次** `/v1/files/retrieve` 换取 `download_url` |
| `jimeng.js` | 即梦（渠道 51）：`req_key` 映射（t2v/i2v/首尾帧/v30/v30_1080p/ti2v_pro），网关 `sk-` 走 Bearer + `/jimeng/...`，直连 `ak|sk` 走火山 V4 签名；`req_key` 落 `task.properties` 并在轮询时回放 |
| `kling.js` | 可灵（渠道 50）：`ak|sk` → HS256 JWT（`iss/exp/nbf`），网关 `sk-` → Bearer + `/kling` 前缀；文生/图生视频、std/pro、5/10s；`kling-4.0` 明确拒绝（模型在路径中且需 `GET /tasks` 列表，本轮不覆盖） |
| `sunoapi.js` | SunoAPI（渠道 36）：`/suno/submit/MUSIC|LYRICS` + `/suno/fetch/:id`，白名单请求字段，按次计费，音频产物（mp3，过滤 mp4 封面） |
| `vidu.js` | 生数 Vidu（渠道 52）：`text2video/img2video/start-end2video/reference2video` 四条路径由图片数量决定，`Token <key>` 鉴权，`creations[]` 产物 |
| `xai.js` | xAI Grok Imagine（渠道 48）：`/v1/videos/generations` + `/v1/videos/:id`，`respect_moderation=false` 直接判失败；edit/extension 未覆盖并显式拒绝 |
| `shared.js` | 共享工具：提示词/秒数/尺寸校验、`planVendorCharge`（**必须有管理员 `ModelPrice`，否则 `MODEL_PRICE_NOT_CONFIGURED` 且不动钱包**）、状态映射、产物构造、离线 echo 产物、JWT/HMAC/base64url |
| `volc_sign.js` | 火山引擎 V4 签名（`content-type;host;x-content-sha256;x-date`，HMAC-SHA256） |
| `index.js` | `VENDOR_TASK_PLUGINS`（冻结）、`VENDOR_ALIASES`、`TASK_PLUGIN_CATALOG` / `taskPluginCatalog()` |

接入与引擎（**加法式扩展，不改核心契约**）：

- `src/tasks/plugins.js`：8 个插件注册进 `PLUGINS`，别名合并进 `ALIASES`，导出目录表。
- `src/tasks/service.js`：新增**可选**钩子 `parseSubmit` / `parsePoll` / `pollRequest` / 异步 `buildSubmit` / 异步 `artifactsFor`；插件未定义时走原 `parseUpstreamTask` 与同步 `pollPath`/`artifactsFor`，`openai_video` / `openai_image` / `google_veo` 行为逐字节不变（原 55 项任务测试全绿）。`task.properties` 由 `readTaskProperties` 兼容 TEXT/对象两种形态。
- 计费：视频类按秒、`sunoapi` 按次；`quota = price × 500000 × units × groupRatio`，最小 1，上限 `MAX_SETTLED_QUOTA`；失败路径沿用原引擎退款（含幂等）。
- 未新增/修改任何数据库列，未改 `/v1/tasks` 路由契约。

**明确不覆盖**（宁可失败也不误路由）：Kling 4.0、xAI 视频编辑/续写。两者都在插件内返回中文错误，不会静默打到错误路径。

## 4. 回测（逐项）

环境：Node `v22.23.5`；无任何厂商账号/密钥，全部为 mock 上游 + 注入时钟。

| # | 项 | 命令 | 结果 |
| --- | --- | --- | --- |
| 1 | 新插件单测 + 引擎集成（8 厂商 normalize/plan/submit/parse/poll/artifact；DashScope、MiniMax 二次取文件、Jimeng 网关+`req_key` 回放、Kling JWT、Suno 音频、xAI 失败退款走真实引擎 + SQLite D1 shim） | `node tests/test_tasks_vendor_plugins.mjs` | **33 passed, 0 failed** |
| 2 | 原任务引擎回归（含"三个旧插件行为不变"、计费/退款/产物/鉴权下载） | `node tests/test_tasks_video.mjs` | **55 passed, 0 failed** |
| 3 | 插件注册表/协议回归 | `node tests/test_gap003_plugins.mjs` | **7 passed, 0 failed** |
| 4 | 相邻套件 | `tests/test_gap003_e2e.mjs`、`test_gap003_unit.mjs`、`test_gap008_plugins_part2.mjs`、`test_q6_plugin_routes.mjs`、`test_gap002_refund.mjs`、`test_gap003_module.mjs`、`test_gap003_wiring.mjs`、`test_gap003_reaudit.mjs`、`test_gap002_wiring.mjs`、`test_gap001_wiring.mjs` | 全部 PASS |
| 5 | `npm run test:unit` 全链 | `timeout 1500 npm run test:unit` | 直到 `test_subscription_payment.mjs` 前全部通过；该用例因**本机无 `node_modules`、缺 `wrangler`** 报 `spawnSync ./node_modules/.bin/wrangler ENOENT`（环境限制，与 diff 无关）。其后剩余 45 个套件逐个单独执行 → **0 失败**（含 `test_option_registry.mjs`） |
| 6 | 语法检查 | `node --check` × 11 个改动源文件 + 新测试 | 全部通过 |
| 7 | 计费失败关闭 | 单测内 "unpriced vendor model fails closed before a wallet reservation" | 8 厂商均返回 `MODEL_PRICE_NOT_CONFIGURED` 且用户余额不变 |
| 8 | 定价生效 | 单测内 "configured ModelPrice becomes quota" | `wan2.6-t2v 5s @ $0.5` → `1250000`；`suno_lyrics @ $0.02` → `10000` |
| 9 | 签名 | `volc_sign` 确定性签名 + `jimeng` V4 Authorization 正则；`kling` JWT 解出 `iss=ak` | PASS |
| 10 | 密钥扫描 | `git diff --cached \| grep -nEi '(secret\|api[_-]?key\|token)["'"']?\s*[:=]\s*["'"'][A-Za-z0-9_-]{16,}'` 及 `test_credential_scan_guard.mjs` | 无命中；测试仅用 `ak-1\|sk-1` 之类占位符 |
| 11 | 分支推送 | `git ls-remote origin refs/heads/fix/newapi-task-plugins-20261214` | 与本地 head 一致（代码提交 `93ab7dd`，注释提交 `c0179fe`） |

限制与如实说明：

- 所有厂商请求/响应均为 **mock**，没有真实账号、密钥、生产数据；插件文件头已写明"仅 mock 验证，不构成真实联调证据"。
- 未部署、未合并 `beta`/`main`、未改生产环境。
- 上线前需管理员在 `ModelPrice` 为所用模型定价（catalog 暴露模型清单：`taskPluginCatalog()`），否则提交按设计返回 `MODEL_PRICE_NOT_CONFIGURED`。

## 5. 结论

第 33 行"任务插件内置生态缺失"在本分支范围内闭合：8 家厂商可按统一 `/v1/tasks` 契约提交、轮询、计费、取产物；核心插件契约与现有 3 个插件行为未变；计费失败关闭，未编造价格。Kling 4.0 与 xAI 编辑/续写为明确的范围外项，已显式拒绝而非误路由。

NEWAPI-TASK-PLUGINS-20261214-DONE
