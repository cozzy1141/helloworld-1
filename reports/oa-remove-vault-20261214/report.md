# OA-REMOVE-VAULT-20261214 — 移除本地金库：网关 + API key 直接存浏览器，填完即发

- 分支：`fix/one-agent-remove-vault-20261214`（基于 lane 起点 `origin/beta` = `666b198`，
  当时与 `origin/main` 同点；此后 beta 被其他 lane 推进到 `47496a8`，见 §5）
- 隔离克隆：`/work/one-agent-remove-vault-20261214`
- 临时文件/证据原始路径：`/tmp/lane-oa-remove-vault/`
- 目标：口令加密的金库挡住「开箱即用」——刷新后 key 不持久、发送前必须解锁
  （`VAULT_LOCKED`）、设置面板被金库面板和解释文案挤占。本次整块删除。

## 0. Gate0（写任何文件之前）

| 检查 | 结果 |
| --- | --- |
| hostname 不是控制面 `hcss-ecs-47d5` | PASS（`a377c08ac09f`） |
| `/work` 存在且剩余 > 20G | PASS（92G avail） |
| 克隆基线 | `origin/beta` = `666b198`（存在，且等于 `origin/main`） |

Gate0 通过前没有产生任何仓库写入。

## 1. 改了什么

### 1.1 删除（整块，不留死缝）

源码（`git rm`，10 个）：

```
src/execution/secret-vault.ts          src/execution/vault-session.ts
src/execution/vault-snapshot-bridge.ts src/execution/host-credentials.ts
src/app/host-vault-wiring.ts           src/app/entry-secret-source.ts
src/app/credential-guide.ts            src/providers/credential.ts
src/ui/VaultUnlockPanel.tsx            src/ui/SnapshotStoragePanel.tsx
```

用例与夹具（纯金库面，删除；其余改写而不是删）：

```
tests/oa_secret_vault_14c2.test.ts             tests/oa_secret_vault_wiring.test.ts
tests/oa_vault_entry_source_g0.test.ts         tests/oa_vault_flow_ux_20261214.test.tsx
tests/oa_vault_init.test.tsx                   tests/oa_vault_providerkey_write.test.ts
tests/oa_vault_write_contract.test.ts          tests/oa_vault_failfix2.test.tsx
tests/vault_unlock_ui.test.tsx                 tests/oa_gapq5_vault_eviction.test.tsx
tests/oa_s3_vault_panel.test.tsx               tests/oa_s3_wiring.test.tsx
tests/oa_s3_wiring_bridge.test.ts              tests/oa_secret_resolver_adopt.test.ts
tests/oa_idb_wiring.test.ts                    tests/oa_vault_evidence_20261130.mjs
tests/oa_idb_evidence_wiring_20261130.mjs      tests/oa_vault_write_scan.mjs
tests/oa_vault_entry_bundle_assert.py          tests/fixtures/oa-vault-evidence/**
tests/run_oa_vault_*.sh（6 个）                 tests/run_oa_secret_vault_*.sh（2 个）
tests/run_oa_secret_resolver_adopt.sh          tests/run_oa_idb_wiring.sh
```

### 1.2 行为（用户可见）

- **设置面板**：网关地址 + API key 两个输入框，直接写 `localStorage`
  （`oa-wave3-settings-v1`）。每次按键即持久化（`applySettings` → `saveSettings`），
  刷新后原样恢复；**不经过任何口令/解锁步骤**，填完的下一次发送直接使用该 key。
- **发送门槛**：`composerReady = 网关非空 && key 非空`。缺失时发送置灰，只显示
  一行短提示（`未配置网关地址和 API key` / `未配置 API key`）与「去配置」，
  「去配置」直接聚焦 key 输入框。
- **错误面**：凭据类错误只给中文一句话 + 「去配置」，不再有
  `VAULT_LOCKED`/`VAULT-UNAVAILABLE`/`INVALID_SECRET_SOURCE` 这类原始码；
  快照存储错误改回普通存储词汇（`SNAPSHOT_*` 锁定/解密码删除）。
- **快照存储**：`snapshot-storage-async.ts` 只剩 IndexedDB 明文 JSON 读写；
  设置面板里的「快照与存储」金库面板整块删除。
- **构建**：`vite.config.ts` 不再注入 `__OA_BUILD_SECRET_SOURCE__`；
  `OA_SECRET_SOURCE`（env/vault 回滚开关）随模块一起消失。
- **旧金库数据**：`oa.secret-vault.14c2.v1.*` 及历史入口密文一律**当未配置**：
  读取路径不存在、没有迁移、没有提示、没有报错。浏览器实测预置乱码索引/条目后
  刷新，页面无弹窗、无 `role=alert`、发送仍可用（见 §4）。这些残留字节本身不
  删除（不写入不可读数据、避免误判），对应用完全不可见。
- **host-bridge**：删除只服务金库的 `credentialKey` / `credentialResolver`
  注入面；桥接请求不再带凭据字段（该 seam 前端已无调用方）。

### 1.3 入口与产物

- `npm run build:wave3` → `public/assets/wave3-app-BWu1JDo3.js`
  （6,722,620 B，sha256 `e2d45f8fa0202428422da566a02bb3928c96ef58024536ae973cdb5928779391`，
  含 `mcp-server-retry`，`vault`/`金库`/`VAULT_LOCKED` 计数 0）。
- `scripts/build-wave3-release.sh` 切换 `public/index.html`：
  `index-5285dcbc10.js` → `wave3-app-BWu1JDo3.js`（闭包 25 个文件，缺失 0）。
- 旧入口分块 18 个：16 个被本次构建取代而删除，2 个（`openrouter-cost`、
  `sanitize-unicode`）内容未变、哈希相同，仍在新闭包里故保留。本次构建新增
  23 个文件（22 个 JS 分块 + `wave3-app-quickjs-*.wasm`），闭包自洽。

## 2. 静态检查

```
$ npm run typecheck:app     # tsc -p tsconfig.app.json
（无输出，exit 0）

$ npm run build:wave3       # vite build --config vite.config.ts
✓ built in 19.25s（入口 sha256 = e2d45f8f…79391）

$ grep -rn 'vault\|金库\|VAULT_LOCKED\|VAULT_UNAVAILABLE\|OA_SECRET_SOURCE\|__OA_BUILD_SECRET_SOURCE__' src
（无输出）

$ grep -rn -i 'vault\|金库\|VAULT_LOCKED' src public/index.html vite.config.ts scripts/build-wave3-release.sh
（无输出）

$ grep -rn -i 'vault\|金库\|VAULT_LOCKED' tests
tests/oa_webcontainer_fileio_gates_real_20261202.mjs:386: "/vault"   # 站点路由探针，与本功能无关（§6）
```

## 3. 回归

```
$ bash tests/run_oa_wave3_full_suite.sh
# tests 650
# pass 649
# fail 0
# skipped 1        （既有 skip：beta 上就被标记 superseded 的一条）
# duration_ms 134991
```

- 基线（`origin/beta`，`/tmp/lane-oa-remove-vault/baseline-suite.log`）：
  786 tests / 783 pass / 2 skip / **1 fail** ——
  `not ok 412 - P5 no asset/build-surface rollback rode along with the relink`
  （`public/index.html` 仍指 `index-*.js`）。本次入口切到 `wave3-app-*` 后该
  断言转绿，故失败数 1 → 0，未新增任何失败。
- 用例数从 786 降到 650 是删除纯金库用例的结果（不是跳过）。
- A4「写失败可见」GREEN 门保留并通过：`tests/oa_a4_writefail_visible.test.ts`
  现在验证「设置直存 + 写失败可见 + 恢复后重试成功」。

## 4. 真实浏览器验证（Chromium，桌面 + 窄屏）

服务：`python3 -m http.server 8971 --directory public`（真实构建产物、真实
`public/index.html` 入口）。脚本：`verify.mjs`（Playwright 1.65 / Chromium 1259，
`/tmp/.cache/ms-playwright`）。每个视口 23 项检查、0 失败、0 console error、
0 pageerror。

| 视口 | 检查 | 结果 |
| --- | --- | --- |
| 桌面 1280×860 | 23 | 23 PASS / 0 FAIL |
| 窄屏 540×900 | 23 | 23 PASS / 0 FAIL |

覆盖点（两个视口都跑同一套）：

1. 初始未配置：输入框禁用，短提示 `未配置网关地址和 API key · 去配置`；
   页面无「金库/解锁/口令」字样，无 `VAULT_LOCKED`/`VAULT-UNAVAILABLE`。
2. 设置面板只有「模型与网关」：网关、API key 两个输入，无口令面板、
   无快照存储区块。
3. 填入网关 + key **立即**可发送（提示行消失），`localStorage` 里
   `oa-wave3-settings-v1` 同时含 `baseUrl` 与 `apiKey`；localStorage 无任何
   vault/passphrase 键；页面正文不回显 key。
4. 预置 `oa.secret-vault.14c2.v1.index`（乱码）+ 一条垃圾 entry 后刷新：
   无对话框、无 alert、key 与网关原样恢复、发送仍可用。
5. 刷新后直接发送：`POST /api/proxy` 真实到达（用 route 拦截证明未被口令门挡住），
   envelope 内无 passphrase/vault 字段。
6. 清空 key：发送再次置灰，提示收敛为 `未配置 API key`（短提示）。

证据：`evidence.json`（含每项 PASS/FAIL 与计数）、
`desktop-*.png`、`narrow-540-*.png`。

## 5. 与在途/已落金库分支的关系

- **本 lane 进行期间 beta 前进了**：`666b198` → `f47d08f`（合入
  `fix/one-agent-vault-actions-20261214`）→ `47496a8`（合入
  `fix/one-agent-error-plain-20261214`）。本分支没有 rebase/合并它们
  （lane 约定不许合并），所以仍停在自己的基线上。
- 与金库分支（`fix/one-agent-vault-actions-20261214`、
  `fix/one-agent-vault-flow-20261214`）的冲突按本 lane 约定**以本分支为准**：
  它们改的正是本分支整体删除的金库面（`VaultUnlockPanel`、`vault-*` 模块、
  `oa_vault_*` 用例）。它们想达成的效果（「别把金库说成可选」「凭据错误
  给人话、只留一个动作」）在本分支里以「根本没有金库这一步」+「配置/重试
  两个动作」实现，因此合并时**金库文件保持删除、相关用例保持删除**，
  不要把它们恢复回来。
- beta 上的 `fix/one-agent-error-plain-20261214`（`src/app/error-plain.ts`、
  `src/ui/TranscriptError.tsx` 及其用例）与本分支**不冲突且应保留**：它是
  错误展示层的通用改进，与凭据来源无关。建议的合并解析 = 本分支的删除 +
  beta 的 `error-plain` 新增；`src/app/wave3-app.tsx` 以本分支为底再接入
  `error-plain` 的调用点（本分支该文件已不含任何 vault 分支逻辑）。
- 未合并、未删除任何其他分支；只推本分支。`beta`/`main` 的移动都来自
  其他 lane（`git log 666b198..47496a8` 可查），本 lane 未推送过它们。

## 6. 有意保留的历史物（非产品代码）

| 位置 | 为什么保留 |
| --- | --- |
| `public/assets/index-5285dcbc10.js` 等旧 `index-*` 构建 | CI 回测（`tests/tool_timeout_backtest.py`、`stream_truncation`、`loop_guard` 等）按文件名 pin 这些历史产物作基线；不是线上入口。 |
| `reports/**` 中的 vault 字样与历史证据 | 历史记录，不改写。 |
| `tests/oa_webcontainer_fileio_gates_real_20261202.mjs` 的 `/vault` 路由探针 | 探测的是与本功能无关的站点路由白名单。 |
| `public/index.html` 里 `index-7282b95bd7.css` | 本次构建把样式内联进 JS，CSS 链接沿用现存文件，未改。 |

## 7. 复现

```bash
cd /work/one-agent-remove-vault-20261214
npm run typecheck:app
npm run build:wave3
bash scripts/build-wave3-release.sh     # 切入口 + 校验闭包
bash tests/run_oa_wave3_full_suite.sh

python3 -m http.server 8971 --directory public &
node reports/oa-remove-vault-20261214/verify.mjs   # 需要仓库外的 playwright
```

## 8. 提交与 head

代码 + 用例 + 产物 + 证据提交：

```
46e42462d5b50fc0fa0ce21a7885c04c0a3292c1
```

本报告单独一笔提交紧随其后（只改 `reports/oa-remove-vault-20261214/`）。
分支 head 以 `git ls-remote` 为准：

```bash
git ls-remote https://github.com/stickland1101/one-agent.git \
  refs/heads/fix/one-agent-remove-vault-20261214
```

只推了 `fix/one-agent-remove-vault-20261214`；`beta`/`main` 未动，未合并、未删分支。

### 分支 head（撰写/推送时实测）

```
20ac907b7bc8f0537488d359a7b5db4bf15ff9fc   refs/heads/fix/one-agent-remove-vault-20261214
```

该 head 即「代码 + 用例 + 产物 + 证据 + 本报告」的完整状态。此后若再有人只改
`reports/oa-remove-vault-20261214/` 里的措辞，`git diff 20ac907..HEAD --stat`
只会列出本目录；代码/测试/产物仍以 `20ac907` 为准，评审可用上面那条
`ls-remote` 复核。

---

OA-REMOVE-VAULT-20261214-DONE
