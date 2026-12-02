# OA · V3 WebContainer boot 挂死修复（frame-src + Referrer-Policy）· 2026-12-02

- 分支：`oa-container-csp-fix-20261202`（**仅分支，未合 main**）
- 基线：`main@197f7f90`（tree `30b2305c…`）→ 执行中 main 漂移到 `332a79b4`（1889 d1log 合入），已 `merge origin/main` 对齐后**重跑整套门禁**
- 对齐提交：`fcca367`（merge）、修复提交 `2cdb4f6`、开工自证 `41fac0d`
- 隔离 clone：`/work/one-agent/lane-cspfix-20261202T022944Z`（`--filter=tree:0 --sparse`，含 `worker/`+`skills/`）
- 本机执行（Colab 租约执行侧），未使用任何生产 D1/CF 凭据，未做任何服务端执行

## 结论一览

| 项 | 结论 | 证据 |
|----|------|------|
| F1 CSP `frame-src` 放行 `https://stackblitz.com` | **PASS** | 负向对照（删掉该值→复现挂死 + `frame-src <- https://stackblitz.com` 违规；还原→3~8s ready） |
| F1b（新发现，V3 第二根因）`Referrer-Policy: no-referrer` 必须去掉 | **PASS** | 同 CSP 下只改 Referrer-Policy：no-referrer 挂死（`stackblitz.com/headless` 请求无 Referer 且永不回包）／`strict-origin-when-cross-origin` 7s ready |
| F2 `/lab` 就绪徽标状态机（不撒谎） | **PASS** | 10 条单测（含 3 组消融变红）+ 真实机 `启动中 Ns`→`就绪`、`启动失败：<可读原因>` |
| F3 真实机验证 | **PASS（1 子项 BLOCKED）** | boot 3~8s 完成、`node -e 6*7`→42 exit 0、console/pageerror/failed-request = 0/0/0、6 张截图、Pyodide `print(1+1)`→2、CSP 负向对照；**「文件 IO 在进程内可见」BLOCKED（环境，已证与本次改动无关）** |
| F4 全量门禁 vs main 新头 `332a79b4` | **PASS** | 433 例：432 pass / 0 fail / 1 skip（基线 423 例：422/0/1），**0 新增失败、0 缺失基线用例**；双 tsc rc=0；③ 双形态 0/1；A4 面 blob 全 SAME；入口 bundle 同值；已删入口零命中；MCP 注册表在场 |

最终标记：**OA-CONTAINER-CSP-FIX-PARTIAL**（唯一 BLOCKED：F3 的「文件 IO 在进程内可见」，见 §4 末尾；其余全 PASS）

---

## §1 F1 — 根因不是一条，是两条

1876 的结论是「`frame-src` 少了裸 `https://stackblitz.com`」。本次实测：**只补 `frame-src` 仍然挂死**。

同一份 `LAB_HTML`、同一 Chrome（headless 158.0.8127.91）、同一台机器，只改响应头二分：

| # | CSP | Referrer-Policy | 结果 |
|---|-----|------------------|------|
| 1 | 无 | 无 | ready ~7s |
| 2 | 无（纯 API 探针页） | 无 | ready |
| 3 | 原样（frame-src 无 stackblitz.com） | no-referrer | 挂死（1876 观测） |
| 4 | 原样 | no-referrer | **挂死**（本次复现） |
| 5 | 修后 frame-src | no-referrer | **仍挂死**（关键） |
| 6 | 修后 frame-src | strict-origin-when-cross-origin | **ready ~7s** |

CDP 网络对照（`https://stackblitz.com/headless?coep=require-corp&version=1.6.4`）：

```
no-referrer : status=None  referer=None      ← 请求发出，但永不回包
strict-origin-when-cross-origin : status=200 referer='http://127.0.0.1:8904/'
```

即：该 iframe 导航**没有 Referer 就不返回任何响应**（不是 4xx/5xx，是不回包），`WebContainer.boot()` 永远 pending。
所以 `/lab`（和同 boot 路径的 `/container`）的 `Referrer-Policy: no-referrer` 也必须改。

### 改动（只动 CSP/头定义 + 徽标逻辑，共 1 个运行时文件）

```diff
 // CONTAINER_CSP
-  "frame-src https://*.webcontainer.io https://*.stackblitz.io"
+  "frame-src https://stackblitz.com https://*.webcontainer.io https://*.stackblitz.io"
```
```diff
 // containerReply() / labReply()
-      "Referrer-Policy": "no-referrer"
+      // boot 的 stackblitz.com/headless iframe 必须带 Referer：no-referrer 会让该请求
+      // 无 Referer 且永不返回（实测 pending >60s），导致 boot 永远挂起。
+      "Referrer-Policy": "strict-origin-when-cross-origin"
```

完整 CSP 前后（`reports/oa-container-csp-fix-20261202/csp-before.txt` / `csp-after.txt`）：

```
before: default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https://esm.sh https://cdn.jsdelivr.net;
        connect-src 'self' https://esm.sh https://cdn.jsdelivr.net https://*.webcontainer.io https://*.stackblitz.io
        https://*.staticblitz.com https://registry.npmjs.org data: blob:;
        worker-src blob: https://*.webcontainer.io https://*.stackblitz.io;
        frame-src https://*.webcontainer.io https://*.stackblitz.io;
        style-src 'unsafe-inline'; img-src data: blob:; font-src data:;
        base-uri 'none'; form-action 'none'; object-src 'none'
after : 一字不差，仅 frame-src 变成
        frame-src https://stackblitz.com https://*.webcontainer.io https://*.stackblitz.io
```

`ASSET_CSP` 的 `'wasm-unsafe-eval'`（V2 Pyodide 承重）**未动**，并有单测钉住。

### 负向对照（真实路由，证明承重）

```
删掉 frame-src 值 → frame-src https://*.webcontainer.io https://*.stackblitz.io
  {"t":4,"st":"booting","badge":"启动中 4s","viol":["frame-src <- https://stackblitz.com"]}
  {"t":26,"st":"booting","badge":"启动中 25s","viol":[...]}
还原 →  {"t":2,"st":"booting","badge":"启动中 1s"} / {"t":4,"st":"ready","badge":"就绪"}
```

## §2 F2 — 徽标不再撒谎

`LAB_HTML` 内新增极小的状态机（页面内 `<script>`，无新依赖）：

- `bootState: idle | booting | ready | failed` + `bootReason` + `bootAt`
- 静态初始文案 `就绪` → `待启动`（`#b-state`），`#b-boot` 由 `paintBootState()` 派生
- `ensureBoot()`：先 `booting`（每秒刷新 `启动中 Ns`）；`WebContainer.boot()` **resolve 之后**才 `ready`
- 60s 看门狗（`window.__piLabBootTimeoutMs` 可覆盖）→ `failed`，原因写清「检查 /lab 的 CSP frame-src（boot 需要 https://stackblitz.com iframe）」，并释放 `bootPromise` 允许重试
- 非跨源隔离 → 立即 `failed`（不空转、不显示就绪）
- `run()` 期间 `runActive` 让「运行中/已结束/失败（退出码）」接管；teardown 复位 `idle`
- 暴露 `window.__piLabBootState()` 供自动化断言

顺手修掉一个真 bug：LAB 脚本在**模板字面量**里，`/\s+/g` 被吐成 `/s+/g`，导致失败原因里的 `60s`、`frame-src` 被替换
（早前真实机回读到的「60 内」「frame- rc」就是它）。已改双反斜杠 + 加消融护栏。

单测 `tests/oa_container_csp_fix_20261202.test.ts`（10 条，全绿）+ runner `tests/run_oa_container_csp_fix_20261202.sh`：

| # | 用例 | 消融验证（改回去应红） |
|---|------|------------------------|
| 1 | frame-src 放行裸 stackblitz.com 且保留 webcontainer.io/stackblitz.io | 回退 frame-src → 红 |
| 2 | /lab 复用 CONTAINER_CSP；ASSET_CSP 保留 wasm-unsafe-eval | 同上 → 红 |
| 3 | 两个 boot 页不得下发 no-referrer | 回退 Referrer-Policy → 红 |
| 4 | 静态 HTML 不预置恒亮「就绪」 | 把初始文案改回「就绪」→ 红 |
| 5 | 挂死时显示「启动中 Ns」绝不「就绪」 | boot 一开始就称 ready → 红 |
| 6 | 内联正则必须双反斜杠（防 /\s+/→/s+/ 回归） | 改回单反斜杠 → 红 |
| 7 | 超时 → failed + 可读原因（含 stackblitz.com/60s 形态） | 去掉看门狗 → 红 |
| 8 | 成功 → 只有 boot resolve 后才「就绪」 | 抢跑 ready → 红 |
| 9 | 失败 → 「启动失败：<原因>」，不显示就绪 | 失败被吞 → 红 |
| 10 | 非跨源隔离 → 立即失败态 | 回退 → 红 |

```
$ bash tests/run_oa_container_csp_fix_20261202.sh
# pass 10 / # fail 0
```

## §3 F3 — 真实机（agent-browser + wrangler dev --local）

工具链：`npm i -g agent-browser && agent-browser install --with-deps`（Chrome 158.0.8127.91），
`skills get core` / `skills get dogfood` 已读。服务：`wrangler dev --port 8787 --local`（真实 Worker 路由）。

| 检查 | 结果 |
|------|------|
| boot 完成 | ✅ `启动中 1s` → `就绪`（3~8s，`crossOriginIsolated=true`） |
| `node -e 6*7` | ✅ `42`，退出码 **0** |
| console / pageerror / failed-request | ✅ **0 / 0 / 0**（20 请求，status≥400 = 0；`stackblitz.com/headless` = 200） |
| 截图 | ✅ 7 张，均 ≤200KB（112~135KB），页面无账号/用户名信息 |
| Pyodide 回归 `print(1+1)` | ✅ `logs:["2"]`, `error:null`（v314.0.7 经 `/proxy/pyodide`） |
| CSP 负向对照 | ✅ 删 frame-src 值 → 挂死 + 违规；还原 → 恢复 |
| 失败态可读 | ✅ 6s 看门狗：`启动失败：启动超时：6s 内未完成 … frame-src …` + `运行时：启动失败` |
| **文件 IO（进程内可见）** | ⛔ **BLOCKED（环境）** |

原始记录：`reports/oa-container-csp-fix-20261202/f3-evidence.md`

### 文件 IO 为什么 BLOCKED（已证明与本次改动无关）

- `wc.mount()` 的文件在 **fs API 层可见**：`wc.fs.readdir('/')` → `["workspace"]`、`readFile` 内容正确、`writeFile` 正常；
- 但**进程视角看不到**：`node`/`ls`/`cat` 全部 `ENOENT`，`ls` 的 `spawn` 输出流返回 `Failed to fetch`；
- 关键对照：**完全没有任何 CSP 的裸探针页**（`/tmp/wc-probe5.mjs`，8909）症状一模一样
  （`fs-ls-root:["workspace"]` 但 `proc-exit=2`），把 `coep` 换成 `credentialless`（8911）也一样；
- 网络侧：`stackblitz.com/.localservice@preview.shared_worker.<hash>.js` 与
  `*.staticblitz.com/filesystem-worker.<hash>.js` 在浏览器里 `status=None`（进程 ↔ 文件系统桥接 worker 没起来），
  而同样的 URL 用 curl 在租约里能 200 —— 属该 headless 环境的上游/桥接问题。

→ 本 lane 的改动（CSP frame-src + Referrer-Policy）**既不修它、也不引起它**；留给第 6 步独立复验在 IO 正常的机器上补验。

## §4 F4 — 全量门禁（对齐 main 新头 332a79b4）

main 已从 `197f7f90` 漂移到 `332a79b4`（1889 d1log 合入：`worker/src/d1log.ts` 等 13 文件 +1776/−84）。
按规则重新对齐后重跑，避免拿旧基线比新树：

```
$ git fetch origin main && git merge --no-ff FETCH_HEAD     # fcca367，无冲突
$ OUT=/tmp/oa-full-branch2 bash tests/run_oa_wave3_full_suite.sh
  # tests 433   # pass 432   # fail 0   # skipped 1   (138s)
$ # 基线树 main@332a79b4（独立 clone）
  # tests 423   # pass 422   # fail 0   # skipped 1   (195s)
```

逐名对照（`ok N - <name>` 归一化后 `comm`）：

```
main 有而分支缺： （空）
分支新增： 10 条 = 本次新增用例（10/10）
not ok（两侧）： 0
```

其余门禁（均在**对齐后的分支树**上）：

| 门 | 结果 |
|----|------|
| 双 tsc | `tsc -p tsconfig.json` **rc=0**；`tsc -p tsconfig.app.json` **rc=0** |
| ③ A4 双形态 | 默认 `rc=0`（`pass 1 / fail 0 / skipped 1`，跳过项即 `[BLOCKED-CODEKNIFE]`）；`OA_A4_EXPECT_RESIDUAL_RED=1` → **rc=1**（`not ok` 复现红） |
| A4 面 blob 逐字 | `src/execution/secret-sink.ts` `2544f423`、`src/execution/secret-redaction.ts` `026d358e`、`src/execution/secret-vault.ts` `9204f4a6`、`src/app/sessionStore.ts` `f7eec0ac`、`tests/oa_a4_secret_seen_eviction.test.ts` `2bc56ca5`、runner `6c03e681` —— **全部 main=分支 SAME** |
| 入口 bundle | `public/assets/wave3-app-CmBYqbyR.js` 在；`public/index.html:42` 引同值；与 `main@332a79b4` 逐字相同 |
| 已删入口零命中 | `invitation` / `experts` / `connectors`：分支 0 / main 0（同构） |
| MCP 注册表 | `worker/src/mcp.ts:136 MCP_SERVERS_KV_KEY`、`:502 loadMcpServers`、`:800` 调用；`src/mcp/{client,serverConfig}.ts` 齐备 |
| 改动面 | `git diff --stat 332a79b4..HEAD`：运行时仅 `src/index.js`（+110/−7，CSP/Referrer-Policy/徽标状态机），其余为测试 + 报告 |

main 未被本 lane 触碰：`git ls-remote origin refs/heads/main` = `332a79b4`（漂移头，非本 lane 提交）。

## §5 回滚

单点回滚即可：`git revert 2cdb4f6`（或把 `frame-src` 与两个 `Referrer-Policy` 复原）。
无 bundle 重建、无 worker 迁移、无配置改动；`public/` 未动；`ASSET_CSP` 未动。

## §6 未做/留给后续

- 第 6 步的独立复验（不在本 lane 自封）。
- F3 的「文件 IO 在进程内可见」需在 fs 桥接正常的机器上补验（本租约 BLOCKED，已排除本改动嫌疑）。
- 未合 main（按派单要求）。

**OA-CONTAINER-CSP-FIX-PARTIAL**
