# one-agent Wave3 assets 陈旧 bundle 清理（2026-12-18）

- 分支：`fix/one-agent-wave3-assets-cleanup-20261218`
- Marker：`ONE-AGENT-WAVE3-ASSETS-CLEANUP-DONE`
- 基线：`beta=120a2f3c71c4053f73b71d1c89ab93dc31e0efe8`（fresh 重核；不直推 beta/main）
- 隔离 clone：`/work/one-agent-lane-nup-20261218`
- 临时目录：`/tmp/lane-nup-20261218/`
- Gate0：hostname=`b7cb35e6d9d7`（非 `hcss-ecs-47d5`）；`/work` 存在；`/work/one-agent` 为 git 仓；`insteadOf` 已把 `https://github.com/` 重写到 `https://code.stickland.top/v1/cred/v1/git/git/github/`；`df` 可用 106G（≥20G）。**PASS**。
- lane_notify：Gate0 通过后已发 `start`。

## 1. 结论

**删除 0 个文件。** 在 `beta=120a2f3` 上 fresh 复算：`public/index.html` 的现行入口闭包为 **25** 个 wave3 文件；另有一套保留的回滚闭包（上一 live 入口 `wave3-app-CQfSJAWS.js`）**25** 个，两者共享 **6** 个。并集 `25+25-6 = 44`，正好等于 `public/assets/wave3-app-*` 总数 44，`outside_union=[]`。没有任何落在“现行闭包 ∪ 一套回滚闭包”之外的 wave3 bundle，因此没有可安全删除项；按任务“拿不准保留并报告”，本支不动任何资产。

`index-*.js`（42 个）与 `index-7282b95bd7.css`（1 个）不是可删的陈旧运行时 bundle：前者被 CI/deploy、回测 fixture、补丁脚本固定引用，后者是现行入口页样式。其余运行时资产（`pi-*`、`catalog-data-v3.js`、`long-task-evidence.json`、`providers/`）也仍被入口/动态 import/测试引用。

## 2. 入口、闭包与逐文件判定

真实命令与输出：

```console
$ python3 scripts/wave3_entry.py resolve --index public/index.html
wave3-app-CHuEiZOY.js

$ grep -n 'type="module"' public/index.html
42:    <script type="module" crossorigin src="/assets/wave3-app-CHuEiZOY.js"></script>

$ sha256sum public/assets/wave3-app-CHuEiZOY.js public/assets/wave3-app-CQfSJAWS.js
46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629  public/assets/wave3-app-CHuEiZOY.js
4907f949cd158472bbe4fd4b334bb46f3f80e4245480f13aa8ddd35741d61e45  public/assets/wave3-app-CQfSJAWS.js
```

闭包算法（只读；从入口递归匹配 `wave3-app-*.(js|css|wasm)` 引用，任一引用缺失会打印 MISSING）：

```text
current 25 rollback 25 shared 6 union 44 allw 44
outside_union []
current_missing [] rollback_missing []
```

逐文件判定（44 个 wave3 全部有归属）：

| 类别 | 数量 | 判定 | 依据 |
|---|---:|---|---|
| 现行入口闭包 | 25 | 保留 | `public/index.html:42` → `wave3-app-CHuEiZOY.js` 传递可达；冒烟 25/25 HTTP 200 |
| 回滚闭包独有 | 19 | 保留（一套回滚） | 上一 live 入口 `wave3-app-CQfSJAWS.js` 的完整闭包；`reports/one-agent-beta-preflight-20261218/report.md` 已确认“不是无名陈旧文件” |
| 两套共享 | 6 | 保留 | `wave3-app-openai-prompt-cache-BmLgioFH.js`、`wave3-app-openrouter-cost-Dn0t07DV.js`、`wave3-app-openrouter-finish-reason-B-VQjVdQ.js`、`wave3-app-portable-BmMaWIJD.js`、`wave3-app-quickjs-DxHHhBGO.wasm`、`wave3-app-sanitize-unicode-cmozpu7l.js` |
| **删除** | **0** | — | 无 `outside_union` 文件 |

现行闭包 25：

`wave3-app-CHuEiZOY.js`、`wave3-app-adapters-BTV-sEcx.js`、`wave3-app-anthropic-messages-rfWHXdxR.js`、`wave3-app-classifier-shared-Bpv3TTgi.js`、`wave3-app-github-copilot-headers-Ben9Z35M.js`、`wave3-app-google-generative-ai-D72ixob0.js`、`wave3-app-json-request-D_tBk58d.js`、`wave3-app-node.browser-7uSrLbFX.js`、`wave3-app-node.browser-BMC7zY8I.js`、`wave3-app-openai-completions-Cf9qDHwM.js`、`wave3-app-openai-decisions-BXX3L_7G.js`、`wave3-app-openai-prompt-cache-BmLgioFH.js`、`wave3-app-openai-responses-ptSGG9Fk.js`、`wave3-app-openrouter-chat-images-Cvcyzf8q.js`、`wave3-app-openrouter-cost-Dn0t07DV.js`、`wave3-app-openrouter-finish-reason-B-VQjVdQ.js`、`wave3-app-openrouter-images-DcnZEvHS.js`、`wave3-app-openrouter-images-shared-CmCxnGZ9.js`、`wave3-app-opfs-Ci6MTopw.js`、`wave3-app-portable-BmMaWIJD.js`、`wave3-app-provider-retry-eXWrC6JW.js`、`wave3-app-quickjs-DxHHhBGO.wasm`、`wave3-app-sanitize-unicode-cmozpu7l.js`、`wave3-app-transform-messages-BKwnK_AI.js`、`wave3-app-typesafe-system-one-xQmVOrUI.js`

回滚闭包独有 19：`wave3-app-CQfSJAWS.js`、`wave3-app-adapters-CwfDy8CA.js`、`wave3-app-anthropic-messages-BJMb0E30.js`、`wave3-app-classifier-shared-eXiMW6nt.js`、`wave3-app-github-copilot-headers-CZvSFKVg.js`、`wave3-app-google-generative-ai-BZD0mdn7.js`、`wave3-app-json-request-DVM2NUBh.js`、`wave3-app-node.browser-CJvDI533.js`、`wave3-app-node.browser-COS9Nruu.js`、`wave3-app-openai-completions-DUHU2N7m.js`、`wave3-app-openai-decisions-_j0CeHeT.js`、`wave3-app-openai-responses-BbqfWgsV.js`、`wave3-app-openrouter-chat-images-BDdVZNSb.js`、`wave3-app-openrouter-images-BC3XRC47.js`、`wave3-app-openrouter-images-shared-BMVhN2hG.js`、`wave3-app-opfs-BVtpfDQp.js`、`wave3-app-provider-retry-Bl17_TPo.js`、`wave3-app-transform-messages-Caf2tmod.js`、`wave3-app-typesafe-system-one-DdKUN0SQ.js`

补充：现行入口里出现的 wave3 文件名集合与闭包集合**完全相等**（`raw mentioned=25, raw not in closure=[], closure not raw-mentioned=[]`），未发现 `import("wave3-app-" + x)` 这类拼接动态引用。

## 3. 删前/删后清单对照

```console
$ (cd public/assets && sha256sum wave3-app-* | sort -k2) > manifest-before.txt
$ wc -l manifest-before.txt
44 manifest-before.txt
$ cp manifest-before.txt manifest-after.txt
$ diff manifest-before.txt manifest-after.txt
（无输出）
DIFF_EMPTY (0 deletions)
```

清单为 44 行 `sha256  文件名`；本次决策为 0 删除，删前删后逐行 identical。

## 4. 构建与源码一致性（新观察）

在 beta 检出上真实构建：

```console
$ npm run build:wave3 -- --outDir /tmp/lane-nup-20261218/build
✓ built in 34.89s
BUILD_RC=0
$ sha256sum /tmp/lane-nup-20261218/build/assets/wave3-app-DqWKKpuX.js
4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
```

- 本次源码构建入口为 `wave3-app-DqWKKpuX.js`（25 个 wave3 文件），与 committed live 入口 `wave3-app-CHuEiZOY.js` **不同名同内容**。原因：beta 在 `1fe8dd7` 之后又合入 `c0e6c73`（compaction context token 计数修正），源码已前进，committed bundle 相应落后。
- 新构建闭包与现行闭包、回滚闭包各只共享 6 个稳定 chunk；若下次发布把新闭包复制进 `public/assets`，将出现第三套（预计 wave3 总数 63）。这是既有“发布不自动 prune”观察的延续，不是本支引入。
- 本支**不切换** `public/index.html` 入口（清理任务，不发布），也不提交构建产物。

## 5. 测试

| 检查 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck:app` | RC=0，无错误输出 |
| 构建入口选择回归 | `OUT=/tmp/lane-nup-20261218/build-entry-tests bash tests/run_oa_wave3_build_entry_selection_20261215.sh` | RC=0；`# tests 4` / `# pass 4` / `# fail 0` |
| 全量 Wave3 套件 | `OUT=/tmp/lane-nup-20261218/full-build bash tests/run_oa_wave3_full_suite.sh` | 无失败（RC=0）；`# tests 688` / `# pass 687` / `# fail 0` / `# skipped 1` |

## 6. 冒烟

| 模块 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| 前端真构建 | `npm run build:wave3 -- --outDir /tmp/lane-nup-20261218/build` | RC=0；`✓ built in 34.89s`；入口 `wave3-app-DqWKKpuX.js`（见 §4） |
| 静态真启动入口 + 全闭包 HTTP 真取 | `python3 -m http.server` 等价：Python `ThreadingHTTPServer` 真监听 `127.0.0.1:8914 --directory public`，脚本 `/tmp/lane-nup-20261218/http_smoke.py` 用 `urllib` 真取 | `index_status=200 entry=/assets/wave3-app-CHuEiZOY.js`；`bundle_status=200 bytes=6726960 sha256=46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629`；`closure_files=25 all_200=True missing_current=[]`；`rollback_entry=wave3-app-CQfSJAWS.js rollback_closure_files=25 all_200=True missing_rollback=[]`；`/logs.html 200`、`/favicon.1e6bda1f.ico 200`、`/assets/index-7282b95bd7.css 200`、`/assets/pi-logger-c5fd8d090d.js 200`、`/assets/pi-log-viewer.js 200` |
| 删前删后清单对照 | 见 §3 | `diff` 无输出，44/44 identical |

说明：本环境无 Chromium/Playwright/Firefox 二进制；冒烟使用真实静态 HTTP 服务并真实取回入口与全部闭包资源（非 unit/build mock）。

## 7. 新问题

- 非阻断观察：`beta=120a2f3` 源码构建已产出新入口 `wave3-app-DqWKKpuX.js`（sha256 `4adcfbcc…8f56`），committed live 入口仍是 `CHuEiZOY`。部署走 CI 重建并切换入口，线上不会原样使用 committed 旧入口；但 committed 状态有滞后，且下次发布会再累积一套闭包。建议发布后以“当时上一入口”为 keep 清理更老闭包。
- 无阻断问题；本支 0 删除。

## 8. 结算

`ONE-AGENT-WAVE3-ASSETS-CLEANUP-DONE | fix/one-agent-wave3-assets-cleanup-20261218@最终远端头（推送后 ls-remote 复核） | 删除 0：wave3 44 = 现行闭包 25 + 回滚独有 19 + 共享 6，outside_union=[] | 保留 index-*.js 42（CI/回测 fixture）+ index css 1 + 运行时资产 | 测试: typecheck rc0; build-entry 4/4; full suite 688 tests/687 pass/0 fail/1 skip | 冒烟: 真构建 rc0 (新入口 DqWKKpuX sha 4adcfb…8f56); http.server 真取 index 200 + live bundle 200 (CHuEiZOY sha 46237a…6629) + 现行闭包 25/25 + 回滚闭包 25/25 全 200; 删前删后 manifest 44/44 identical | 新问题: 无阻断（观察: committed bundle 落后源码、发布仍会累积闭包）`
