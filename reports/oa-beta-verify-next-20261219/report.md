# one-agent beta 下一轮验证（2026-12-19）

- 分支：`fix/oa-beta-verify-next-20261219`（从 `origin/beta` 切出）
- 基线：`beta=83cbc5bcbd894f139f9c68d485cc41484ef2388c`（merge-oa-J），`main=3a8c24422b27be5cdafda9020de4a05da7d85845`
- 隔离目录：`/work/oa-verify1103`（独立 clone）
- 会话目录：`/tmp/lane-20261219/`
- 性质：**只核验、不重构**；不改产品代码，只新增本报告。

## 0. Gate0

**PASS。**

| 项 | 现场值 | 判定 |
|---|---|---|
| hostname | `60be56a0ce40` | 12 位 hex，**不作为沙箱证据** |
| `/work` | 存在 | PASS |
| 目标仓 | `/work/one-agent` 为 git 仓；隔离 clone `/work/oa-verify1103` | PASS |
| remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → broker 前缀；另有 cnb rewrite | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥20G） | PASS |

## 1. beta 头、祖先方向与 6446/6437

`git ls-remote origin refs/heads/main refs/heads/beta`：

```text
83cbc5bcbd894f139f9c68d485cc41484ef2388c	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- `beta` 头即 `83cbc5b`，其父为 `ca926cb`（batch I）与 `73c0234`（assets cleanup verify）；`73c0234` 是 merge-oa-J 的合入对象，已在 beta 历史内。
- `git merge-base origin/main origin/beta` → `3a8c244`。
- `git merge-base --is-ancestor origin/main origin/beta` → `rc=0`（**main 已是 beta 祖先**）。
- `git merge-base --is-ancestor origin/beta origin/main` → `rc=1`。
- `git rev-list --left-right --count origin/main...origin/beta` → `0	12`。
- `git diff --stat origin/main origin/beta` → 仅 6 个报告文件，`+1181`；`git diff --name-only ... | grep -v '^reports/'` → 空。
- 因此当前 `83cbc5b` 已可 fast-forward 到 main（与此前 preflight3 在旧头 `4459321` 的 “FF NO-GO” 结论不同，原因是 batch I 的合入把 main 带进了 beta 历史）。本 lane **未推 main**。

6446/6437 在仓库历史、提交信息与 reports 中没有字面映射。按任务上下文映射为：**6446 = merge-oa-J（`83cbc5b`）**；**6437 = assets 结论（`7022db1` / `73c0234` 两报告）**。这是核验假设，不是仓库内的权威编号。

## 2. assets 结论复核

在 `83cbc5b` 上独立重算（从 `public/index.html` 的真实入口做递归闭包）：

```text
wave3_files=63
live  wave3=25 (+ providers/compat/meta.json)  总闭包=26
CHu   wave3=25 (+ meta)                         总闭包=26
CQ    wave3=25 (+ meta)                         总闭包=26
三代共享 wave3=6   (另有 meta.json)
CQ - (live ∪ CHu) = 19 个文件，7,530,821 B
无条件可删 = 0
```

- live 入口：`wave3-app-DqWKKpuX.js`，sha256 `4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56`。
- 上一 live/回滚：`wave3-app-CHuEiZOY.js`，sha256 `46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629`。
- 更早一代：`wave3-app-CQfSJAWS.js`，sha256 `4907f949cd158472bbe4fd4b334bb46f3f80e4245480f13aa8ddd35741d61e45`。
- 与既有报告一致：19 个 CQ-only 候选只在“只保留现行 + 一套回滚”策略获批后才可退役；本 lane **未删除、未移动任何 asset**。
- `bash scripts/build-wave3-release.sh --check` → `rc=0`，`wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js`，sha256 同上。
- 模型目录来源：`public/assets/catalog-data-v3.js` sha256 `149aa77d2cc9fc9ff658fd78622ff902e752edb2f8b2aa8bf473f9d26d32aca9`（140285 B）；`src/providers/models.dev.json` sha256 `369472d0dc1a423035d906a9f659fbef48e2e037d8db903a5c63aff564612bc4`；`_meta.json`：`fetchedAt=2026-12-07T16:43:46.174Z`、`providerCount=5`、`modelCount=391`。运行时读仓内快照，不请求 models.dev。

## 3. 真启动与关键页冒烟

模块：**Worker 真启动（wrangler local）+ Chromium 真渲染/真点击**。

```console
$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8787
[wrangler:info] Ready on http://127.0.0.1:8787

$ curl -sS -o /dev/null -w '<path> %{http_code} %{size_download}\n' http://127.0.0.1:8787<path>
/                                 200 3249    (rc=0)
/lab                              200 31578   (rc=0)
/assets/wave3-app-DqWKKpuX.js      200 6726971 (rc=0)
/assets/catalog-data-v3.js        200 140285  (rc=0)
/api/logs/health                  200 228     (rc=0)
/vault                            404 0       (rc=0)
/invite                           404 0       (rc=0)
/library                          404 0       (rc=0)

$ curl '…/api/logs/query?limit=2'
401 39  {"ok":false,"error":"log key required"}
$ curl -H 'x-log-key: …' '…/api/logs/query?limit=2'
200 938 {"ok":true,...,"total":9,...}
```

Chromium：Playwright chromium v1255 / `159.0.8154.6`，headless，视口 1280x800：

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-20261219/pw-browsers node /tmp/lane-20261219/smoke.mjs
SUMMARY 20/20 pass, 0 fail
（node rc=0）
```

关键断言原文（脱敏）：

- 金库入口：渲染 body 中 `金库/解锁金库/设置金库/VaultUnlock/VAULT_LOCKED` 命中 `[]`；vault link/testid `0`；`GET /vault` → `404`。
- 删除确认：首击后 `confirm=true cancel=true`，行仍在；取消后 confirm 消失且行仍在；确认后 toast=`已删除会话「未命名会话」 撤销`，行被移除；点撤销后同一 `data-session-id` 行恢复。
- 模型目录：模型菜单打开，`sections=5`，列表原文开头 `自动路由 Auto → DeepSeek V4.1 Flash 1017 当前 ★ Auto Router openrouter/auto ★ DEEPSEEK 3 OPENAI 22 ANTHROPIC 11 GOOGLE 18 …`；运行时 `models.dev` 请求 `[]`。
- `/lab`：`200`，金库 token `[]`。
- console/page errors：`[]`。

## 4. 构建与测试

- `npm run typecheck:app` → `rc=0`。
- `OUT=/tmp/lane-20261219/build-full bash tests/run_oa_wave3_full_suite.sh` → `rc=0`：

```text
# tests 693
# pass 692
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 199096.928018
```

全量套件的 tsc 步骤仍有仓库既有的 test-only 类型报错（runner 注释已说明，非本 lane 引入）；运行时以 node 结果为准，0 fail。

## 5. 结论

**PASS / GO for next promotion step。** 在 `83cbc5b` 上：beta 头一致；assets 结论可复现（19 个 CQ-only 候选、7,530,821 B、无条件可删 0）；真启动关键页冒烟 20/20（金库入口 0、删除确认/取消/撤销正常、模型目录来自仓内快照且无运行时 models.dev 请求）；live bundle fresh；全量 693 项 0 fail。

本支只推报告，**未合并/提升 beta 或 main，未部署**。beta 当前已可 FF 到 main，提升方式由主会话决定。

## 6. 新问题

无阻断性新问题。非阻断观察：

1. **6446/6437 无仓库内字面映射**：本文按上下文映射，若编号来自外部任务系统，需以该系统为准。
2. **FF 结论已变化**：`83cbc5b` 上 main 是 beta 祖先，旧 preflight3 的 “FF NO-GO” 已不适用于当前头；不要沿用旧快照。
3. **模型目录快照新鲜度 UNKNOWN**：`fetchedAt=2026-12-07`，距本次 12 天；运行时离线读快照，不影响本次冒烟，但是否满足业务新鲜度要求未知。
