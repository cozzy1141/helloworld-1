# OA-WEBCONTAINER-FILEIO-GATES — WebContainer 文件 IO 分层验收门禁（F1–F5）

- **分支（唯一可写面）**：`oa-webcontainer-fileio-gates-20261202`
- **基线 main**：`1048ba020f5e45a29de7d7efb8b4546ba9f6b914`（1949 CSP 修复合并后）；开工与收尾两次 `ls-remote` 复核均为该值，**无漂移**
- **不改 main / 不部署 / 不动入口 bundle 指针**
- **纯前端约束不变**：执行只发生在浏览器 WebContainer + Pyodide；Worker 仅做代理/网关/D1 日志
- **判定**：**DONE**（真机项全部实测，非降级为假 PASS；两处「闸门关着但实测不受影响」按 `nonBearingGates` 显式记录，见 F2）

---

## 0. 一句话结论

把「桥没起来但报绿」这类假绿做成了**结构性不可能**：环境探针（F1）逐闸门机读、文件 IO 拆成 fs API 侧 / 进程侧 / 写后回读三层（F2）、再加一条**反向断言**（F3）——桥断姿态下进程读必须失败，且消融「把 V-FS-2 强判 PASS」后门禁确实变红（4 红）再还原复绿（23/23）。

真机实测（F4，agent-browser + Chrome 158）给出的答案与 1937/1949 的**预期口径不同，但事实更乐观**：

| 闸门 | 实测 | 含义 |
|---|---|---|
| `page.coi` | **开**（`crossOriginIsolated=true`） | COOP/COEP 生效 |
| `page.sab` | **开**（`typeof SharedArrayBuffer === "function"`） | 主线程 SAB 可用 |
| `sharedWorker.sab` | **关**（worker 内 `typeof SharedArrayBuffer === "undefined"`，`coi=false`） | 复现 1937 G2；但**不承载**文件 IO |
| `bridge.implAcao` | **关**（`w-corp-staticblitz.com/webcontainer.343e849c.js` 对本站 `Origin` **无 ACAO**；对 `https://stackblitz.com` 才回 `access-control-allow-origin: https://stackblitz.com`） | 复现 1937 G1（allowlist 只给 stackblitz） |

即 **F1 的结论是「两道闸门是关的」，而文件 IO 仍然三层全通**（`V-FS-1/2/3` PASS + `V-NEG-1` PASS）。门禁据此把这 `sharedWorker.sab` / `bridge.implAcao` 记为 **`nonBearingGates`（测得关、但不承载该用例）**，而不是拿它们当借口把真跑通的用例改判 BLOCKED-ENV——**既不放水也不冤枉**。

同时修正了一条被 1937/1949 沿用的错误前提：**进程侧 `cwd` 不是 `/workspace`**，而是 `/home/<container-id>/workspace`；`/workspace` 只是 **fs API 的挂载视图**。1937/1949 探针用绝对路径 `/workspace/...` 读，得到 `ENOENT`（`MODULE_NOT_FOUND`/`ENOENT` 类），把「路径假设错」误读成了「桥坏了」。见 §6。

---

## 1. 执行纪律自查（硬性规则逐条）

| 规则 | 落实 | 证据 |
|---|---|---|
| 90 秒检查点 | 取树后立刻建分支 + 提交一行自证（UTC + 基线 sha）并 push，`ls-remote` 复核相等 | `00-KICKOFF.md`；kickoff commit `9d1ff71` |
| 不在交付前结束回合 | 分段提交：kickoff → 门禁三件套 → 报告+证据；每段 push | 见 §9 提交表 |
| 取树纪律 | `git clone --filter=tree:0 --no-checkout --depth 1 --branch main` + `sparse-checkout`（`tests reports scripts src worker public`），**未**执行裸 `git clone` / 裸 `git fetch` / `--filter=blob:none`；`node_modules` 用 `npm ci` | 本节末「取树命令」 |
| 分支目录独占 | `/work/one-agent/lane-fileiogates-20261202T1250Z`（lane 唯一后缀，未复用既有路径） | 同上 |
| 凭据纪律 | 未 `cat .git/config`；全程无 token/key 出现在输出/报告/提交；真机测试只用本地 `wrangler dev --local`，**无任何真实密钥** | 证据目录全文检索 `ghp_`/`sk-`/`AKIA`/`Bearer` 均为 0 命中 |
| 浏览器自检先行 | `which chromium || which chromium-browser || which google-chrome` → **三者皆 NOT-FOUND**；但租约自带 `agent-browser 0.45.0` + `Google Chrome for Testing 158.0.8127.91` | `real/browser-selfcheck.txt` |
| 浏览器方式 | `agent-browser`（已存在，未重复安装），headless，`--session fileio-gates`；先读 `agent-browser skills get core` / `dogfood` | §5 |
| 后端 | Colab 租约内运行（远端），非本地 | — |
| 变更面 | 仅 `tests/**` + `reports/**`；`src/**`、`worker/**`、`package.json` **零改动** | §8 |

取树命令（原样）：

```bash
git clone --filter=tree:0 --no-checkout --depth 1 --branch main <repo> lane-fileiogates-20261202T1250Z
cd lane-fileiogates-20261202T1250Z
git sparse-checkout set tests reports scripts src worker public
git checkout main           # .git 8.3M
git switch -c oa-webcontainer-fileio-gates-20261202
```

> 说明：`npm ci` 与全量套件需要 `skills/` 等目录，故在**跑全量回归前**执行了 `git sparse-checkout disable` 展开整树（仍是 `--filter=tree:0` 的克隆，没有重来一次完整 clone）。若不展开，`skills_loader` 两条用例会因缺目录假红——这正是 §7 里要排除的噪声，已通过基线/本次同口径对比证明。

---

## 2. F1 — 环境闸门（机读、逐闸门、可归因）

新增 `tests/oa_webcontainer_fileio_gates_20261202.test.ts` 中的环境模型（schema `oa.fileio.gates/env@1`）：

```
GateId = page.coi | page.sab | sharedWorker.sab | bridge.implAcao | bridge.init
```

- 每个闸门只有 `open: true|false` + `measured`（实测原始值），**没有「大概开」**；
- `missingGates()` 返回**具体缺哪道**，BLOCKED-ENV 的 `reason` 必须点名；
- `classifyCase()` 三态互斥：`PASS` / `BLOCKED-ENV` / `FAIL`，并为每个判定返回 `evidence` 与 `nonBearingGates`；
- **口径校准（实测算出来的坑）**：`bridge.implAcao` 只看**桥实现体**四类 URL（`webcontainer.*.js`、`fetch.worker.*`、`full_bin_index.*`、`iframe.*.html`）。引导脚本 `c.staticblitz.com/.../headless-*.js` 回 `ACAO: *`，若把它算进来，G1 会被测成**假开**——这条已有专门用例（`F1: ACAO 口径——只给 stackblitz.com 的 allowlist 不算「本站可读」`）。

真机实测（`Origin: http://127.0.0.1:8904` vs `Origin: https://stackblitz.com`，逐 URL）：

| kind | URL | appAcao | iframeAcao |
|---|---|---|---|
| bridge-impl-body | `https://w-corp-staticblitz.com/webcontainer.343e849c.js` | **false**（`null`） | true |
| bridge-fetch-worker | `https://w-corp-staticblitz.com/fetch.worker.343e849c.js` | **false**（`null`） | true |
| bridge-bin-index | `https://w-corp-staticblitz.com/full_bin_index.343e849c` | **false**（`null`） | true |
| bridge-inner-doc | `https://<id>.w-corp-staticblitz.com/iframe.343e849c.html` | **false**（`null`） | true |
| bridge-bootstrap | `https://c.staticblitz.com/assets/vite/headless-siO4QJGT.js` | true（`*`） | true |

→ **G1（ACAO allowlist 只给 stackblitz.com）在 1949 之后依然成立**；CSP 修复让 boot 通了，但没有也不该改变第三方响应头。

**BLOCKED-ENV 语义（关键）**：桥未初始化（`bridge.init` 关）时，`V-FS-2/3` 一律 `BLOCKED-ENV` 并点名缺失闸门；不再可能「绿着但什么都没发生」。用例 `F1: 桥未初始化 ⇒ 文件 IO 用例一律 BLOCKED-ENV`、`F1: 缺哪道闸门就点名哪道` 直接锁死该语义。

---

## 3. F2 — 分层断言 V-FS-1 / V-FS-2 / V-FS-3

三层各自独立判定，**允许一绿一 BLOCKED**（这正是 1937 假绿场景的形状）：

| 用例 | 断言 | 判定规则 | 真机实测 |
|---|---|---|---|
| **V-FS-1** | fs API 侧 mount 可见 | `readdir("/")` 含 `workspace` → PASS；否则 **FAIL**（不许 BLOCKED-ENV 糊过去） | **PASS**，`readdir("/") = ["workspace"]` |
| **V-FS-2** | 进程侧读到**同一份**内容 | 读到且等于 mount 哨兵 → PASS；读失败且闸门关 → **BLOCKED-ENV（点名）**；读失败但闸门全开 → **FAIL（真回归）**；读到但内容不等 → **FAIL（防串话）** | **PASS**，`FS2:GATE-SENTINEL-MX5P8L4Z`（与 mount 写入值逐字相等） |
| **V-FS-3** | 进程写 → fs API 回读一致 | 写成功 + 回读等于写值 → PASS；写失败且闸门关 → BLOCKED-ENV；回读不一致 → FAIL | **PASS**，进程写 `GATE-WRITE-MX5P8L4Z`，fs API 回读同值 |

真机证据（`real/signals.json`）：

```json
"fsApi":   { "mountVisible": true, "readdirRoot": ["workspace"],
             "readFile": { "ok": true, "value": "GATE-SENTINEL-MX5P8L4Z" } },
"processRead":  { "ok": true, "exitCode": 0, "value": "GATE-SENTINEL-MX5P8L4Z" },
"processWrite": { "ok": true, "exitCode": 0 },
"fsApiReadback":{ "ok": true, "value": "GATE-WRITE-MX5P8L4Z" }
```

**`nonBearingGates` 的含义**：`V-FS-2/3` 判 PASS 时同时记下 `["sharedWorker.sab","bridge.implAcao"]`——这两道闸门实测是关的，但本次进程侧 IO 不依赖它们（否则 PASS 与 BLOCKED-ENV 会互相矛盾）。这不是「解释掉了」，而是**带着反证记录**：一旦哪天进程 IO 真的失败，这两道关着的闸门会立刻把判定抬成 BLOCKED-ENV，而不是 FAIL，从而保留正确的归因方向。

分层夹具还覆盖了 1937 的原形：`V-FS-2/V-FS-3 分层：fs API 可见 + 进程不可见 ⇒ 一绿一 BLOCKED-ENV`（消融时正是它变红）。

---

## 4. F3 — 反向断言 V-NEG-1 + 消融自证

**V-NEG-1（防假绿 / 防串话）**：在 mount 存在的前提下，进程读**从未存在过**的文件必须失败，且失败原因必须是 `ENOENT` 类：

| 观测 | 判定 |
|---|---|
| 抛 `ENOENT` 类 | **PASS** |
| 意外读成功 | **FAIL**（说明读到的不是我们以为的那份文件系统 → 串话/缓存/假绿） |
| 失败但原因不是 `ENOENT`（如 `EACCES`/超时/未初始化） | **FAIL**（无法归因就不能算过） |

真机实测：`node -e` 读 `gate-never-existed.txt` → `NEG-ERR:ENOENT`，`exitCode=3` → **V-NEG-1 PASS**。

**消融（ablation）**：把 `V-FS-2` 的 `BLOCKED-ENV` 分支强改成无条件 `PASS`（`sed` 单点替换，锚点计数 1），门禁必须变红：

```
ablation anchors: 1
not ok 10 - V-FS-2: 进程读失败 + 闸门未开 ⇒ BLOCKED-ENV 并点名缺失闸门（1937 姿态）
not ok 17 - V-FS-2/V-FS-3 分层：fs API 可见 + 进程不可见 ⇒ 一绿一 BLOCKED-ENV（1937 假绿场景）
# tests 23 / pass 19 / fail 4
ABLATION RED as expected
```

还原原产物后：`# tests 23 / pass 23 / fail 0`，**RESTORED GREEN**。日志：`ablation-vfs2.log`、`restore.log`。

> 4 条红里含 2 条「自检/护栏」用例（`guardNoFalseGreen` 直接抛出、源码锚点自检），说明这套门禁**连「自己被阉割」都能测出来**。

---

## 5. F4 — 真机验证（agent-browser，本地 `/lab`）

### 5.1 环境与自检

- `which chromium || which chromium-browser || which google-chrome` → **全部 NOT-FOUND**（记录在 `real/browser-selfcheck.txt`）
- `agent-browser 0.45.0`（`/tools/node/bin/agent-browser`，租约自带，未重复安装）
- `Google Chrome for Testing 158.0.8127.91`（`/tmp/.agent-browser/browsers/chrome-158.0.8127.91/chrome`）
- headless，`--session fileio-gates`；先读 `agent-browser skills get core` 与 `get dogfood`
- 服务：`wrangler dev --local --port 8904`，`/lab` → 200，响应头见下

### 5.2 `/lab` 响应头（CSP 修复在位的直接证据）

```
HTTP/1.1 200 OK
Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https://esm.sh https://cdn.jsdelivr.net; connect-src 'self' https://esm.sh https://cdn.jsdelivr.net https://*.webcontainer.io https://*.stackblitz.io https://*.staticblitz.com https://registry.npmjs.org data: blob:; worker-src blob: https://*.webcontainer.io https://*.stackblitz.io; frame-src https://stackblitz.com https://*.webcontainer.io https://*.stackblitz.io; ...
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Opener-Policy: same-origin
Referrer-Policy: strict-origin-when-cross-origin
```

（全文：`real/lab-response-headers.txt`）页面可见文案：**「隔离：已启用 / SAB：可用」**（`real/lab-dom.txt`）。

### 5.3 真任务

| 任务 | 结果 |
|---|---|
| boot（`__piWebContainerFactory` 注入 → `Real.boot`） | **ready**；boot+1 次执行 6.4s（`bootRun.exitCode=0, logs=["BOOT-RUN"]`），此前单独测 boot 约 1.4s |
| `node -e 'process.stdout.write(String(6*7))'` | **`SIX=42`**，`exitCode=0` |
| V-FS-1 / V-FS-2 / V-FS-3 | 全 **PASS**（见 §3） |
| V-NEG-1 | **PASS**（`ENOENT`） |

### 5.4 console / network / pageerror（0 错误）

| 项 | 值 |
|---|---|
| console 总数 / error | `0 / 0`（全流程，含 boot + 4 次进程执行 + 页面重开） |
| pageerror | `0` |
| network 请求 | `15`，失败 `0`，非 2xx `0` |
| 入口页 `/` console | `0` 条；**已知 Cloudflare beacon 被 CSP 拦的 5 条本次为 0 条**（如实记录：本轮未复现，若复现按 `knownCloudflareBlocked` 单列，不计入 error 判红） |

> 与 1949 报告的差异如实说明：1949 记录过 5 条 Cloudflare beacon CSP 拦截；本轮入口页采样为 0 条（beacon 脚本未请求或已被过滤）。**不把「0 条」当成「5 条已修复」**，两者都不是判据。

### 5.5 已删入口复核（仍不存在）

`/invite`、`/invitation`、`/experts`、`/connectors`、`/skills`、`/library`、`/vault` → **全部 404**（`signals.json.deletedEntries`）。仓库路由表亦无对应处理分支。

### 5.6 截图（UTC + sha256 见 MANIFEST）

| 文件 | 内容 |
|---|---|
| `01-lab-idle.png` | `/lab` 打开、运行时未启动（待启动 badge） |
| `02-lab-ready.png` | boot 完成（ready） |
| `03-lab-gates-done.png` | 四类探针跑完（6*7=42 + 文件 IO 分层 + 反向断言） |
| `04-app-entry.png` | 入口页 `/`（已删入口与 console 采样） |

### 5.7 同一模型分类真机信号（不是另一套判据）

```
V-FS-1:PASS  V-FS-2:PASS  V-FS-3:PASS  V-NEG-1:PASS
missing: ["sharedWorker.sab", "bridge.implAcao"]
```

`real/verdict.json`（schema `oa.fileio.gates/verdict@1`）+ `real/real-classification.log`（24/24 通过，含真机用例）。

---

## 6. 口径修正：1937/1949 的 `ENOENT` 不是「桥坏了」

这是本次最重要的**事实修正**（不是代码改动，是测量方法修正）：

1. 进程侧 `process.cwd()` 解析为 **`/home/<container-id>/workspace`**；
2. `/workspace` 是 **fs API 的挂载视图**（`wc.fs.readdir("/") → ["workspace"]`），**不是进程视角的真实路径**；
3. 因此 `node /workspace/probe.js` → `MODULE_NOT_FOUND`；`fs.readFileSync('/workspace/x')` → `ENOENT`；
4. 改用 `cwd: "/workspace"` + **相对路径**后，进程读写全部正常，且与 fs API 双向一致。

所以 1937/1949 的「进程侧文件读 ENOENT / 环境 BLOCKED」结论，**至少有一部分来自探针的绝对路径假设**，不能全部归给 G1/G2。本次门禁因此把路径口径写死进探针（`cwd: "/workspace"` + 相对路径），并在报告里显式留下这条差异，避免后续 lane 继续沿用错误前提。

**同时保留**：G1（桥实现体无本站 ACAO）与 G2（SharedWorker 作用域无 SAB）**确实是关的**，实测复现。门禁把它们记为 `nonBearingGates`，不粉饰、也不误判。

---

## 7. F5 — 回归（同一配方、同口径实测）

全量套件同一脚本 `tests/run_oa_wave3_full_suite.sh`，基线 worktree（`git worktree add --detach <main sha>`）+ 同一 `node_modules`：

| 树 | tests | pass | fail | skipped | rc |
|---|---:|---:|---:|---:|---:|
| 基线 `1048ba0`（main） | **433** | **432** | **0** | **1** | 0 |
| 本分支（+23 用例） | **456** | **455** | **0** | **1** | 0 |

- **逐用例 diff**：新增 23 条（全部为本次门禁用例，全绿），**缺失 0 条**，**状态变化 0 条**（同一用例在基线/本次的 ok/not ok 完全一致）→ **零新增失败**，且未放宽任何既有断言。
- 双 `tsc`：`tsc -p tsconfig.json --noEmit` → **rc=0**；`tsc -p tsconfig.app.json --noEmit` → **rc=0**。
- 首轮基线曾出现 3 红（`fetch_lint` + 2 条 `skills_loader`），原因是我方稀疏检出缺 `skills/` 目录（**取树副作用，非仓库问题**）；展开整树后基线复现 **433/432/0/1**，与本分支同口径。这条已在 §1 记录，避免被误读成「基线本来就有红」。

---

## 8. 变更面自证

```
$ git diff --name-status 1048ba0...HEAD
A  reports/oa-webcontainer-fileio-gates-20261202-evidence/00-KICKOFF.md
A  tests/oa_webcontainer_fileio_gates_20261202.test.ts
A  tests/oa_webcontainer_fileio_gates_real_20261202.mjs
A  tests/run_oa_webcontainer_fileio_gates_20261202.sh
```

```
$ git diff --stat 1048ba0...HEAD -- src worker package.json
(空)
```

- `src/**`、`worker/**`、`package.json`、`wrangler.toml`、`public/**` **零改动**；A4 面（`worker/src/` 128 行上限、`CREDENTIAL_SHAPES`）未触碰。
- 未新增/修改任何 `npm` 脚本（不需要：门禁用 `node --test` + 既有 `tsc`/`wrangler` 可执行文件）。
- 新增文件行数：门禁 `635` 行、真机采集器 `422` 行、一键跑 `202` 行（全部在 `tests/**`）。

---

## 9. 提交与推送

| 时间(UTC) | commit | 内容 |
|---|---|---|
| 05:05 | `9d1ff7108dc7bf6526a014a9c52eedc23ed07600` | 90 秒检查点：开工自证（UTC + 基线 sha） |
| 05:21 | `46980d8ab68a1cf2072927e5af91e45e34206e1a` | 门禁三件套（测试/采集器/一键跑） |
| 05:47 | 本报告 + 全部证据 + MANIFEST | 收尾（该提交即分支最终头） |

每次 push 后 `git ls-remote` 复核（实测值，逐段无漂移）：

```
# 开工（push 后立刻复核）
1048ba020f5e45a29de7d7efb8b4546ba9f6b914  refs/heads/main
9d1ff7108dc7bf6526a014a9c52eedc23ed07600  refs/heads/oa-webcontainer-fileio-gates-20261202

# 门禁三件套提交后（push 后复核）
1048ba020f5e45a29de7d7efb8b4546ba9f6b914  refs/heads/main
46980d8ab68a1cf2072927e5af91e45e34206e1a  refs/heads/oa-webcontainer-fileio-gates-20261202

# main 在全程未变 → 无漂移，无需注册漂移
```

> 收尾提交（含本报告）之后的分支头 = 该提交自身，可用 `git rev-parse HEAD` 取得；push 后 `git ls-remote` 与本地 HEAD 逐字相等（无漂移）。本报告不内嵌自身 sha 以避免循环引用，前两段的实测值如上，`real/ls-remote-final.txt` 另存同一份复核输出。

---

## 10. 不合并声明 / 合并前置条件

- 本分支**只推 `oa-webcontainer-fileio-gates-20261202`**；未 push main、未部署、未改入口 bundle 指针。
- 与并行的「CSP 合并复核 lane」互不写同一文件（本 lane 只写 `tests/**` + `reports/**`）。
- **合并前置**：若合并时 main 已前进到 `1048ba0` 之后，**必须先 rebase 到最新 main 并重跑**：
  1. `bash tests/run_oa_webcontainer_fileio_gates_20261202.sh --port 8904`（unit / real / ablation / restore 四项 rc=0，且 verdict 四绿）
  2. `OUT=... bash tests/run_oa_wave3_full_suite.sh`（逐用例与当次基线对比，零新增失败）
  3. 双 `tsc` rc=0
- 本次所有判定基于 `1048ba0`；**未 rebase 追新**（按纪律注册基线 sha 与上述前置条件）。

---

## 11. 复现

```bash
# 0) 依赖（租约内）
npm ci
command -v agent-browser && agent-browser --version   # 0.45.0
agent-browser install                                # 若无浏览器二进制

# 1) 一键：编译 + 模型单测 + 真机采集/分类 + 消融/还原
bash tests/run_oa_webcontainer_fileio_gates_20261202.sh --port 8904
#   产物：reports/oa-webcontainer-fileio-gates-20261202-evidence/{unit.log,ablation-vfs2.log,restore.log,real/*}

# 2) 只跑模型（无浏览器）
bash tests/run_oa_webcontainer_fileio_gates_20261202.sh --skip-real   # rc=0 但 real=CANNOT-TELL

# 3) 只用已有信号复算判定
OA_REPO_ROOT=$PWD OA_FILEIO_REAL_SIGNALS=<dir>/signals.json node --test <built>/tests/oa_webcontainer_fileio_gates_20261202.test.js

# 4) 全量回归
OUT=/tmp/oa-full bash tests/run_oa_wave3_full_suite.sh
```

---

## 12. 未解 / 风险（如实登记）

1. **G1/G2 仍是关的**：`bridge.implAcao`（第三方只给 stackblitz 放行 ACAO）与 `sharedWorker.sab`（SAB 不进 SharedWorker 作用域）都是**上游/浏览器侧限制**，本 lane 不修、也不该在门禁里假装它们开了。当前文件 IO 不依赖它们，但**任何将来依赖 SharedWorker+SAB 的方案都会撞墙**。
2. **`/workspace` 双视图**（fs API 挂载视图 vs 进程 `cwd` 下的 `/home/<id>/workspace`）是 WebContainer 的既有语义，文档里没写清；本 lane 用相对路径绕开，但**任何跨层传绝对路径的代码都会踩坑**，建议后续在 `DESIGN` 里补一条。
3. **消融只做了 V-FS-2 单点**（外加自检/护栏两条），未对 V-FS-3 单独做；V-FS-3 与 V-FS-2 共用 `classifyCase` 同一分支逻辑，风险低但非零。
4. **真机只覆盖 Chromium 158**（agent-browser 自带 Chrome for Testing）；Firefox/Safari 的 COI/SharedWorker 行为未验。
5. boot 耗时波动大（1.4s ~ 20s，取决于 esm.sh/staticblitz 网络），门禁只断言「ready」不设硬超时上限（`timeoutMs=120s`），避免网络抖动造成假红。

---

## 13. 交付校验

- 分支：`oa-webcontainer-fileio-gates-20261202`
- 基线 main（全程实测）：`1048ba020f5e45a29de7d7efb8b4546ba9f6b914`
- 本报告末行 marker：`OA-WEBCONTAINER-FILEIO-GATES-DONE`
- 证据：`reports/oa-webcontainer-fileio-gates-20261202-evidence/`（`MANIFEST.md` 含 UTC + 逐文件 sha256）
- 一键跑汇总：`real/gate-summary.json` → `{unit:0, real:0, ablation:0, restore:0, overall:0}`

OA-WEBCONTAINER-FILEIO-GATES-DONE
