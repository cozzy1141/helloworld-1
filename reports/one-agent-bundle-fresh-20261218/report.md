# one-agent bundle 落后源码根治（2026-12-18）

- 分支：`fix/one-agent-bundle-fresh-20261218`
- marker：`ONE-AGENT-BUNDLE-FRESH-DONE`
- 基线：`beta=bcccab4cf3110093e0a90771e1a18cc5ecbce491`（`ls-remote` 实测）
- 隔离 worktree：`/work/one-agent-bundle-fresh-20261218`
- 会话临时目录：`/tmp/lane-bundle-fresh/`
- Gate0：`/work` 存在且可写，`df -h /work` 可用 107G（≥20G）；`git config --get-regexp 'url\..*\.insteadof'` 已把 GitHub/CNB 重写到 `code.stickland.top` broker；未读取任何密钥值。**PASS**。
- lane_notify：`start`、checkpoint `milestone` 已发。
- 迁移备注：会话期间发生网关迁移，旧隔离目录两次丢失；最终结果均在本 worktree 重新生成、实跑验证并推送，证据以本次实跑输出为准。

## 1. 根因

- `beta=bcccab4` 上 `public/index.html` 的 module 入口为 `/assets/wave3-app-CHuEiZOY.js`（由 `9ac1ef3` 构建，sha256 `46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629`）。
- beta 随后合入 `c0e6c73`（compaction context token 计数修正）等源码改动，但仓内 bundle 未同步重建，committed live bundle 落后源码。
- 既有 `scripts/build-wave3-release.sh` 只在 CI 工作区构建并把 `public/index.html` 切到新产物，没有校验“仓内提交的入口是否与当前源码构建一致”；因此 CI 能部署新包，但仓库内 committed bundle 可持续陈旧，本地/静态预览仍拿到旧包。

## 2. 方案（最小真修复，单机制）

复用唯一构建/发布入口 `scripts/build-wave3-release.sh`：

1. 新增 `--check` 模式：隔离临时目录构建源码 → `scripts/wave3_entry.py select` 选唯一新入口 → 反查 `public/index.html` 当前 module 入口 → 将新产物与 `public/assets/<committed_entry>` 逐字节比较（并比较文件名）。不一致即非零退出、打印 committed/source 入口与 sha256，不修改任何 tracked 文件。
2. 在 GitHub Actions（`.github/workflows/deploy.yml`）与 CNB（`.cnb.yml`）的“生成并切换 Wave 3 生产 bundle”之前增加 `bash scripts/build-wave3-release.sh --check` 门：仓内 bundle 落后源码即构建失败。
3. `package.json` 增加 `npm run check:bundle-fresh` 方便本地自检。
4. 实跑 `bash scripts/build-wave3-release.sh` 从当前 beta 源码重建 bundle 并切换 `public/index.html`，提交新产物；不删除任何既有资产，live + rollback 闭包全部保留。

## 3. 改动文件

- `scripts/build-wave3-release.sh`：新增 `--check` 陈旧校验模式。
- `.github/workflows/deploy.yml`：CI 构建前增加 bundle 新鲜度门。
- `.cnb.yml`：CNB 构建前增加同一门。
- `package.json`：增加 `check:bundle-fresh` 脚本。
- `tests/oa_wave3_build_entry_selection_20261215.test.ts`：新增 2 条 `--check` 失败/通过回归。
- `public/index.html`：入口 `wave3-app-CHuEiZOY.js` → `wave3-app-DqWKKpuX.js`。
- `public/assets/`：仅新增本次源码构建的 19 个 `wave3-app-*` 文件（0 删除、0 修改旧文件），wave3 文件总数 44 → 63。

新增 19 个文件：`wave3-app-DqWKKpuX.js`、`wave3-app-adapters-D1MLuEMQ.js`、`wave3-app-anthropic-messages-OcmNpttB.js`、`wave3-app-classifier-shared-C9F0xq6b.js`、`wave3-app-github-copilot-headers-BkGc3mJQ.js`、`wave3-app-google-generative-ai-Db-NdQWm.js`、`wave3-app-json-request-spyEDnYn.js`、`wave3-app-node.browser-CDC3o24E.js`、`wave3-app-node.browser-Dm_mdonR.js`、`wave3-app-openai-completions-tOiUclJ1.js`、`wave3-app-openai-decisions-wKCpwjuI.js`、`wave3-app-openai-responses-DnVKusPk.js`、`wave3-app-openrouter-chat-images-COuyX_Gr.js`、`wave3-app-openrouter-images-CEjjzZo5.js`、`wave3-app-openrouter-images-shared-BuF_efac.js`、`wave3-app-opfs-C2XQBNMU.js`、`wave3-app-provider-retry-C21XuZeT.js`、`wave3-app-transform-messages-CHMfGTvB.js`、`wave3-app-typesafe-system-one-xnWiml14.js`。

## 4. bundle 新旧对应证据

修前 `--check` 真实失败（FAIL_TO_PASS）：

```console
$ TMPDIR=/tmp/lane-bundle-fresh bash scripts/build-wave3-release.sh --check
...
✓ built in 16.93s
STALE committed bundle: public/index.html -> /assets/wave3-app-CHuEiZOY.js (sha256=46237ad1dd41805f6b48d74a849aa60415cfcfa184184624968dcfccfae06629)
  source build entry: /assets/wave3-app-DqWKKpuX.js (sha256=4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56)
  run 'bash scripts/build-wave3-release.sh' and commit the rebuilt bundle
PRE_CHECK_RC=1
```

重建真实输出：

```console
$ TMPDIR=/tmp/lane-bundle-fresh bash scripts/build-wave3-release.sh
✓ built in 16.38s
entry: wave3-app-CHuEiZOY.js -> wave3-app-DqWKKpuX.js
wave3 release entry: /assets/wave3-app-DqWKKpuX.js
wave3 release sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
RELEASE_BUILD_RC=0
```

不误删闭包证据：重建前对 44 个旧 `wave3-app-*` 做 sha256 manifest，重建后逐项校验 `old_missing []`、`old_changed []`；`wave3_count_before=44 after=63`。

修后 `--check` 通过：

```console
$ TMPDIR=/tmp/lane-bundle-fresh bash scripts/build-wave3-release.sh --check
✓ built in 16.41s
wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js
wave3 bundle sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
POST_CHECK_RC=0
```

## 5. 测试

| 检查 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck:app` | RC=0 |
| 构建入口选择 + 新鲜度回归 | `OUT=/tmp/lane-bundle-fresh/build-entry-tests bash tests/run_oa_wave3_build_entry_selection_20261215.sh` | RC=0；`# tests 6` / `# pass 6` / `# fail 0`（含新增 `--check` 失败/通过 2 条） |
| 全量 Wave3 套件 | `OUT=/tmp/lane-bundle-fresh/full-build bash tests/run_oa_wave3_full_suite.sh` | RC=0；`# tests 690` / `# pass 689` / `# fail 0` / `# skipped 1` |

## 6. 冒烟

| 修改模块 | 确切命令 | 结果原文（脱敏） |
|---|---|---|
| 发布脚本构建入口 | `TMPDIR=/tmp/lane-bundle-fresh bash scripts/build-wave3-release.sh` | RC=0；`entry: wave3-app-CHuEiZOY.js -> wave3-app-DqWKKpuX.js`；`wave3 release entry: /assets/wave3-app-DqWKKpuX.js`；`wave3 release sha256: 4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56`；旧 44 文件 0 删除 0 修改，总数 63 |
| 新鲜度检查门 | `TMPDIR=/tmp/lane-bundle-fresh bash scripts/build-wave3-release.sh --check` | 修前 RC=1（`STALE committed bundle: ...CHuEiZOY... source build entry ... DqWKKpuX`）；修后 RC=0（`wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js`） |
| 静态服务 + 入口页/入口 bundle/闭包 HTTP 真取 | `python3 -m http.server 8931 --bind 127.0.0.1 --directory public` 后台真启动，`curl` 取 `/index.html` 与解析出的 module 入口；Python urllib 遍历三套闭包真取 | `HTTP index_status=200 entry=/assets/wave3-app-DqWKKpuX.js bundle_status=200 bundle_bytes=6726971 bundle_sha256=4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56`；`live entry=wave3-app-DqWKKpuX.js files=25 all_200=True bad=[]`；`rollback_CHuEiZOY entry=wave3-app-CHuEiZOY.js files=25 all_200=True bad=[]`；`rollback_CQfSJAWS entry=wave3-app-CQfSJAWS.js files=25 all_200=True bad=[]`；`wave3_total 63` |
| CI/CNB 配置（静态接线） | GitHub `deploy.yml` 与 `.cnb.yml` 在发布构建前加入同一 `--check` step；本地真跑同命令已覆盖其逻辑 | 见上；无额外运行时模块 |

## 7. 新问题

无阻断新问题。

既有观察延续：本次重建在保留两套历史闭包（`CHuEiZOY` 与 `CQfSJAWS`）的前提下新增一套闭包，wave3 文件数 44 → 63；未删除任何资产。后续若需清理，必须先证明候选文件不在当前 live 与保留回滚闭包内。

## 8. 合入 beta 下一步与风险

- 下一步：将 `fix/one-agent-bundle-fresh-20261218` 合入 `beta`；若合入时 beta 又有新源码提交，CI 的 `--check` 会明确失败并提示以 `bash scripts/build-wave3-release.sh` 重建后提交，不会再静默保留陈旧 bundle。
- 风险 / 闭包：本次 0 删除，live（`DqWKKpuX` 25 文件）+ 回滚（`CHuEiZOY` 25、`CQfSJAWS` 25）闭包全部保留且冒烟全 200。`--check` 依赖 Vite 构建产物确定性（`package-lock.json` 已锁定版本）；若依赖/构建配置变化导致 hash 变化，会触发重建要求，这是预期行为。CI 会多跑一次隔离构建（约 17s）用于新鲜度检查。

## 9. 结算

`ONE-AGENT-BUNDLE-FRESH-DONE | fix/one-agent-bundle-fresh-20261218@最终远端头（推送后 ls-remote 复核） | 根因: committed live bundle CHuEiZOY 落后 beta 源码(c0e6c73等) | 方案: build-wave3-release.sh 新增 --check 逐字节校验源码构建与仓内入口，GitHub/CNB CI 发布前接线，npm check:bundle-fresh | 重建: CHuEiZOY(46237a…) -> DqWKKpuX(4adcfb…), 0 删除旧 44, 新增 19, wave3 44->63 | 测试: typecheck rc0; build-entry 6/6; full suite 690 tests/689 pass/0 fail/1 skip | 冒烟: build rc0; --check 修前 rc1/修后 rc0; http.server index 200 + entry 200 (sha 4adcfb…) + live25/rollback CHuEiZOY25/rollback CQfSJAWS25 全 200 | 新问题: 无阻断（观察: 保留回滚闭包导致 wave3 数量增加）`
