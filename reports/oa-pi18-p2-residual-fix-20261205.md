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
- [ ] 核对 `52912c9`：P2-7 依赖覆盖、P2-8 MCP `tools/list_changed` 订阅链、P2-3 `find` 相对路径根语义（src 侧）
- [ ] 核对 `bf1207c`：P2-3 旧 grep bundle 升级（`patch_grep_v38.py` 新标记幂等 + `public/assets/index-977f244e94.js` 产物 + ReDoS 计时断言修正）
- [ ] 双侧套件对账：TS 全量套件 + `tests/grep_backtest.py`；失败集对称差为 0 或逐项定性
- [ ] 终稿：更新本报告（每块 ≤60 行），commit+push+ls-remote 回读；`public/` 仅在残项本身要求时触碰（bf1207c 已含，见核对节）

## 约束
- 纯前端不变：WebContainer/Pyodide 浏览器内、无服务端沙箱；不新增服务端执行面
- seal 后 P2 合入由监督另派 fresh 合入刀；本报告终态 marker 见文末串行追加节
