# OBS-A legacy index 块修复段1收尾报告

- 远端：`https://github.com/stickland1101/one-agent.git`
- 工作分支：`oa-obs-a-fix-20261204`
- 当前本地分支：`oa-obs-a-fix-seg1-20261204`
- 基线 `origin/main`：`35b20c99af7d86287879320836a23402df4be53c`
- 恢复检查点：`026968b9b52446d8d7e4b387a9b2a51083b74ea8`
- 约束：分支-only；未修改 `main`；未部署。

## Gate0 与恢复

- `/work/credstage/.git-credentials` 与 `/work/credstage/.config/git/credentials` 均存在，均为 397 字节、0600；凭据内容未读取、未打印、未写入报告。
- 已将 `/work/credstage/.config/git/credentials` 复制到 `~/.config/git/credentials` 并设置 0600。
- 全局 `credential.helper` 已设置为 `store`。
- 对显式远端执行 `timeout 60 git ls-remote https://github.com/stickland1101/one-agent.git HEAD`：rc=0，HEAD=`35b20c99af7d86287879320836a23402df4be53c`。
- 从远端分支 `oa-obs-a-fix-20261204` 恢复检查点，使用 `--filter=tree:0 --no-checkout`、sparse checkout 和独占目录 `/work/one-agent-obs-a-seg1-final-20261204T063002Z`；未执行 raw 全量 clone/fetch，也未使用 `blob:none`。
- 仓内 identity：`one-agent OBS-A fixer <one-agent-obs-a-fix@localhost>`。
- 恢复后工作树干净，HEAD 与远端检查点均为 `026968b9b52446d8d7e4b387a9b2a51083b74ea8`。

## 实施内容

已推送的 `026968b9` 包含以下段1变更：

- 将 CI、eval、测试和 `scripts/patch_*` 的历史 legacy index 输入迁移到明确的 `tests/fixtures/legacy-index/` 路径；保留 33 个历史 bundle 的相对 symlink fixture。
- 将默认 prompt 校验迁移到已提交的 `prompts/*.md` 与 `prompts/_prompt-manifest.json`；显式 bundle 参数仍支持历史提取。
- 更新 prompt 来源说明和 `src/config/prompts.ts`，不再把已删除 public bundle 作为默认权威来源。
- 删除 `public/assets/index-163e46240a.js` 和 `public/assets/index-f1ffd22c6f.js`。
- 保留其余 `public/assets/index-*.js` 字节不变。

## 验证结果

- `node scripts/prompt_extract.mjs check`：通过；4 个版本化 prompt 与 companion manifest 均通过。
- `node --check scripts/prompt_extract.mjs`：通过。
- `npx tsc -p tsconfig.json`：通过。
- `npm run typecheck:app`：通过。
- worker TypeScript 编译：通过。
- `npm run build:wave3`：通过；构建生成的临时产物已恢复，未进入提交。
- `node eval/runner.mjs --mode reference`：Tier A `10/10`，Tier B `40/40`，总计 `50/50`，PASS。
- `python3 tests/session_entries_v49_backtest.py --js tests/fixtures/legacy-index/index-6b43af336f.js --baseline-js tests/fixtures/legacy-index/index-96f833cf00.js`：`67/67 PASS`。
- `bash tests/run_oa_wave3_full_suite.sh`：573 tests，572 pass，1 skipped，0 fail。
- 剩余 `public/assets/index-*.js` 与 `origin/main` 逐文件 SHA-256 对照：通过。
- `worker/src` 与 `origin/main`：逐字节一致。
- `src/app/mcp-registry.ts` 与 `src/mcp`：与 `origin/main` 一致。
- 两个指定删除项已确认不存在；工作树在报告修改前无测试副作用。

## 未完成验证与限制

- `tests/p1_events_compat_usage_backtest.py` 需要历史输入 `tests/fixtures/legacy-index/index-9d9cfceffd.js`。当前仓库的 fixture 目录没有该文件，直接运行返回 `ENOENT`；该 fixture 也不在当前 `public/assets` 中。未伪造或改写不相干 bundle，因此该项记录为环境/输入限制。
- 浏览器抽验在当前租约环境不可用，未声称通过；按要求记录为 `PARTIAL`。

<!-- OA-OBS-A-STAGE1-CHECKPOINT -->
OA-OBS-A-FIX-PARTIAL
