# one-agent P2 残项修复 seal（2026-12-05，fresh relay）

## seg0 续接骨架（checkpoint）
- 基线分支：`fix/oa-p2-residual-20261205` @ `bf1207cad8e804b24c2f370472fc19fe55945cc3`（回读无漂移）
- 显式远端：`https://github.com/stickland1101/one-agent.git`；本 lane 禁写 `main`，仅推此分支
- 前任 conv 3413（sol 绑定面终止后 disconnect，非任务失败）：已完成段待核 `52912c9` 保护性提交、`bf1207c` 候选双侧套件段，不重做已推段
- 本会话：Tinsel fresh relay，自检查点续接收口；workdir 声明 `/home/collin/one-agent`，执行仓 `/tmp` 独占目录 tree:0+sparse/no-checkout 取仓

## Gate0
- hostname：`ab61190fe30a`
- 凭据：`~/.config/git/credentials` 由 `/work/credstage/.git-credentials` 复制，`chmod 600`，`credential.helper=store`
- `git ls-remote https://github.com/stickland1101/one-agent.git HEAD` rc=0，HEAD=`274d9e03d783e7af1ebec02695b831bc848ca75d`
- PATH 前缀：`/work/rclone-bin-stage:/usr/local/bin:/usr/bin:/bin:/usr/games`

## 待收口计划
- [x] 核对 `52912c9`：P2-7 依赖覆盖、P2-8 MCP `tools/list_changed` 订阅链、P2-3 `find` 相对路径根语义（patch 脚本侧）
- [x] 核对 `bf1207c`：P2-3 旧 grep bundle 升级（`patch_grep_v38.py` 新标记幂等 + `public/assets/index-977f244e94.js` 产物 + ReDoS 计时断言修正）
- [x] 双侧套件对账：TS 全量套件 + `tests/grep_backtest.py`；失败集对称差为 0 或逐项定性
- [x] 终稿：更新本报告（每块 ≤60 行），commit+push+ls-remote 回读；`public/` 仅在残项本身要求时触碰（bf1207c 已含，见核对节）

## 约束
- 纯前端不变：WebContainer/Pyodide 浏览器内、无服务端沙箱；不新增服务端执行面
- seal 后 P2 合入由监督另派 fresh 合入刀；本报告终态 marker 见文末串行追加节

## 核对 3413 已完成段：`52912c9`（保护性提交）
- P2-7：`package.json` overrides `cross-spawn@7.1.2` / `undici@8.14.1`，lockfile 同步；指定旧版本（7.0.6 / 7.30.1）已消除。整体 audit 仍非零（见对账节），不宣称零漏洞。
- P2-8：`McpClient.subscribeToolsChanged` 以 GET SSE 监听 `notifications/tools/list_changed`（共享流+退避重连），`McpToolRegistry` 连接后订阅、断开/重连时退订并刷新，Worker 对 GET 透传流式 body；新增 `tests/mcp_client.test.ts` fixture 断言通知到达。定性：无真实上游 SSE 集成测试，fixture+代码链路+全量绿为据。
- P2-3（脚本侧）：`patch_grep_v38.py` 的 `find` 块改为根目录边界检查 + 相对路径匹配、去尾斜杠；`grep_backtest.py` 新增两例相对 `src` 断言（见下节实跑）。

## 核对 3413 已完成段：`bf1207c`（候选双侧套件段）
- 旧 v38 bundle 升级：新增独立幂等标记 `__piGrepV38RelativeFind`，已含 v38 helper 的 bundle 不重复插入 helper；`/tmp` 副本复现 `index-bf013bef6d.js` 经现行脚本生成 `index-977f244e94.js`（sha 前缀一致），且 13 个 v38 旧 bundle 的 `/tmp` 升级尝试均 rc=0（未写入仓）。
- `public/` 定性：`bf1207c` 新增 `public/assets/index-977f244e94.js` 属残项本身（旧 bundle 升级产物），本 seal lane 未再改 `public/`；仓内仅该一例升级产物，其余历史快照未批量升级，当前 `public/index.html` 入口为 `wave3-app` 非该 monolith，不宣称 live 入口已切换。
- 幂等：对 `977` 副本再跑脚本输出“已是 __piGrepV38RelativeFind，跳过”，rc=0。
- ReDoS 断言修正：新实现用工具内 `tool_ms`（非含 800KB bundle 加载的墙钟）判 <2000ms，旧实现 8s 超时负向基线保留。

## 双侧套件对账（基线 `e756c06` vs 候选 `2ea0814` 基线 `bf1207c` 代码段）
- TS 全量 `tests/run_oa_wave3_full_suite.sh`：候选 576 tests / 575 pass / 0 fail / 1 skipped；基线 575 / 574 / 0 / 1（与旧报告基线一致）。两边 `not ok` 集均为空，失败集对称差 = 0。
- 通过名差集：候选仅多 `McpClient listens for tools/list_changed over the Streamable HTTP SSE channel`，基线无独有通过项；计数增量与 `52912c9` 新增测试吻合。
- grep 回测 `tests/grep_backtest.py --js public/assets/index-977f244e94.js --baseline-js public/assets/index-d174332543.js`：74/74 PASS，含 T10 两例相对路径 find、T9 负向超时+新实现拒绝。
- `./node_modules/.bin/tsc -p tsconfig.app.json --noEmit` 候选 rc=0；全量 runner 宽类型检查两边同报既存 warning（exit 2，非测试失败），对称无新增。
- `npm ci --ignore-scripts` 两边 rc=0：候选 audit 5（1 moderate/4 high），基线 6（+1 critical）；仅主张指定两依赖版本已覆盖，不主张 audit 清零。

## 终态与约束
- 纯前端不变：无服务端沙箱/执行面新增；订阅走浏览器 SSE + Worker 代理透传，符合既有架构。
- 本 lane 仅推 `fix/oa-p2-residual-20261205`（seg0 `2ea0814` + 本终稿），未写 `main`；P2 合入由监督另派 fresh 合入刀，合入时请带上上节 `public/` 与 audit 定性。
- 旧报告 `reports/oa-pi18-p2-fix-20261205.md` 中 P2-3/P2-7/P2-8 的 unresolved 以本报告核对节为准取代。

<!-- marker: OA-P2-FIX-DONE -->
