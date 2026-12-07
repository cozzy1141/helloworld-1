# one-agent /lab DV-1 合入准备（mergeprep）· 终稿

- 任务：DV-1 合入准备（分支-only `prep/oa-lab-dv1-mergeprep-20261206`，禁写 `main`、禁部署）
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断远端）
- 候选（合并对象）：`fix/oa-lab-dv1-20261206` @ `92f2617c762d4011602d22bbaa7a6c5aa2a36b59`（3773 `OA-LAB-DV1-FIX-DONE`，树 `eae3994b6e8b3a824a92d1bf5f00d93483713105`）
- 复验锚：`verify/oa-lab-dv1-step6-20261206` @ `311cc4e8f032623f47ca85dec2378b01f42cbfbc`（3828 `OA-LAB-DV1-STEP6-PASS`，树 `d76de0dae7dfce24c366eb45b16a1935c42c76a9`；为候选的后代，仅增报告/截图，不作合并对象）
- 现 `main`：`cc15983664ff16bc881718d12402bb057d8e3e81`（树 `ae049fa9d4b98bc086225438abe2c1cfede22bb2`）
- 本预备分支只承载本报告：`prep/oa-lab-dv1-mergeprep-20261206` 自 `main@cc15983` 切出，分段 push 回读：seg0 `d60013702d98781b3aee685aa8a5a672ccd21d83` → seg1 `b693922b89ba8433cf3dd8127da2c74b1354a8de` → 本终稿提交自身（推送后以 `ls-remote` 回读为准，不写自指 hash）。**合入刀不得把本预备分支当代码对象合并**（其上只有本报告）；代码对象是 `fix/oa-lab-dv1-20261206@92f2617`，见 §3。

## Gate0（开工自证，实测）

| 项 | 实测 |
|---|---|
| 凭据 | `mkdir -p ~/.config/git` 后复制 `/work/credstage/.git-credentials` 至 `~/.config/git/credentials`；mode=600、size=397、sha256 前缀 `c543bdee`（仅元信息，值从未输出/未落报告）；`credential.helper=store` 回读 `store` |
| 显式远端只读自证 | `timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD` → `cc15983… HEAD`，`rc=0` 后才开工；开工回读 candidate `92f2617…`、verify `311cc4e…`、main `cc15983…` 与题面逐字一致，prep 分支当时不存在 |
| 取仓 | 独占克隆 `/tmp/oa-lab-dv1-mergeprep-20261206`（`git clone --filter=tree:0 --no-checkout --sparse <显式远端>`），`remote.origin.partialclonefilter=tree:0`；未用 raw 全量 clone、未用 `--filter=blob:none`；未写任何密钥/token 到文件或报告 |
| 工具链 | git 2.43.0 / Node v22.23.4 / npm 10.8.2 / tsc 5.9.3 |
| 关系基线 | `merge-base(main,fix) = merge-base(main,verify) = 36fbfbff9fd19f65ad533ed28902da3ddf14bb00`；`rev-list main...fix = 14/3`、`main...verify = 14/7`、`fix...verify = 0/4`（fix 3 提交：`57360ac` 相对入口+归一化、`a4f4084` CSP frame-src、`92f2617` 终报告） |

## seg1 · merge-tree 冲突面 + 三方等价性（实测）

| 预演 | rc | 结果树 |
|---|---:|---|
| `git merge-tree --write-tree --name-only origin/main origin/fix/oa-lab-dv1-20261206` | 0 | `e7ad1c7cf5c7b52917ff9a8509f91c73583ab233` |
| `git merge-tree --write-tree --name-only origin/main origin/verify/oa-lab-dv1-step6-20261206` | 0 | `639e864e6deddf52ef63bb9ae88f7fefafb1a14f` |

- 两口径均无冲突文件输出行；合并后 `src/index.js`（blob `6ce1b21b1dafee4b6adcb4f9ae78c5e271e27a4a`）冲突标记扫描 0 命中，`frame-src https://stackblitz.com https://*.webcontainer.io https://*.webcontainer-api.io https://*.stackblitz.io` 在册。
- 等价性逐文件复算：结果树 vs `main` = 候选原样 5 文件（`src/index.js` M `+20/-4` 段、DV1 测试 2 文件、DV1 报告+截图 2，合计 `+447/-4`）；结果树 vs `fix` = main 侧自基点 10 文件（Q1 代码/测试/报告，`+942/-10`）；verify 结果树 vs fix 结果树 = verify 增补 5 文件（报告+4 截图）。无第三文件、无整文件取舍。
- 文件面交集：基点后 fix 侧 5 文件 × main 侧 10 文件交集 = **0**（`src/index.js` 在基点与 main 两侧 blob 同为 `defa77aee21cf3d90f5d7222b5aec1341caba8a3`，main 自基点零触该文件；故合并树该 blob 直接等于 fix blob）。
- 冲突清单结论：**冲突文件 0、冲突 hunk 0**。main 侧漂移（`36fbfbf → cc15983`，14 提交）全为 GAP-Q1 合入面，与 DV1 文件集不交。
- 依赖/跑器面：`package.json`（blob `16f0a6f4…`）、`package-lock.json`（`7571b61f…`）、`tests/run_oa_wave3_full_suite.sh`（`89f1d5e7…`）在 main/fix/verify/合并结果树四侧逐字节一致（双 worktree 内 sha256 复核同值：`package.json 48b4086f…`、`package-lock.json b512dbc7…`、跑器 `1f4aa2da…`）。

## seg1续 · 与在流 Q2 合入准备（3838）文件面交叠登记（实测，含漂移复核）

- 对象：Q2 合入准备分支 `mergeprep/oa-gapq2-20261206`。seg1 快照 tip `4310d0980a97020abbb8cd1be436f07eedc86dc3`（7 提交，seg2 全量实跑中）；seg2 期间该分支推进至终稿 tip `8138d8c3aef4297ea84bd92b1b2f04f81bbfb92a`（`OA-GAPQ2-MERGEPREP-DONE`，其主侧全量独立复测 `652/651/0/1` 与本报告 seg2 主侧逐数一致，互证）。漂移 2 提交仅改 mergeprep 报告并新增其证据摘要（`reports/oa-gapq2-mergeprep-20261206{,-evidence/full-suite-summary.txt,.md}`），代码面零变化（`src/index.js` blob 两快照同为 `d9c332c1…`）；下述登记以终稿 tip `8138d8c…` 为准，快照口径一并留痕。
- 文件交集：DV1 合并结果（vs main 5 文件）× Q2 预备终稿（vs main 15 文件）= **仅 `src/index.js` 1 文件**。DV1 其余面（lab 测试/报告/截图）与 Q2 面（`package{,-lock}.json`、`public/index.html`、`src/app/{main,wave3-app}.tsx`、`src/execution/{backends,terminalRoute}`、`src/vite-env.d.ts`、Q2 测试/运行器/报告/证据）两两不交。
- `src/index.js` hunk 不相交（基点/main 行号）：DV1 5 hunk 在 `986`（`CONTAINER_CSP` frame-src 增补 `https://*.webcontainer-api.io`）、`1522`（static 模板入口→相对）、`1528`（static 服务器根→`process.cwd()`）、`1611`（node 模板入口→相对）、`1845`（`run()` `/workspace/` 前缀归一化）；Q2 hunk 在 `617-632`（`ASSET_CSP` 四指令扩展）与 `1981`（`handleAsset` Referrer）。最近邻间隔 632→986 共 354 行、1845→1981 共 136 行，无共行/粘连。
- 交叉预演（本地临时提交承载 DV1 结果树，仅本地演练未推送）：DV1 结果 × Q2 tip 双向 `merge-tree` 均 **rc=0**。快照 tip `4310d09` 时同树 `50ee7c3fb920cb990415a515ff9b4045ac227862`；终稿 tip `8138d8c` 时同树 **`dafb3280c095a35ecf716a099c7cd0517576db08`**（两根差仅 Q2 报告更新+证据摘要 2 文件）。交叉 `src/index.js` blob `964d301ba9f9542298fc4e9f0b526bb2ede036ec` 同含 DV1 的 `*.webcontainer-api.io` frame-src 与 Q2 的 ASSET_CSP `https://esm.sh` 扩展，两组 CSP 改动完整并存（两快照该 blob 一致）。
- 顺序登记：文本面双向同树、顺序任意；两刀皆改 `src/index.js` 大文件，后合者必须以当时 main + 对方 tip 重跑 `merge-tree` 并核上表 hunk/字符串在册，禁整文件 ours/theirs。若 Q2 先合，DV1 合入预测树须改以交叉口径复核（§3 刀书情形 B），不得再套静态 `e7ad1c7c…`。

## seg2 · 双侧全量对称差复算（实测）

方法：同跑器（blob `89f1d5e7…`）、同 Node `v22.23.4`、同锁 `npm ci --ignore-scripts`（合并树侧 273 包 rc=0，main 侧共用其 `node_modules` 软链——两锁逐字节同，无超集差异）、两侧隔离 OUT 顺序实跑。两侧均为本克隆的 detached worktree：main @ `cc15983`；合并侧以本地临时提交（树=`e7ad1c7c…`，仅承载预演结果树、从未推送）checkout。日志仅存执行机 `/tmp`，sha256/字节数如下登记，不入仓。

| 项 | main `cc15983` | 合并树（tree `e7ad1c7c…`） |
|---|---|---|
| `npm run typecheck:app` | rc=0 | rc=0 |
| 定向 `tests/run_oa_lab_dv1_20261206.sh` | 测试文件在 main 不存在（预期面） | **5/5 pass**（D1/D2、D5、D3、D3b、D4，与 3828 逐名一致） |
| 定向 `tests/run_oa_container_csp_fix_20261202.sh` | **10/10 pass** | **10/10 pass** |
| 全量 `tests/run_oa_wave3_full_suite.sh` | **652/651/0/1，rc=0**（wall 1286s；日志 155736 B，sha256 `a73585af…e9ee2`） | **657/656/0/1，rc=0**（wall 659s；日志 156188 B，sha256 `91499677…11b4`） |
| `npm run build:wave3` | rc=0，入口 `wave3-app-C2Qllj32.js` 1059567 B，sha256 `2890fe238d2b863ae052ca9170ebf11cde27da941c86196b945109e02b009e2a` | rc=0，入口/字节/sha256 与主侧逐字一致（DV1 不触 wave3 bundle 面） |

逐名对账（TAP `ok`/`not ok` # SKIP 名单解析，双侧脚本复算）：

- **失败集对称差 = ∅**（双侧 fail 集均为空）；**skip 集对称差 = ∅**（双侧同名同 1 项：`A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]`）。
- `only_main` = **∅**；`only_cand` 恰 DV1 五例全 PASS：`D1/D2: templates use relative entry args…`、`D5: CONTAINER_CSP frame-src allows *.webcontainer-api.io preview domain`、`D3: run() normalises /workspace/-prefixed spawn args to relative paths`、`D3b: default template entries spawn relative…`、`D4: extracted static server.js serves mounted files from cwd (real node)`。
- 本轮双侧 OBS-1 等时序用例均 PASS、未遇 flake（与主侧执行机 load≈11–17 并存下实测；合入刀仍保留 §3 的隔离重跑定性条款，未遇红不预设 flake）。双侧构建产物已清理（scoped `git clean` 仅 `public/assets/` 未跟踪产物），双 worktree status 干净；入口 bundle 大写 `PLAN` 计数 0。

## seg3 · 合入刀任务书（成稿，下一刀可直接委派；本刀未执行合入/部署）

### 3.1 合入顺序与预测树

1. **DV-1 与 Q2-mergeprep 顺序任意**（seg1续双向同树实测）。任一先合，后合者以当时 main 重跑 `merge-tree` 并核 CSP 双面在册。
2. 情形 A（合入时 main 仍 `cc15983`）：`merge-tree(main, fix@92f2617)` 须 rc=0 且结果树 = `e7ad1c7cf5c7b52917ff9a8509f91c73583ab233`；`src/index.js` blob 须 = `6ce1b21b…`。
3. 情形 B（Q2 先合，main 已含 Q2 代码面）：`merge-tree(当时main, fix)` 须 rc=0；DV1 五文件面 blob 与交叉树 `dafb3280…` 逐一对照（`src/index.js` 须 = `964d301b…`、双 CSP 串同在）；结果树拷贝与 `dafb3280…` 的差只能是 main 自 `cc15983` 后合入的收尾 docs 类文件，逐名解释，有第三类代码差即停。
4. 情形 C（其他漂移）：停手，重新登记文件面/hunk 后再议，禁套用静态树 hash、禁静默 squash（须保 `57360ac/a4f4084/92f2617` 提交边界与证据链）、禁 `-X ours/theirs`、禁整文件取舍。

### 3.2 合入刀提示词（全文，下一刀直接用）

```text
one-agent /lab DV-1 合入刀 + 线上真机复核面。显式远端 https://github.com/stickland1101/one-agent.git（不要从租约文件推断远端）。合并对象：fix/oa-lab-dv1-20261206@92f2617c762d4011602d22bbaa7a6c5aa2a36b59（3773 OA-LAB-DV1-FIX-DONE）；复验锚 verify/oa-lab-dv1-step6-20261206@311cc4e8f032623f47ca85dec2378b01f42cbfbc（3828 OA-LAB-DV1-STEP6-PASS，子代报告支，不合并）；合入预演 prep/oa-lab-dv1-mergeprep-20261206（终稿报告 reports/oa-lab-dv1-mergeprep-20261206.md，只作刀书与收尾留档，禁止当代码对象合并该分支）。基线 main=cc15983664ff16bc881718d12402bb057d8e3e81、树 ae049fa9d4b98bc086225438abe2c1cfede22bb2。每步先实测再行动，任一硬门不符即停手落 PARTIAL/BLOCKED，禁带病推送、禁编造线上结果。

Gate0：mkdir -p ~/.config/git 后复制 /work/credstage/.git-credentials 至 ~/.config/git/credentials 并 chmod 600，git config --global credential.helper store（只报 mode/size/sha256 前缀，值绝不输出、不落报告/文件）；timeout 60 git ls-remote 显式远端 HEAD/main/fix/verify/prep 五值 rc=0 回读。独占克隆：git clone --filter=tree:0 --no-checkout --sparse <显式远端> <独占目录>（禁 raw 全量 clone、禁 --filter=blob:none）。main 以本步回读为准：情形A main 仍 cc15983：merge-tree --write-tree --name-only <main> <fix> 须 rc=0 且结果树=e7ad1c7cf5c7b52917ff9a8509f91c73583ab233、src/index.js blob=6ce1b21b1dafee4b6adcb4f9ae78c5e271e27a4a。情形B main 已含 Q2（mergeprep/oa-gapq2-20261206@8138d8c3aef4297ea84bd92b1b2f04f81bbfb92a 先合）：merge-tree 须 rc=0，结果树与交叉树 dafb3280c095a35ecf716a099c7cd0517576db08 的差只能是 main 自 cc15983 后的收尾 docs 文件（逐名解释），src/index.js blob 须=964d301ba9f9542298fc4e9f0b526bb2ede036ec 且同含 DV1 frame-src *.webcontainer-api.io 与 Q2 ASSET_CSP https://esm.sh。情形C 其他漂移：停手重新登记，不得套静态树、禁 squash、禁 -X ours/theirs、禁整文件取舍。

合入（独立工作树，禁他人脏树）：自回读 main 切本地合入分支，git merge --no-ff fix/oa-lab-dv1-20261206 -m "Merge branch 'fix/oa-lab-dv1-20261206' into main (OA-LAB-DV1-MERGE, /lab run-project entry + preview CSP fix)"。结果树按情形A/B核对（出现第三类差即停，未推送则 reset --hard 回合入前 main）。

合入后门禁（合并树实跑）：npm ci --ignore-scripts rc=0 → npm run typecheck:app rc=0 → bash tests/run_oa_lab_dv1_20261206.sh 须 5/5 → bash tests/run_oa_container_csp_fix_20261202.sh 须 10/10 → OUT=<隔离目录> bash tests/run_oa_wave3_full_suite.sh 情形A须 657/656/0/1 rc=0（失败集∅、skip 同名 A4 R-c [BLOCKED-CODEKNIFE] 1 项、only_cand 恰 DV1 五例）；情形B期望=当时main侧计数+5 DV1 例（以合入前同跑器实测的当时main全量为基逐名对账，only_cand 必须恰 DV1 五例）。时序例外：仅当 OBS-1 等时序用例单点红，先以该侧已编译产物隔离重跑 oa_obs12_retry_banner.test.js 定性——隔离 PASS 才记 flake 放行并登记，隔离 FAIL 判门禁失败；未遇红不得预设 flake。→ npm run build:wave3 情形A入口须 wave3-app-C2Qllj32.js（1059567 B，sha256 2890fe238d2b863ae052ca9170ebf11cde27da941c86196b945109e02b009e2a）；情形B入口以 Q2 合入刀实测入口为准并登记。grep 回读：src/index.js 相对入口/static根process.cwd()/frame-src webcontainer-api.io 在册、bundle 与 src 大写 PLAN=0。构建产物仅清 public/assets 未跟踪项，status 干净（报告工作除外）。

推送与收尾：普通 push 合入分支至 main（禁 force；fix/verify/prep/Q2 源头不得改写）。注意：push main 将触发 .github/workflows/deploy.yml（ci 门 → deploy-production（environment: production）→ scripts/deploy-ci.sh 记录部署前 Worker 版本回滚点并 wrangler deploy → scripts/verify_online.sh 线上冒烟）。合入刀必须回读该 workflow run 至终态（成功/失败/待环境审批如实登记），禁止本地手跑 wrangler deploy 冒充生产路径。随后在 main 追加 docs 收尾提交：以 git checkout prep终稿HEAD -- reports/oa-lab-dv1-mergeprep-20261206.md 取回预演报告（勿合并 prep 分支），另写合入记录 reports/oa-lab-dv1-merge-20261206.md（merge commit、结果树、门禁计数、workflow run 结论、部署前版本回滚点），push 后 ls-remote 回读 main/fix/verify/prep 四值。回滚：未推送 reset --hard 回合入前 main；已推送 git revert -m 1 <merge commit> 并照常推送（触发 CI 重新部署回退树），另在收尾报告写根因；代码面冻结，残留（/container 默认绝对参数、模板切换 143 串扰）只登记不顺修。

【阶段B：部署 landed 后的 agent-browser 线上真机复核（硬门，须部署已生效才判）】
前置 landed 证明先行：curl -i https://agent.stickland.top/lab 须 HTTP 200 且 Content-Security-Policy 的 frame-src 含 https://*.webcontainer-api.io（及 COEP: require-corp、COOP: same-origin）。头缺失=未部署/版本未切，不得判代码 FAIL，先记 PARTIAL 等部署终态；workflow CI 若红，先按回滚条款处置再复核。部署经单独授权执行与否在本刀如实分栏，本阶段只在 landed 后执行，不本地冒充部署。
工具：agent-browser（先 skills get core 再 skills get dogfood，记录版本），真浏览器 headless 独立 session（如 dv1-merge-online），截图留证并在合入报告登记路径+sha256；页面若现登录墙记 BLOCKED-PARTIAL，不得索要/落盘任何凭据。
B1 真任务（static 主门）：打开线上 /lab，快照确认 static 模板与编辑器内 server.js 为 process.cwd() 版；真实点击「运行项目」（快照 ref 点击，禁止 API 直调 __piLabRun），日志链逐项须：mount 4 个文件 → 跳过依赖安装 → spawn node server.js（相对入口字面）→ [port] 3000 open → static server listening on http://localhost:3000 → [server] ready on 3000 -> https://*.local-corp.webcontainer-api.io。预览 iframe 须实渲染标题 Hello from WebContainer + 说明段 + 按钮「点我 +1」+ count = 0；再真实点击预览内按钮，count 变 1；eval 断言无 This content is blocked 文本、#preview.src 为 local-corp.webcontainer-api.io 地址。截图 initial/preview-rendered/preview-clicked。
B2 node 模板（次门）：切换 node 模板运行，须 spawn node main.js 并输出 Node v24… / sorted 1, 1, 2, 3, 4, 5, 6, 9 / sum 31 → exit=0；若首跑因模板切换 143 串扰（3773/3828 已登记残留）以 exit=143 结束而复跑即绿，两次尝试都如实登记、复跑结果计次门；B1 失败不得用 B2 通过顶替。
B3 console/network 零报错：真任务全程后回读 console 与 errors 与 network requests——errors 须 0 行；console 不得有 error 级行（预览应用自身 [log] app.js loaded 一行属日志非报错，逐字登记）；network 须 /lab 200、预览域 *.local-corp.webcontainer-api.io 的 / Document 200、@webcontainer/api 与 runtime/wasm/styles.css/app.js 系列 200，无 CSP 拦截/被拦请求行、无页面资源 4xx/5xx。任一 CSP block 或非 2xx 页面资源失败=B3 FAIL。
B4 已删入口缺席：仓面 grep 大写 PLAN 于 src 与线上入口 bundle = 0；DOM 面对 /lab 与主页 / eval：exact-PLAN 入口 false、独立大写 PLAN 正则（按钮文本集）false、planEntryPresent=false。/lab 按钮集应为启动运行时/运行项目/停止/新窗口打开/server.js/index.html/styles.css/app.js/清空一类现行集。分栏防误判：主页文案 Add plan（CronPanel 建计划按钮）不是已删 PLAN 入口，不计 FAIL 但须登记提及。
B5 390px 无横溢：set viewport 390 844（禁止用 --window-size 冒充）重开 /lab，eval 回读 innerWidth=390、documentElement.clientWidth=390、documentElement.scrollWidth=390、body.scrollWidth=390、hasHOverflow=false，截图呈单列堆叠无横向截断，且该页 errors 仍 0 行。
B6 判据收尾：合入报告逐门登记 B1–B5 实测原文（日志链、count 值、console/errors 行数、network 状态行、eval 布尔、390 数值、每截图 sha256 前缀）。仅当 合入门禁全绿 + workflow 部署成功 + landed 头在册 + B1/B3/B4/B5 全过（B2 按复跑条款）才可落 OA-LAB-DV1-MERGE-DONE/-PASS 类终判；已合入未部署或未 landed 只能落 PARTIAL 并写明待部署面，禁止冒充线上 PASS。凭据值全程不输出、不落盘、未入报告。
```

### 3.3 回滚点（预冻结）

| 点 | 值 |
|---|---|
| main（基线，本刀未写） | `cc15983664ff16bc881718d12402bb057d8e3e81`，树 `ae049fa9d4b98bc086225438abe2c1cfede22bb2` |
| fix 源尖（合并对象） | `92f2617c762d4011602d22bbaa7a6c5aa2a36b59`，树 `eae3994b6e8b3a824a92d1bf5f00d93483713105` |
| verify 锚 | `311cc4e8f032623f47ca85dec2378b01f42cbfbc`，树 `d76de0dae7dfce24c366eb45b16a1935c42c76a9` |
| 合入预测树（情形A） | `e7ad1c7cf5c7b52917ff9a8509f91c73583ab233` |
| DV1×Q2 交叉树（情形B对照） | `dafb3280c095a35ecf716a099c7cd0517576db08`（对 Q2 tip `8138d8c…`） |
| Q2 预备（3838，交叉登记） | `8138d8c3aef4297ea84bd92b1b2f04f81bbfb92a`（快照 `4310d09…` 时交叉树 `50ee7c3f…`） |
| 生产回滚点 | push main 触发的 workflow 中 `scripts/deploy-ci.sh` 记录的部署前 Worker 版本 id（合入刀必须回读该 run 日志登记）；代码回滚以 `git revert -m 1 <merge-commit>` 推送后由同一 CI/CD 重部署回退树 |

## 结论

| 门 | 判定 | 依据 |
|---|---|---|
| Gate0（显式远端、rc=0、独占 tree:0 克隆） | PASS | seg0 回读与题面三值逐字一致；凭据仅元信息 |
| merge-tree 冲突面 | DONE（rc=0） | main×fix 树 `e7ad1c7c…`、main×verify 树 `639e864e…`，冲突 0 文件/0 hunk，等价性逐文件闭环 |
| 双侧全量对称差复算 | PASS | main 652/651/0/1 vs 合并树 657/656/0/1，双 rc=0；失败集对称差 ∅、skip 对称差 ∅、`only_main=∅`、`only_cand`=DV1 五例；双 typecheck rc=0、定向 5/5+10/10、双 build 入口同 hash |
| Q2(3838) 交叠登记 | DONE | 文件交集仅 `src/index.js`，hunk 不相交（≥136 行间隔），双向交叉 merge-tree rc=0（终稿树 `dafb3280…`），顺序任意+情形A/B/C 条款齐备；登记期间 Q2 漂移 docs-only 并已复核 |
| 合入刀任务书 + agent-browser 线上复核面 | DONE | §3.2 全文成稿：合入/门禁/推送/workflow 边界/回滚 + landed 证明、B1 真任务点击、B2 node 次门、B3 console/network 零报错、B4 已删入口缺席、B5 390px 无横溢的硬判据 |
| 合入、部署、线上真机 | 未执行（本刀禁做） | 本 lane 只推 `prep/oa-lab-dv1-mergeprep-20261206`；`main` 终读仍 `cc15983…`，未写 main、未部署 |

- 分段留档：seg0 `d600137…`（Gate0 骨架）→ seg1 `b693922…`（merge-tree+Q2 快照登记）→ 本终稿（seg2 复算+Q2 终稿漂移复核+§3 刀书）。每段推送后均 `ls-remote` 回读 prep/main；终稿推送回读在会话终报给出。
- 残留（沿 3773/3828，非本门）：`/container` 默认参数绝对路径假设、模板切换 `143` 串扰——合入刀只登记、不扩面。
- 本 lane 对 `main`/`fix`/`verify`/Q2 各源头零写入（Q2 tip 漂移为其自身 lane 推进，本报告仅登记并复算）。

OA-LAB-DV1-MERGEPREP-DONE
