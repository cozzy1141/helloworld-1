# one-agent public/assets 陈旧 wave3 bundle 清理（2026-12-18）

- 分支：`fix/one-agent-assets-wave3-cleanup-20261218`
- Marker：`ONE-AGENT-ASSETS-WAVE3-CLEANUP-DONE`
- 基线：`main=666b198`（本支基点）；交叉核对 `beta=884f895`（远端实取，未推送）
- 隔离 clone：`/work/oa-assets-2133`；临时目录：`/tmp/oa-assets-2133`
- 背景：PLAN §7 `public/assets` 陈旧 wave3 bundle 清理；6093 `bundle-stale-audit` 警示（强合 beta 会删 live 闭包）；6146 `wave3 闭包 25/25`
- 环境说明：本会话发生两次租约迁移，旧隔离目录中的未提交工作未被保留；本报告在重建的隔离 clone 上重新复算，结论与迁移前一致。checkpoint 先推远端分支以便留存。

## 1. 结论

**删除 16 个 wave3 bundle（2,185,717 B），保留 2 个与 beta 闭包共享的 chunk（733 B）。**

- main 的 18 个 `wave3-app-*` 构成一个完整旧闭包（根入口 `wave3-app-BZUnn3qe.js`，闭包 18/18，无 MISSING 引用）。
- 其中 16 个不在 main 现行入口、不在 main 保留的回滚入口、也不在 beta 现有任意一套 live/rollback 闭包；除历史 `reports/` 文本外 0 引用，且不被旧闭包之外的任何 asset 引用。
- 另外 2 个（`wave3-app-openrouter-cost-Dn0t07DV.js`、`wave3-app-sanitize-unicode-cmozpu7l.js`）与 beta 现行/回滚闭包共享且逐字节相同，保留。
- 未删除任何 `index-*.js` / `index-7282b95bd7.css`：main 上 47 个 index JS + 1 个 CSS 仍被现行入口、回滚记录、CI/回测 fixture 或补丁脚本引用。
- 未删除 `pi-*`、`catalog-data-v3.js`、`long-task-evidence.json`、`providers/` 等运行时资产。

## 2. Gate0（本机正向核验）

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `8b6c0c0cbb27`（非 `hcss-ecs-47d5`） | PASS |
| `/work/one-agent` | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` 与 `git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/` | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 106G（≥20G） | PASS |

12 位 hex hostname 只作为辅助信息；以上正向检查（git 仓、broker remote、磁盘）才是 Gate0 依据。凭据由 capability broker 提供，本报告不回显任何 token。

## 3. 闭包定义与算法

只读递归：从入口文件开始，读取同目录 asset 文本，精确匹配所有现存 asset basename（允许 `.`、`-`、`_` 等字符），直到不再新增。脚本见 `audit_closure.py`；逐文件证据生成见 `audit_evidence.py`，原始结果见 `evidence.json`。

```
python3 audit_closure.py <public/assets 目录> <入口文件名>
```

## 4. main 的 live / rollback

- 现行 live 入口：`public/index.html:42` → `index-5285dcbc10.js`；其闭包为 2 个文件：`index-5285dcbc10.js`、`catalog-data-v3.js`。
- 同页另引用 `index-7282b95bd7.css`、`pi-logger-c5fd8d090d.js`、`favicon.1e6bda1f.ico`；`logs.html` 引用 `pi-log-viewer.js`。
- 上一 live 入口：`index-839347bd86.js`（`f47ff0d` 切入，`7995027` 被 `index-5285dcbc10.js` 取代），保留。
- README 记录的回滚入口：`index-bae96fb698.js`，保留。
- 上述 index 入口均 0 处提及 `wave3-app-`（无拼接式动态引用迹象）。

## 5. beta 交叉核对（直接回应 6093 警示与 6146）

在 `beta=884f895` 上实算 3 套完整闭包，每套 25 个文件：

| 闭包 | 入口 | 文件数 |
|---|---|---:|
| live | `wave3-app-DqWKKpuX.js`（`beta/public/index.html:42`） | 25 |
| 保留闭包 A | `wave3-app-CHuEiZOY.js` | 25 |
| 保留闭包 B | `wave3-app-CQfSJAWS.js` | 25 |

- 两两共享 6 个，三者交集 6 个；并集 `25×3 - 6×3 + 6 = 63`，正好等于 beta `public/assets/wave3-app-*` 总数 63，`outside_union=[]`。
- 因此 beta 当前没有任何“落在 live ∪ rollback 闭包之外”的 wave3 文件可删；本支也**不向 beta 推送/合并**，不重演 6093 的强合风险。
- 6146 的 25/25 在当前 beta 依然成立（live 25/25；两套保留闭包各 25/25，均无 MISSING）。

## 6. 逐文件证据（main 的 18 个 wave3）

`mainBZ` = 属于 `wave3-app-BZUnn3qe.js` 旧闭包；`bLive/bChu/bCQ` = 属于 beta 上述三套闭包；`非 reports 引用` = `public/assets` 之外、`reports/` 之外的文本引用。

| 文件 | 字节 | sha256[:16] | mainBZ | bLive | bChu | bCQ | 非 reports 引用 | 判定 |
|---|---:|---|---:|---:|---:|---:|---|---|
| `wave3-app-BZUnn3qe.js` | 1,008,605 | `d371944c53e6d4d3` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-anthropic-messages-C1tXVG-4.js` | 217,841 | `c6d5fb5427039881` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-classifier-shared-B-bWC2Tz.js` | 1,946 | `a7ceec046739521b` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-client-TztknZZ0.js` | 395,873 | `873783a93442d2eb` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-github-copilot-headers-DJz8daDq.js` | 11,884 | `aa1b7b9792d7cb65` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-google-generative-ai-8j36H4iY.js` | 478,007 | `121117d840f828a0` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-node.browser-CW9JMCPE.js` | 2,136 | `54d242264d9bde89` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-node.browser-JjWe8nZZ.js` | 574 | `9e3a2b2018219292` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-openai-completions-C88tp7fT.js` | 24,464 | `f5745b2420f07ff6` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-openai-decisions-6h-ynDK8.js` | 3,290 | `830dd135b51e0a1e` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-openai-prompt-cache-h_V5PL7P.js` | 118 | `8faa62192fa29341` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-openai-responses-BzwsQaaP.js` | 20,877 | `3cf799bcd718d4df` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-openrouter-cost-Dn0t07DV.js` | 608 | `7480ab4f5e1a03fe` | 是 | 是 | 是 | 是 | 无 | **保留** |
| `wave3-app-openrouter-images-e8kVR47-.js` | 2,422 | `bec68894e498e852` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-provider-retry-CYnCh6O4.js` | 3,739 | `f2bc703afe1b77af` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-sanitize-unicode-cmozpu7l.js` | 125 | `b5693701f50d13c5` | 是 | 是 | 是 | 是 | 无 | **保留** |
| `wave3-app-transform-messages-BAjXbwET.js` | 10,307 | `e7886a9b5d2ce3c1` | 是 | 否 | 否 | 否 | 无 | **删除** |
| `wave3-app-typesafe-system-one-CfS6aosh.js` | 3,634 | `f2c98b842de2468a` | 是 | 否 | 否 | 否 | 无 | **删除** |

补充证据：

- 旧闭包完整性：`BZ missing refs: []`（18/18 闭合）。
- 16 个待删文件对旧闭包之外 51 个 asset 的交叉引用检查：`referenced_outside_old_closure []`。
- 2 个保留文件与 beta 同名文件 sha256 完全相同（逐字节一致）。
- 16 个待删文件在 `reports/` 历史文本中仍有文件名出现，这是历史记录，不是运行时/CI 引用。

## 7. 保留项与理由

| 类别 | 数量 | 理由 |
|---|---:|---|
| beta 共享 wave3 chunk | 2 | 在 beta live + 两套保留闭包中，且逐字节相同 |
| `index-*.js` | 47 | 现行入口、上一 live/README 回滚、CI/回测 fixture、补丁脚本固定引用 |
| `index-7282b95bd7.css` | 1 | 现行入口页样式 |
| `pi-logger*.js` / `pi-log-viewer.js` / `pi-tiktoken.js` | 4 | 入口/日志页/运行时引用 |
| `catalog-data-v3.js` | 1 | 现行 index 闭包成员 |
| `long-task-evidence.json` | 1 | 脚本引用 |
| `providers/` | 45 | 运行时动态加载的 provider 元数据 |

## 8. 测试

| 检查 | 确切命令 | 结果（原文节选，脱敏） |
|---|---|---|
| 类型检查 | `npm run typecheck:app` | `TYPECHECK_RC=0`（无错误输出） |
| 全量 Wave3 套件 | `OUT=/tmp/oa-assets-2133/full-suite bash tests/run_oa_wave3_full_suite.sh` | rc=1；`# tests 786` / `# pass 783` / `# fail 1` / `# skipped 2` |
| 失败项定位 | `rg -n '^not ok' /tmp/oa-assets-2133/full-suite.log` | `not ok 412 - P5 no asset/build-surface rollback rode along with the relink` |
| 基线对照 | `git diff origin/main -- public/index.html` | 无输出（本支未改 index.html） |

P5 断言要求 `index.html` 的 module 入口匹配 `wave3-app-*.js`，而 main 当前入口是 `index-5285dcbc10.js`。该失败在 main 上已存在，与本支删除无关（本支未动 index.html，也未删其闭包文件）。

## 9. 冒烟

| 模块 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| 静态服务真启动 + 真 HTTP 取 | `python3 /tmp/oa-assets-2133/http_smoke.py`（`ThreadingHTTPServer` 真监听 `127.0.0.1:<ephemeral>`，`SimpleHTTPRequestHandler --directory public`，`urllib` 真取） | `GET /index.html -> 200 bytes=3247`；`GET /logs.html -> 200 bytes=4550`；`GET /favicon.1e6bda1f.ico -> 200`；`GET /assets/index-7282b95bd7.css -> 200 bytes=55584`；`GET /assets/pi-logger-c5fd8d090d.js -> 200 bytes=7778`；`GET /assets/pi-log-viewer.js -> 200 bytes=4900`；`GET /assets/catalog-data-v3.js -> 200 bytes=140285`；`GET /assets/index-5285dcbc10.js -> 200 bytes=855313 sha256=5285dcbc105945681798ac32d880dbc9083393039a23eb35c18f8a8b71d06707`；`closure_entry=index-5285dcbc10.js closure_files=2 all_200=True missing=[]`；保留 chunk `openrouter-cost-Dn0t07DV.js -> 200`、`sanitize-unicode-cmozpu7l.js -> 200`；已删抽查 `BZUnn3qe.js -> 404`、`client-TztknZZ0.js -> 404`、`google-generative-ai-8j36H4iY.js -> 404`、`node.browser-CW9JMCPE.js -> 404` |
| 真构建（补充） | `npm run build:wave3 -- --outDir /tmp/oa-assets-2133/build` | `BUILD_RC=0`；`✓ built in 29.51s`；产出 25 个 `wave3-app-*` |

冒烟是真实 HTTP 服务与真实取回，不是 unit/build mock；构建作为补充交叉检查。

## 10. 新问题

- **无阻断新问题。**
- 观察 1（pre-existing，非本支引入）：main 的 P5 测试失败，因为 committed 入口是 `index-5285dcbc10.js` 而测试期望 `wave3-app-*.js`。影响：main 全量套件恒为 783/786；建议由 owner 决定是对齐 main 入口还是调整该断言。
- 观察 2（策略观察）：`beta=884f895` 现保留 3 套完整 25 文件闭包（共 63 个 wave3）。若产品策略只是“现行 + 一套回滚”，后续可再退役一整套 25 个；但这需要策略决定，不属于本支的“确证陈旧”范围，本支不动 beta。

## 11. 结算

- Marker：`ONE-AGENT-ASSETS-WAVE3-CLEANUP-DONE`
- 分支：`fix/one-agent-assets-wave3-cleanup-20261218`
- 删除：16 个 wave3 bundle，2,185,717 B；保留：2 个 beta 共享 chunk，733 B
- 未动：`index-*`（47 JS + 1 CSS）、`pi-*`、`catalog-data-v3.js`、`long-task-evidence.json`、`providers/`
- 测试：typecheck rc=0；全量套件 786 tests / 783 pass / 1 pre-existing fail / 2 skip
- 冒烟：真实 HTTP 服务；live 入口 200 + 闭包 2/2 全 200；保留 chunk 200；已删抽查 404；真构建 rc=0（25 chunks）
- 最终远端头：推送后以 `git ls-remote` 自核，并写入 `lane_notify done`。
