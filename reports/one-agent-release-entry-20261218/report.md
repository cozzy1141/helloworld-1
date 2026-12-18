# one-agent 发布入口修复 + 两支合入（2026-12-18）

- 分支：`fix/one-agent-release-entry-20261218`
- marker：`ONE-AGENT-RELEASE-ENTRY-DONE`
- 基线：`beta=22a7974`（`22a797461eb02b7d22862b738a3a4bb1173c4ba7`），`main=666b198`（`666b198c2d2197ab50b5240587656652a3708f05`）
- 隔离 clone：`/work/one-agent-one-agent-release-entry-20261218-0ebbb0e15dc0`（未用共享 `/work/one-agent`）
- Gate0：hostname=`0ebbb0e15dc0`，`/work` 存在且可写（实测 `WORK_WRITABLE`），`df` 可用 106G（≥20G），PASS。`git config --global --get-regexp insteadof` 已有 `https://github.com/` → `https://code.stickland.top/v1/cred/v1/git/git/github/` 规则；未读取/回显任何 token/凭据。

## 1. 合入与修复

- 合入审计支 `origin/fix/one-agent-beta-promote-audit-20261218@84427c5`（merge commit `8ae7f9e`）：带入 `reports/oa-beta-promote-audit-20261218/report.md` 与 `tests/oneagent_vault_removal_regression_20261218.test.ts`。
- 合入删除确认支 `origin/fix/one-agent-delete-confirm-20261218@fa06f09`（merge commit `6ebc7f3`）：带入确认/取消删除 UI 与 `tests/oa_delete_confirm_20261218.test.tsx`。
- 发布入口修复：采用审计推荐二选一中的 `fix/one-agent-wave3-entry-20261215@f568472` 机制，cherry-pick 为 `d45ac7c`：
  - `scripts/build-wave3-release.sh` 构建到隔离临时目录（`npm run build:wave3 -- --outDir "$build_dir"`），用 `scripts/wave3_entry.py select --dir "$build_dir/assets"` 从本次构建产物中选唯一含 `mcp-server-retry` 的入口，不再对 `public/assets` 里历史 `wave3-app-*.js` 按字母序猜；校验唯一性/无陈旧品牌串后再复制并切换 `public/index.html`。
  - `vite.config.ts` 增加 `publicDir: false`，隔离构建不拷贝旧 `public/`。
  - 不删除任何旧资产：基线 25 个 `wave3-app-*`（24 个 `.js` + 1 个 `.wasm`）与 43 个 `index-*`（42 个 `.js` + 1 个 `.css`）全部保留；仅新增本次构建产物 19 个。
- 重建 bundle：`bash scripts/build-wave3-release.sh` 成功，`public/index.html` 由 `/assets/wave3-app-CQfSJAWS.js` 切到 `/assets/wave3-app-CHuEiZOY.js`，入口 sha256=`46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629`，提交为 `9ac1ef3`。
- 集成修正：合入删除确认后，旧 DOM 回归 `tests/oa_history_live_paths_20261203.test.tsx` 仍按“单击删除立即消失”断言而失败；已在本支同步为“先确认（首击保留）→ 点击确认后删除”，全量套件转绿。

## 2. FAIL_TO_PASS（修前失败 → 修后同脚本转绿）

脚本：`OUT=/tmp/lane-one-agent-release-entry-20261218/pre-fix-build bash tests/run_oa_wave3_build_entry_selection_20261215.sh`

- 修前（基线 + 测试脚本，未合入口修复）：RC=1，原文节选（脱敏，无凭据）：
  ```
  not ok 1 - release build switches to this build's entry even when stale marker bundles exist
    stderr:
    fake npm: missing --outDir
    2 !== 0
    operator: 'strictEqual'
  ...
  1..4
  # tests 4
  # pass 0
  # fail 4
  # skipped 0
  ```
- 修后（同脚本，`/tmp/lane-one-agent-release-entry-20261218/post-fix-build`）：RC=0，原文汇总：
  ```
  ok 1 - release build switches to this build's entry even when stale marker bundles exist
  ok 2 - release build rejects an ambiguous fresh build without touching public/index.html
  ok 3 - release build fails when this build emits no marker bundle
  ok 4 - static guards: isolated temp build output and no stale public/assets search
  # tests 4
  # pass 4
  # fail 0
  # skipped 0
  ```

## 3. PASS_TO_PASS 相关回归

- `npm run typecheck:app`：RC=0（无错误输出）。
- `OUT=/tmp/lane-one-agent-release-entry-20261218/full-build-2 bash tests/run_oa_wave3_full_suite.sh`：RC=0，原文汇总：`# tests 684` / `# pass 683` / `# fail 0` / `# skipped 1`。
- `node eval/runner.mjs --mode reference`：RC=0，原文：`mode=reference  total=50  pass=50  fail=0`、`Tier A: 10/10   Tier B: 40/40`、`regression gate (Tier A 10/10 + Tier B 40/40): PASS`（eval 生成报告改动已还原，未提交）。
- 删除确认 DOM 测试真跑：`OA_REPO_ROOT=/tmp/lane-one-agent-release-entry-20261218/full-build node --test /tmp/lane-one-agent-release-entry-20261218/full-build/tests/oa_delete_confirm_20261218.test.js`：RC=0，`ok 1 - DOM: row delete asks first; cancel keeps the session; confirm deletes with feedback`，`# tests 1` / `# pass 1` / `# fail 0`。

## 4. 冒烟

| 修改模块 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| 发布脚本/构建入口 | `bash scripts/build-wave3-release.sh` | RC=0；关键行：`entry: wave3-app-CQfSJAWS.js -> wave3-app-CHuEiZOY.js`、`wave3 release entry: /assets/wave3-app-CHuEiZOY.js`、`wave3 release sha256: 46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629`；构建前后旧资产未删（25 wave3-app-* / 43 index-* 保留） |
| 静态服务 + index 引用 bundle 真取 | `python3 -m http.server 8791 --bind 127.0.0.1 --directory public`（后台真启动）后 `curl -sS -o ... -w '%{http_code}' http://127.0.0.1:8791/index.html`，解析唯一 module 入口 `curl ... http://127.0.0.1:8791/assets/wave3-app-CHuEiZOY.js` | 真实响应：`index_status=200 entry=/assets/wave3-app-CHuEiZOY.js bundle_status=200 sha256=46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629` |
| 删除确认 UI（DOM 真渲染+交互） | `OA_REPO_ROOT=/tmp/lane-one-agent-release-entry-20261218/full-build node --test .../tests/oa_delete_confirm_20261218.test.js` | RC=0；`ok 1 - DOM: row delete asks first; cancel keeps the session; confirm deletes with feedback`；`# tests 1 # pass 1 # fail 0` |
| 纯文档/测试报告（审计报告合入） | 无运行时模块改动 | 审计支仅新增报告与静态回归测试；全量套件已覆盖其回归测试 |

## 5. 新问题

- 合入删除确认支时发现旧 DOM 回归 `tests/oa_history_live_paths_20261203.test.tsx` 未随确认流程更新，基线合入后首轮全量套件该 1 项失败（`row disappears true !== false`）；已在本支补“首击仍在 + 点击确认后消失”断言，复跑全量套件 684 tests / 0 fail。无其他遗留新问题。

## 6. 结算

`ONE-AGENT-RELEASE-ENTRY-DONE | fix/one-agent-release-entry-20261218@最终远端头（见推送后 ls-remote 复核） | FAIL_TO_PASS 修前: not ok 1..4, 2 !== 0 / tests 4 pass 0 fail 4 | 修后: 4/4 pass; full suite 684 tests/683 pass/0 fail/1 skip; typecheck rc0; eval 50/50 | 冒烟: build-wave3-release.sh rc0 (CHuEiZOY sha 46237...); http.server curl index 200 + bundle 200; delete-confirm DOM test 1/1 pass | 新问题: 无遗留（已修历史 DOM 回归测试）`
