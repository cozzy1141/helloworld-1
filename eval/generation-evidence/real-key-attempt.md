# Wave 6 真 key 烟雾测试记录（NOT DONE）

- 执行路径：`/work/one-agent`，bundle `public/assets/wave3-app-CGF5bi3W.js`（当时最新构建）；Playwright + Chromium。
- Key 来源：仅用 shell `IFS= read -r SMOKE_KEY < /work/wave6-key-stage/key.txt` 读入运行时环境；测试脚本通过 `context.addInitScript` 写入浏览器 localStorage；未 cat/echo/打印，未写仓库或报告；运行结束该文件已删除（复查目录为空）。
- Key 标识（按要求只记 id/name）：name `TEST-wave6-smoke`，id `5`。
- 代理方式：本地静态服务的 `/api/proxy` 原样转发到真实 Worker `https://agent.stickland.top/api/proxy`（无 Origin 头），Worker 未改。
- 模型/网关：`deepseek/deepseek-flash`，base `https://jpn.cdn.moxuna.com/v1`。
- 实测输出（终端原文，无 key）：
  - `[3.key.injection] present=true`
  - `[4.generationObserved] FAIL — observed=false status="模型返回空内容（没有可展示的生成文本）"`
  - `[5.content] FAIL — chars=8`（占位“（尚无生成内容）”）
  - `totalMs=3288`，`firstTokenMs=null`
  - `pageErrors=0`，`failedRequests=0`
- 结论：`generationObserved=false`，内容为空，**NOT DONE**。当时代码尚未把 `assistant.errorMessage` 显式抛到状态栏，因此该次运行没有留下上游具体错误文本；不能据此推断原因。
- 后续诊断（假 key 对照，见 `results.json`，`keyIsControl=true`）：同一浏览器/Worker链路显示 `authorizationSent=true`，上游 `401 Invalid token`，错误文案能被 UI 正确呈现，说明代理链与错误呈现路径可用；但**不能**用假 key 结果替代真 key 生成结果。
- 由于测试 key 已按安全要求删除，当前环境无法复跑真 key 烟雾测试；需要重新 staging 后才能取得 `generationObserved=true` 的证据。
