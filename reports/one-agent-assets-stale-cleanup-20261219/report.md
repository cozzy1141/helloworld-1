# one-agent public/assets 陈旧 wave3 bundle 清理（2026-12-19）

> **Rebase note (2026-12-19, `OA-ASSETS-REBASE-DONE`):** 本报告已从原 main 基线 rebase 到 `beta=e158376`。在 beta 上重算 live/rollback 闭包后，并集覆盖全部 63 个 wave3 文件，闭包外无可删文件，因此 rebase 后分支不删除任何 asset，`public/` 与 beta 完全一致。下文的删除表只记录原始 main 基线的分析，rebase 后的结论见 `reports/one-agent-assets-rebase-20261219/report.md`。

- 分支：`fix/one-agent-assets-stale-cleanup-20261219`
- Marker：`OA-ASSETS-STALE-CLEANUP-DONE`
- 基线：`origin/main=666b198`；交叉核对 `origin/beta=e158376`（远端实取，未推送）
- 隔离 worktree：`/work/oa-assets-20261219-01a28a62`（会话唯一后缀 `01a28a62`）
- 会话临时目录：`/tmp/oa-assets-20261219-01a28a62`
- 背景：PLAN §7；6093 教训（勿删 beta live 闭包）；前次同类清理 `fix/one-agent-assets-wave3-cleanup-20261218`

## 1. 结论

**删除 16 个陈旧 wave3 bundle（2,185,717 B）；保留 2 个与 beta live/rollback 闭包共享的 chunk（733 B）。**

- main 的 18 个 `wave3-app-*` 构成一个旧闭包（根 `wave3-app-BZUnn3qe.js`，19 个文件 = 18 wave3 + `providers/compat/meta.json`）。
- 16 个待删文件：不在 main live 闭包、不在 main 回滚闭包、不在 beta 三套闭包并集、非 CI pin、`public/assets` 之外无文本引用、旧闭包之外无 asset 引用。
- 2 个保留文件同时属于 beta 的三套闭包（live + 两套保留），且与 beta 同名文件逐字节相同（sha256 相同）。
- 未删除任何 `index-*.js` / `index-7282b95bd7.css` / `pi-*` / `catalog-data-v3.js` / `providers/`。

## 2. Gate0（正向核验）

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `0c27c2933f4f`（非 `hcss-ecs-47d5`） | PASS |
| `/work` | 存在 | PASS |
| `/work/one-agent/.git` | `git rev-parse --show-toplevel` → `/work/one-agent` | PASS |
| remote | `origin https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → broker `https://code.stickland.top/v1/cred/v1/git/git/github/` | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 106G（≥20G） | PASS |

未使用匿名 clone；凭据由 capability broker 提供，本报告不回显任何 token。

## 3. 隔离与复现

从 `/work/one-agent` 以 `origin/main` 建 worktree：

```
git worktree add -b fix/one-agent-assets-stale-cleanup-20261219 \
  /work/oa-assets-20261219-01a28a62 origin/main
```

beta 只读交叉核对（不切分支、不推送）：

```
git fetch origin beta
git archive origin/beta public | tar -x -C /tmp/oa-assets-20261219-01a28a62/beta_extract
python3 reports/one-agent-assets-stale-cleanup-20261219/audit_decision.py \
  --beta-public /tmp/oa-assets-20261219-01a28a62/beta_extract/public \
  --beta-commit e158376f8538e55df7c85e4b5a76ccac1ad6c445 \
  --out /tmp/oa-assets-20261219-01a28a62/evidence_pre_delete.json
```

## 4. 闭包定义与算法

只读递归：从入口开始，读取同目录 asset 文本，匹配所有现存 asset basename，直到不再新增。
保守口径：任何文本命中都算边（只会多保留，不会少保留）。脚本：

- `audit_assets.py`：引用图 / live 闭包 / wave3 极大闭包。
- `audit_decision.py`：合并 main live、main 回滚、beta 闭包并集、CI pin、外部文本引用，输出逐文件决策。
- 原始证据：`evidence-pre-delete.json`、`evidence-post-delete.json`。

## 5. main 的 live / 回滚闭包

| 类别 | 入口 | 闭包文件数 | 含 wave3 |
|---|---|---:|---:|
| live | `public/index.html` | 7 | 0 |
| live | `public/logs.html` | 2 | 0 |
| 回滚（上一 live） | `public/assets/index-839347bd86.js` | 4 | 0 |
| 回滚（README 记录） | `public/assets/index-bae96fb698.js` | 4 | 0 |

`index.html` 的 module 入口是 `index-5285dcbc10.js`（非 wave3）。本支未改 `index.html`
（`git diff origin/main -- public/index.html` 无输出）。

## 6. beta 交叉核对（直接回应 6093 警示）

`beta=e158376` 的 `public/assets` 有 63 个 `wave3-app-*`。从每个 wave3 文件求闭包并按集合去重，
得到 3 套极大闭包，各 26 个文件（25 wave3 + 1 个 provider JSON）：

| 套 | 代表文件 | 文件数 |
|---|---|---:|
| live | `wave3-app-DqWKKpuX.js`（beta `index.html` 入口） | 26 |
| 保留 A | `wave3-app-CHuEiZOY.js` | 26 |
| 保留 B | `wave3-app-CQfSJAWS.js` | 26 |

三套并集覆盖全部 63 个 wave3，`wave3_outside_union=[]`。本支删除集与 beta 并集交集为空
（`delete_intersect_beta_union=[]`），不重演 6093 的强合删 live 闭包风险。
本支不向 beta 推送/合并。

## 7. 逐文件决策（main 的 18 个 wave3）

`beta并集` / `main live` / `main回滚` 三列均为闭包成员判定。

| 文件 | 字节 | sha256[:16] | beta并集 | main live | main回滚 | 判定 |
|---|---:|---|---:|---:|---:|---|
| `wave3-app-BZUnn3qe.js` | 1,008,605 | `d371944c53e6d4d3` | 否 | 否 | 否 | **删除** |
| `wave3-app-anthropic-messages-C1tXVG-4.js` | 217,841 | `c6d5fb5427039881` | 否 | 否 | 否 | **删除** |
| `wave3-app-classifier-shared-B-bWC2Tz.js` | 1,946 | `a7ceec046739521b` | 否 | 否 | 否 | **删除** |
| `wave3-app-client-TztknZZ0.js` | 395,873 | `873783a93442d2eb` | 否 | 否 | 否 | **删除** |
| `wave3-app-github-copilot-headers-DJz8daDq.js` | 11,884 | `aa1b7b9792d7cb65` | 否 | 否 | 否 | **删除** |
| `wave3-app-google-generative-ai-8j36H4iY.js` | 478,007 | `121117d840f828a0` | 否 | 否 | 否 | **删除** |
| `wave3-app-node.browser-CW9JMCPE.js` | 2,136 | `54d242264d9bde89` | 否 | 否 | 否 | **删除** |
| `wave3-app-node.browser-JjWe8nZZ.js` | 574 | `9e3a2b2018219292` | 否 | 否 | 否 | **删除** |
| `wave3-app-openai-completions-C88tp7fT.js` | 24,464 | `f5745b2420f07ff6` | 否 | 否 | 否 | **删除** |
| `wave3-app-openai-decisions-6h-ynDK8.js` | 3,290 | `830dd135b51e0a1e` | 否 | 否 | 否 | **删除** |
| `wave3-app-openai-prompt-cache-h_V5PL7P.js` | 118 | `8faa62192fa29341` | 否 | 否 | 否 | **删除** |
| `wave3-app-openai-responses-BzwsQaaP.js` | 20,877 | `3cf799bcd718d4df` | 否 | 否 | 否 | **删除** |
| `wave3-app-openrouter-cost-Dn0t07DV.js` | 608 | `7480ab4f5e1a03fe` | 是 | 否 | 否 | **保留** |
| `wave3-app-openrouter-images-e8kVR47-.js` | 2,422 | `bec68894e498e852` | 否 | 否 | 否 | **删除** |
| `wave3-app-provider-retry-CYnCh6O4.js` | 3,739 | `f2bc703afe1b77af` | 否 | 否 | 否 | **删除** |
| `wave3-app-sanitize-unicode-cmozpu7l.js` | 125 | `b5693701f50d13c5` | 是 | 否 | 否 | **保留** |
| `wave3-app-transform-messages-BAjXbwET.js` | 10,307 | `e7886a9b5d2ce3c1` | 否 | 否 | 否 | **删除** |
| `wave3-app-typesafe-system-one-CfS6aosh.js` | 3,634 | `f2c98b842de2468a` | 否 | 否 | 否 | **删除** |

补充：

- 旧闭包完整性：从 `BZUnn3qe.js` 出发 19/19 闭合，无 MISSING。
- 16 个待删文件对旧闭包之外 asset 的入引用：`[]`。
- 16 个待删文件在 `reports/` 历史文本中仍有出现（历史记录，非运行时/CI 引用）。
- `BZUnn3qe.js` 曾在 2026-12-05 前后的生产报告中作为旧 live 出现，已被后续入口取代；
  当前 main/CI/README 均无引用，故按陈旧处理。

## 8. 删后验证

### 8.1 真实构建

```
npm run build:wave3 -- --outDir /tmp/oa-assets-20261219-01a28a62/build --emptyOutDir
```

结果原文（节选）：`BUILD_RC=0`、`✓ built in 12.23s`；产出 25 个 `wave3-app-*`（24 JS + 1 wasm）。
完整日志：`build-wave3.log`。

### 8.2 真起静态服务 + 真 HTTP 冒烟

```
python3 reports/one-agent-assets-stale-cleanup-20261219/smoke_http.py --public public
```

结果原文（去掉服务器访问行，完整见 `smoke-http.log`）：

```
server=http://127.0.0.1:36233 public=/work/oa-assets-20261219-01a28a62/public
GET /index.html -> 200 bytes=3247
GET /logs.html -> 200 bytes=4550
GET /assets/index-5285dcbc10.js -> 200 bytes=855313 sha256=5285dcbc105945681798ac32d880dbc9083393039a23eb35c18f8a8b71d06707
GET /assets/index-7282b95bd7.css -> 200 bytes=55584 sha256=8998a78f9c348ab572a32509f7410df176280fea600b39cfbcf559a6b7f96d4e
GET /assets/pi-logger-c5fd8d090d.js -> 200 bytes=7778 sha256=797ccdc5bbb5a2a140598385b029fc29244894790decd66bc6f72fb67f0dcbc5
GET /favicon.1e6bda1f.ico -> 200 bytes=139538 sha256=1e6bda1fa803d42d35e86e900cf8b8307870f017c5e42af13c58ffeab1ebcbef
GET /assets/pi-log-viewer.js -> 200 bytes=4900 sha256=7d0783aa27c2293ddbee5afa5bb3f86969ec871c0873d2a6285bbc397961b82f
GET /assets/catalog-data-v3.js -> 200 bytes=140285 sha256=149aa77d2cc9fc9ff658fd78622ff902e752edb2f8b2aa8bf473f9d26d32aca9
KEPT GET /assets/wave3-app-openrouter-cost-Dn0t07DV.js -> 200 bytes=608
KEPT GET /assets/wave3-app-sanitize-unicode-cmozpu7l.js -> 200 bytes=125
DELETED GET /assets/wave3-app-BZUnn3qe.js -> 404
DELETED GET /assets/wave3-app-client-TztknZZ0.js -> 404
DELETED GET /assets/wave3-app-google-generative-ai-8j36H4iY.js -> 404
DELETED GET /assets/wave3-app-node.browser-CW9JMCPE.js -> 404
entry_refs={'/index.html': ['/assets/index-5285dcbc10.js', '/assets/index-7282b95bd7.css', '/assets/pi-logger-c5fd8d090d.js', '/favicon.1e6bda1f.ico'], '/logs.html': ['/assets/pi-log-viewer.js']}
unresolved_text_refs=['one-agent-skills-v2.js', 'progressive-skills.js'] (not real assets; excluded from closure)
closure_assets=5 traversed=6 all_200=True missing=[]
```

说明：`ThreadingHTTPServer` 真监听 `127.0.0.1` 临时端口，`SimpleHTTPRequestHandler --directory public`，
`urllib` 真取；不是 unit/build mock。`unresolved_text_refs` 是 bundle 内文档示例文本
（仓库中不存在这两个文件），不是运行时资源，故不计入闭包。

### 8.3 类型检查与全量套件（补充）

| 检查 | 命令 | 结果原文 |
|---|---|---|
| app 类型检查 | `npm run typecheck:app` | `TYPECHECK_RC=0`（无错误输出） |
| 全量 Wave3 套件 | `OUT=/tmp/oa-assets-20261219-01a28a62/full-suite bash tests/run_oa_wave3_full_suite.sh` | `# tests 786` / `# pass 783` / `# fail 1` / `# skipped 2` |

唯一失败：`not ok 412 - P5 no asset/build-surface rollback rode along with the relink`。
该断言要求 `public/index.html` 的 module 入口为 `wave3-app-*.js`，而 main 当前入口是
`index-5285dcbc10.js`；本支未改 `index.html`，属 pre-existing，与本次删除无关。

### 8.4 删后一致性

`evidence-post-delete.json`：

- `delete_intersect_beta_union=[]`、`delete_intersect_main_live=[]`、`delete_intersect_main_rollback=[]`
- `all_delete_missing=true`（16 个均已不存在）
- `all_keep_intact=true`（2 个保留文件 sha256 与删前一致）

## 9. 新问题

- **无阻断新问题。**
- 观察 1（pre-existing，非本支引入）：main 的 P5 测试失败，因为 committed 入口是
  `index-5285dcbc10.js` 而测试期望 `wave3-app-*.js`。全量套件因此恒为 783/786。
  建议 owner 决定是对齐 main 入口还是调整该断言。
- 观察 2（策略观察）：beta 现有 3 套完整闭包（63 个 wave3）。若产品策略只保留
  “现行 + 一套回滚”，后续可再退役一整套；这需要策略决定，本支不动 beta。
- 观察 3（非问题，透明记录）：bundle 文档文本含 `one-agent-skills-v2.js` /
  `progressive-skills.js` 示例引用，但仓库中无这两个文件，冒烟已按非运行时引用排除。

## 10. 结算

- Marker：`OA-ASSETS-STALE-CLEANUP-DONE`
- 分支：`fix/one-agent-assets-stale-cleanup-20261219`
- 删除：16 个 wave3 bundle，2,185,717 B
- 保留：2 个 beta 共享 chunk，733 B
- 未动：`index-*`、`pi-*`、`catalog-data-v3.js`、`long-task-evidence.json`、`providers/`
- 构建：rc=0，25 个 wave3 产物
- 冒烟：真实 HTTP；入口/闭包全 200，`missing=[]`；保留 chunk 200；已删抽查 404
- 类型检查：rc=0；全量套件：786 tests / 783 pass / 1 pre-existing fail / 2 skip
- 合并：未合并 beta，未直推 main/beta；本分支推送后由 `git ls-remote` 自核头部。
