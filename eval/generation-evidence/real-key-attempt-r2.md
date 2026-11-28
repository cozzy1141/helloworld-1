# Wave 6 真 key 烟雾测试记录（第二回合，NOT DONE）

- 执行路径：隔离目录 `/work/one-agent-w6`（未触碰共享 `/work/one-agent`）；bundle `assets/wave3-app-BW0wmHNY.js`（876928 字节，md5 `d952e8dc07b1f4ab8be7609a67d968d7`）；Playwright + Chromium。
- Key 标识（按要求只记 id/name）：name `TEST-wave6-smoke`，id `5`（status active）。未新建 gpt-load key。
- Key 来源与使用：仅用 `IFS= read -r SMOKE_KEY < /work/wave6-key-stage/key.txt` 读入运行时环境变量；测试脚本通过 `context.addInitScript` 写入浏览器 localStorage；未 cat/echo/打印、未写入任何文件、未提交。运行结束立即 `rm -f` 删除该文件，并复查 `/work/wave6-key-stage/` 目录为空（仅 `.`、`..`）。
- 脚本改动：仅把 `eval/e2e/generation.e2e.mjs` 的硬编码 `GATEWAY` 改为 `process.env.OA_SMOKE_GATEWAY || "https://jpn.cdn.moxuna.com/v1"`；App 代码中的默认网关未改，断言与其余逻辑未改。
- 本回合网关：`OA_SMOKE_GATEWAY=https://gptload.stickland.top/v1`（E2E 覆盖），模型 `deepseek/deepseek-flash`。
- 代理方式：本地静态服务的 `/api/proxy` 原样 POST 到真实 Worker `https://agent.stickland.top/api/proxy`（无 Origin 头），Worker 透传行为未改；未部署。
- 实测输出（终端原文，无 key；见 `results.json`、`generation.png`）：
  - `[1.nav] status=200`；`[2.model] selected="deepseek/deepseek-flash"`；`[3.key.injection] present=true`
  - `[4.generationObserved] FAIL — observed=false status="400: {"type":"MissingSessionID","message":"Request is missing x-opencode-session and cannot be routed efficiently. Please see https://opencode.ai/v2/docs/console/go/#where-can-i-use-it"}"`
  - `[5.content] FAIL — chars=8`（占位“（尚无生成内容）”）
  - `[6.usage] PASS — usage in=0 out=0 cost=$0.000000 (none) · session in=0 out=0cost=$0.000000 (catalog 2026-11-26)`
  - `[7.noPageError] pageErrors=0`；`[8.noFailedReq] failedRequests=0`
  - `firstTokenMs=null`，`totalMs=1573`，`wallMs=30708`，`responsePreview100="（尚无生成内容）"`
  - console error：`Failed to load resource: the server responded with a status of 400 (Bad Request)`
  - Worker 代理记录：`status=400`，`authorizationSent=true`，请求头含 `accept, authorization, content-type, user-agent, x-stainless-*`，`x-opencode-session` 不在其中；上游响应原文：`{"type":"error","error":{"type":"MissingSessionID","message":"Request is missing x-opencode-session and cannot be routed efficiently. Please see https://opencode.ai/v2/docs/console/go/#where-can-i-use-it"}}`
- 结论：`generationObserved=false`，生成文本为空（仅占位），**NOT DONE / WAVE6-BLOCKED**。UI surfaced 的上游错误原文已如上照录，不推断超出该错误的其他原因；未用假 key 对照替代真 key 结果；未为变绿改断言或改 App 默认网关。
- 复跑前提：需协调员重新 staging 同一 key；本会话按安全要求已删除容器内 key 文件且不得新建 key，故当前环境无法复跑。
