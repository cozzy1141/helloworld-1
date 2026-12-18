# one-agent 陈旧 bundle 清理（2026-12-18）

- 分支：`fix/one-agent-stale-bundle-cleanup-20261218`
- marker：`ONE-AGENT-STALE-BUNDLE-CLEANUP-DONE`
- 基线：`beta=08e862d`（`08e862dd0c361937356adfd7ca19e6d3ca8740ff`）
- 隔离 clone：`/tmp/lane-one-agent-stale-bundle-20261218/repo`
- Gate0：hostname=`fa2a629923d6`（非 `hcss-ecs-47d5`）；`/work/one-agent` 仅有 `.pi`、无 `.git`，按现网预期状态处理，不早退；`df` 可用 107G（≥20G）；`git config --global --get-regexp insteadOf` 已有 GitHub broker rewrite；隔离 clone 成功且 `git ls-remote origin beta` 有头。**PASS**。
- lane_notify：Gate0 通过后已发 `start`。

## 1. 结论

**删除 0 个文件。** 当前入口闭包（25）与保留的一套回滚闭包（25，和前者共享 6）的并集是 44 个，正好等于 `public/assets/wave3-app-*` 总数；没有落在“当前引用 ∪ 一套回滚”之外的 wave3 陈旧文件，因此没有可安全删除项。

`index-*.js` 不是可删的陈旧运行时 bundle：它们是 CI/回测/补丁脚本仍固定的历史 fixture（42 个中 34 个由 `tests/fixtures/legacy-index/` 软链，其余 8 个分别由 deploy.yml、测试/补丁脚本或 README 引用）。其余非 bundle 资产也仍被入口、动态 import 或测试引用。按任务约定“若已无陈旧 bundle，推报告分支说明核实结果”，本支只新增本报告。

## 2. 入口、闭包与引用证据

当前入口（真实命令与输出）：

```console
$ python3 scripts/wave3_entry.py resolve --index public/index.html
wave3-app-CHuEiZOY.js
```

入口与回滚入口校验和：

```console
$ sha256sum public/assets/wave3-app-CHuEiZOY.js public/assets/wave3-app-CQfSJAWS.js
46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629  public/assets/wave3-app-CHuEiZOY.js
4907f949cd158472bbe4fd4b334bb46f3f80e4245480f13aa8ddd35741d61e45  public/assets/wave3-app-CQfSJAWS.js
```

闭包算法（只读；从入口递归匹配 `wave3-app-*.(js|wasm)` 引用，任一引用缺失会打印 MISSING）：

```bash
python3 - <<'PY'
import re, os
d='public/assets'
pat=re.compile(r'["\'\(]?(?:\./)?((?:wave3-app-|index-|pi-)[A-Za-z0-9_.\-]+\.(?:js|css|wasm))')
def closure(entry):
    seen=set(); stack=[entry]
    while stack:
        f=stack.pop()
        if f in seen: continue
        seen.add(f)
        p=os.path.join(d,f)
        if not os.path.exists(p): print('MISSING', f); continue
        if f.endswith(('.js','.css')):
            for g in pat.findall(open(p,encoding='utf-8',errors='replace').read()):
                if g not in seen: stack.append(g)
    return seen
cur=closure('wave3-app-CHuEiZOY.js')
rb=closure('wave3-app-CQfSJAWS.js')
allw={f for f in os.listdir(d) if f.startswith('wave3-app-')}
print('current_only',len(cur-rb),'rollback_only',len(rb-cur),'shared',len(cur&rb),
      'union',len(cur|rb),'all_wave3',len(allw),'outside_union',sorted(allw-(cur|rb)))
PY
```

实际输出：

```text
current_only 19 rollback_only 19 shared 6 union 44 all_wave3 44 outside_union []
```

### 2.1 当前入口独有（19，必留）

`wave3-app-CHuEiZOY.js`、`wave3-app-adapters-BTV-sEcx.js`、`wave3-app-anthropic-messages-rfWHXdxR.js`、`wave3-app-classifier-shared-Bpv3TTgi.js`、`wave3-app-github-copilot-headers-Ben9Z35M.js`、`wave3-app-google-generative-ai-D72ixob0.js`、`wave3-app-json-request-D_tBk58d.js`、`wave3-app-node.browser-7uSrLbFX.js`、`wave3-app-node.browser-BMC7zY8I.js`、`wave3-app-openai-completions-Cf9qDHwM.js`、`wave3-app-openai-decisions-BXX3L_7G.js`、`wave3-app-openai-responses-ptSGG9Fk.js`、`wave3-app-openrouter-chat-images-Cvcyzf8q.js`、`wave3-app-openrouter-images-DcnZEvHS.js`、`wave3-app-openrouter-images-shared-CmCxnGZ9.js`、`wave3-app-opfs-Ci6MTopw.js`、`wave3-app-provider-retry-eXWrC6JW.js`、`wave3-app-transform-messages-BKwnK_AI.js`、`wave3-app-typesafe-system-one-xQmVOrUI.js`

引用证据：`public/index.html:42` 的 module 入口是 `wave3-app-CHuEiZOY.js`；上面 19 个均从它传递可达。

### 2.2 回滚闭包独有（19，保留一套回滚）

`wave3-app-CQfSJAWS.js`、`wave3-app-adapters-CwfDy8CA.js`、`wave3-app-anthropic-messages-BJMb0E30.js`、`wave3-app-classifier-shared-eXiMW6nt.js`、`wave3-app-github-copilot-headers-CZvSFKVg.js`、`wave3-app-google-generative-ai-BZD0mdn7.js`、`wave3-app-json-request-DVM2NUBh.js`、`wave3-app-node.browser-CJvDI533.js`、`wave3-app-node.browser-COS9Nruu.js`、`wave3-app-openai-completions-DUHU2N7m.js`、`wave3-app-openai-decisions-_j0CeHeT.js`、`wave3-app-openai-responses-BbqfWgsV.js`、`wave3-app-openrouter-chat-images-BDdVZNSb.js`、`wave3-app-openrouter-images-BC3XRC47.js`、`wave3-app-openrouter-images-shared-BMVhN2hG.js`、`wave3-app-opfs-BVtpfDQp.js`、`wave3-app-provider-retry-Bl17_TPo.js`、`wave3-app-transform-messages-Caf2tmod.js`、`wave3-app-typesafe-system-one-DdKUN0SQ.js`

引用证据：`CQfSJAWS.js` 是 `9ac1ef3` 切换前的 live 入口（该提交把 `index.html` 从 `CQfSJAWS` 切到 `CHuEiZOY`），其完整闭包保留一份用于回滚；冒烟中 25/25 均 HTTP 200。

### 2.3 两套共享（6，必留）

`wave3-app-openai-prompt-cache-BmLgioFH.js`、`wave3-app-openrouter-cost-Dn0t07DV.js`、`wave3-app-openrouter-finish-reason-B-VQjVdQ.js`、`wave3-app-portable-BmMaWIJD.js`、`wave3-app-quickjs-DxHHhBGO.wasm`、`wave3-app-sanitize-unicode-cmozpu7l.js`

## 3. 删/留清单

| 类别 | 数量 | 处置 | 依据 |
|---|---:|---|---|
| 当前入口闭包 | 25 | 留 | `public/index.html:42` → `wave3-app-CHuEiZOY.js`，§2.1 + §2.3 |
| 回滚闭包独有 | 19 | 留（仅一套回滚） | 上一 live 入口 `CQfSJAWS` 的完整闭包，§2.2 |
| `index-*.js` 历史 fixture | 42 | 留 | `.github/workflows/deploy.yml` 直接引用 18 个；34 个由 `tests/fixtures/legacy-index/` 软链；其余由 `tests/*.py`、`scripts/patch_*.py`、README 引用（附录 A） |
| `index-7282b95bd7.css` | 1 | 留 | `public/index.html:43` 当前样式入口；`tests/build_wave3_entry_20261212.test.ts` 等引用 |
| `catalog-data-v3.js` | 1 | 留 | 前端动态 `import("./catalog-data-v3.js")`（`scripts/patch_catalog_resilience_v28.py`、README） |
| `pi-logger-c5fd8d090d.js` | 1 | 留 | `public/index.html:41`；`scripts/verify_online.sh`、`tests/backtest.py` |
| `pi-logger.js` | 1 | 留 | `tests/backtest.py`、`DESIGN.md`、README |
| `pi-log-viewer.js` | 1 | 留 | `public/logs.html:54`；`scripts/verify_online.sh` |
| `pi-tiktoken.js` | 1 | 留 | `scripts/verify_online.sh`、`tests/backtest.py`、`DESIGN.md` |
| `long-task-evidence.json` | 1 | 留 | 可选 long-task 扩展导入；`scripts/patch_hook_v18.py`、README:274 |
| `providers/` | 目录 | 留 | 运行时 provider 目录（`src/providers/*`、`eval/*`、多个测试引用） |
| `favicon.1e6bda1f.ico`、`robots.txt` | 2 | 留 | `public/index.html` / 线上校验脚本 |
| **删除** | **0** | — | 无未被引用或可被取代且不需回滚的文件 |

### 附录 A：42 个 `index-*.js` 的引用分组

- `.github/workflows/deploy.yml` 直接引用（18）：`index-01cb5d1829.js`、`index-10b4d2a6ac.js`、`index-12fa006187.js`、`index-3228728831.js`、`index-481e4c4e49.js`、`index-5285dcbc10.js`、`index-5e8df10b1b.js`、`index-62d421990d.js`、`index-69e5b409b3.js`、`index-6b43af336f.js`、`index-8bb9e939e2.js`、`index-9376c686b4.js`、`index-977f244e94.js`、`index-a00c660365.js`、`index-b0cf9ca4c3.js`、`index-b6279fe4db.js`、`index-bf013bef6d.js`、`index-d174332543.js`
- 非 deploy 但被 `tests/` 或 `scripts/` 引用（19）：`index-0948cf6b12.js`、`index-0e458e004c.js`、`index-104b65a7f1.js`、`index-33e10bcd40.js`、`index-3b8be6b8e3.js`、`index-50bb82fe33.js`、`index-8dc28d19dc.js`、`index-96f833cf00.js`、`index-999dec157f.js`、`index-a53b9e082d.js`、`index-a6e0eb2d4b.js`、`index-ba300ec461.js`、`index-bae96fb698.js`、`index-bce50394f8.js`、`index-ca374d806f.js`、`index-dc3f0fac6c.js`、`index-e293f269eb.js`、`index-e654a4f253.js`、`index-e704608123.js`
- 仅 README 记录（5）：`index-05429750f4.js`、`index-6799a4b4b1.js`、`index-839347bd86.js`、`index-9ef2b59f40.js`、`index-c73e13ee40.js`

补充：`tests/fixtures/legacy-index/` 有 34 个软链；未软链的 8 个是 `index-5285dcbc10.js`、`index-5e8df10b1b.js`、`index-839347bd86.js`、`index-8dc28d19dc.js`、`index-9376c686b4.js`、`index-9ef2b59f40.js`、`index-a00c660365.js`、`index-b0cf9ca4c3.js`，它们仍分别被 deploy.yml、测试/补丁脚本或 README 引用。

历史依据：`6de4dc1`（`fix(oa): restore legacy index bundles for CI backtests`）专门恢复了这批包；`reports/oa-beta-promote-audit-20261218/report.md` 也明确记录它们“不能按陈旧删除”。

## 4. 测试

| 检查 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck:app` | RC=0，无错误输出 |
| 构建入口选择回归 | `OUT=/tmp/lane-one-agent-stale-bundle-20261218/build-entry-tests bash tests/run_oa_wave3_build_entry_selection_20261215.sh` | RC=0；`# tests 4` / `# pass 4` / `# fail 0`（ok 1..4） |
| 全量 Wave3 套件 | `OUT=/tmp/lane-one-agent-stale-bundle-20261218/full-build bash tests/run_oa_wave3_full_suite.sh` | RC=0；`# tests 684` / `# pass 683` / `# fail 0` / `# skipped 1` |

## 5. 冒烟

| 模块 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| 前端真构建 | `npm run build:wave3 -- --outDir /tmp/lane-one-agent-stale-bundle-20261218/smoke-build` | RC=0；`✓ built in 17.01s`；产物入口 `wave3-app-CHuEiZOY.js`（6,719.65 kB），构建目录中不存在第二套旧闭包；与当前 live 入口同名同内容（sha256 `46237a…6629`） |
| 静态服务 + 关键页/入口/全闭包真取 | `python3 -m http.server 8913 --bind 127.0.0.1 --directory public`（后台真启动），再用 Python `urllib` 取 `/index.html`、解析唯一 module 入口、递归取入口闭包与回滚闭包 | `index_status=200 entry=/assets/wave3-app-CHuEiZOY.js`；`bundle_status=200 bytes=6726960 sha256=46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629`；`closure_files=25 all_200=True`；`rollback_entry=wave3-app-CQfSJAWS.js rollback_closure_files=25 all_200=True`；`missing_current=[] missing_rollback=[]` |
| 报告/清单（纯文档） | 无运行时模块改动 | 本支只新增本报告；按任务“纯文档除外注明”不涉及额外模块冒烟 |

说明：本环境没有 Chromium/Playwright/Firefox 二进制；冒烟使用真实静态 HTTP 服务并真实取回关键页、入口和全部闭包资源（不是 unit/build mock）。

## 6. 新问题

无新增阻断问题。

既有观察（非本支新增）：`scripts/build-wave3-release.sh` 当前每次发布只把新闭包复制进 `public/assets`，不再自动 prune；因此在“保留一套回滚”的策略下，后续发布仍会累积更老的一套。建议下次发布后以当时的上一入口为 keep 再清理更老闭包。

## 7. 结算

`ONE-AGENT-STALE-BUNDLE-CLEANUP-DONE | fix/one-agent-stale-bundle-cleanup-20261218@最终远端头（推送后 ls-remote 复核） | 删除 0：wave3 44 = 当前闭包 25 + 回滚独有 19 + 共享 6，outside_union=[] | 保留 index-*.js 42（CI/回测 fixture）+ index css 1 + 动态/运行时资产 | 测试: typecheck rc0; build-entry 4/4; full suite 684 tests/683 pass/0 fail/1 skip | 冒烟: 真构建 rc0 (CHuEiZOY sha 46237a…6629); http.server 真取 index 200 + bundle 200 + 当前闭包 25/25 + 回滚闭包 25/25 全 200 | 新问题: 无阻断（观察: 构建仍会累积旧闭包）`
