# OA-BETA-VERIFY15 — one-agent beta 线上复验（下一轮，四项重验）

- **Lane**: `fix/oa-beta-verify15-20261221` / marker `OA-BETA-VERIFY15-DONE`
- **Repo**: `one-agent`，隔离 checkout `/work/one-agent-oaverify15-0144`
- **性质**: 纯报告，不改业务代码（仅 `reports/` 下报告与证据）
- **Verified beta head**: `b682f7d3919a5979adf5dd4c8952eb6def186cef`（`git ls-remote origin refs/heads/beta`，复验后一致）

## 0. Gate0

| 检查 | 结果 |
| --- | --- |
| hostname | `e45883165c6d`，非 `hcss-ecs-47d5` → 不 BLOCKED；但 12 位 hex 不单独作沙箱证明 |
| `/work` | 正面核对存在：`drwxr-xr-x 9 root root 4096 /work` |
| checkout | 隔离目录 `/work/one-agent-oaverify15-0144`（唯一后缀） |
| 磁盘 | `overlay 108G`，可用 `107G` ≥ 20G |
| insteadOf | 已存在：`https://github.com/` 与 `git@github.com:` → `https://code.stickland.top/v1/cred/v1/git/git/github/`；`https://cnb.cool/` 同理。未改动，凭据未记录 |

## 1. Beta head 与上轮差异

- 上轮（verify13/verify14 所验）：`f88fc86dd4a80d94477a0e1aa75b95564d2babc3`
- 本轮：`b682f7d3919a5979adf5dd4c8952eb6def186cef`（verify14 结算后合入 merge batch CA 等）
- `git diff --stat f88fc86..origin/beta -- src/providers/_meta.json src/providers/models.dev.json src/app/wave3-app.tsx public/index.html public/assets` → **空**（四项相关源码与 live bundle 均无变化）
- live 主入口 `public/assets/wave3-app-oImO4-4a.js`：6,728,798 bytes，sha256 `a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3`（与 verify13/14 记录相同）
- verify14 采用「引用 verify13、不重复验」；本轮为**下一轮重验**，四项逐项重新取证，不依赖上轮结论。

## 2. 四项复验

### 2.1 金库入口（应已移除）

静态/live 证据：

- `rg -n '金库|vault' src worker public/index.html -i`：`src` 仅剩 `error-plain.ts` 的历史注释与 `tests/` 回归守卫；`worker` 无 vault 路由。
- live 主入口逐 token `grep -c`：`金库=0`、`解锁金库=0`、`设置金库=0`、`VAULT_LOCKED=0`、`VaultUnlockPanel=0`、`secret-vault=0`；`pi-logger` 子脚本 `金库=0`。
- 真启动：`GET /vault` → **404**（见 §3）。
- `tests/oneagent_vault_removal_regression_20261218.test.ts`：PASS（源码面无金库 UI 文案/运行时分支，且 live module 入口唯一、bundle 无残留）。

**结论：PASS（仍已移除）。与上轮差异：无（同一 live bundle sha，`/vault` 仍 404）。**

### 2.2 删除二次确认 + 撤销

源码证据 `src/app/wave3-app.tsx`：

- 行菜单首点只 `setConfirmDeleteId(session.id)`（`data-testid=recent-delete-${index}`）。
- 确认态渲染「确认删除」（`recent-delete-confirm-*`）与「取消」（`recent-delete-cancel-*`）；取消只清状态，不删会话。
- 确认后才 `deleteSession`；成功推 6s 撤销 toast「已删除会话「…」」+「撤销」，撤销走 `restoreDeletedSession`。
- `tests/oa_delete_confirm_20261218.test.tsx`（真 DOM/jsdom）：PASS。

**结论：PASS。与上轮差异：无（测试重跑通过；相关源码自 f88fc86 未变）。**

### 2.3 未配 key 提示（可见提示恰好一处）

源码证据：

- `composerReady = gatewayReady && keyReady`；reason 文案按缺失项分别为「未配置网关地址和 API key」/「未配置网关地址」/「未配置 API key」。
- 禁用时占位符保持中性「输入任务」，不重复 blocker 句；reason 行 `data-testid=send-disabled-reason` 带「· 去配置」（`send-disabled-config`）。
- 「去配置」→ `focusApiKey()`，打开设置并聚焦/高亮 `INPUT[aria-label="API key"]`（`data-testid=api-key`）。
- `tests/oa_ui_residual_20261214.test.tsx`：PASS（断言禁用态说明真实 blocker，且「去配置」聚焦 key 字段）。

**结论：PASS。与上轮差异：无（测试重跑通过；相关源码自 f88fc86 未变）。**

### 2.4 模型目录来源

- 运行时来源：`src/providers/settings.ts` 直接 import 已提交快照 `models.dev.json`；注释明确「no runtime fetch of models.dev」。
- `_meta.json`：`sourceUrl=https://models.dev/api.json`，`fetchDate=2026-12-20`，`fetchedAt=2026-12-20T12:14:11.532Z`，`modelCount=396`，guard `[100,4000]`。
- 快照文件实测 sha256 `dc8ae3620a7b20571a1c0725a7dd043126d38fcf95eabd76fd56c0c3d0f6a163`，与 `_meta.sha256` **一致**。
- 运行时调用（编译后模块）：`catalogMeta()` 返回上述 meta；`modelOptions()` = **396**，`chatModelOptions()` = **327**，Auto Router 条目 `openrouter/auto` 存在。
- `tests/providers_catalog.test.ts`：PASS（含 `loadVendoredCatalog` 计数校验、`parseMeta` guard）。

**结论：PASS（来源时间与快照一致，数量一致）。与上轮差异：无（`_meta.json`/`models.dev.json` 自 f88fc86 未变）。**

## 3. 冒烟（真启动 / 接口调用）

纯报告未改代码，但本轮的 live 入口做了真启动冒烟（非 unit/build）：

**模块**: `one-agent` Worker + 已提交 `public/` 静态资产
**命令**: `wrangler dev --local --port 8799`（临时 `.dev.vars` 仅本地、未提交）后 `curl`

```text
GET /       -> http=200 bytes=3249  (title one-agent, 主入口 wave3-app-oImO4-4a.js)
GET /lab    -> http=200
GET /vault  -> http=404
```

原文（wrangler 日志，脱敏）：

```text
[wrangler:info] GET /lab 200 OK (27ms)
{"pi_log":1,"kind":"asset","route":"/vault","method":"GET","status":404,"msg":"static asset miss","attrs":"{\"path\":\"/vault\"}"}
[wrangler:info] GET /vault 404 Not Found (33ms)
```

说明：本地 D1 未建表出现 `D1Error: no such table: logs`，属本地模拟环境未初始化，非产品问题；页面与路由响应正常。

## 4. 定向回归测试

编译 `src` + 4 个相关测试，`/tmp/lane-oaverify15/targeted-build` 运行（node_modules 以 symlink 提供）：

```console
$ tsc <src all .ts/.tsx/.d.ts> /tmp/lane-oaverify15/jsdom-shim.d.ts \
    tests/oneagent_vault_removal_regression_20261218.test.ts \
    tests/oa_delete_confirm_20261218.test.tsx \
    tests/oa_ui_residual_20261214.test.tsx \
    tests/providers_catalog.test.ts \
    --outDir /tmp/lane-oaverify15/targeted-build --rootDir . \
    --target ES2022 --module ESNext --moduleResolution Bundler --jsx react-jsx \
    --strict --skipLibCheck --rewriteRelativeImportExtensions --types node \
    --lib ES2022,DOM,DOM.Iterable
(tsc rc=0)

$ OA_REPO_ROOT=/tmp/lane-oaverify15/targeted-build node --test \
    .../oneagent_vault_removal_regression_20261218.test.js \
    .../oa_delete_confirm_20261218.test.js \
    .../oa_ui_residual_20261214.test.js \
    .../providers_catalog.test.js
```

原文摘要（完整日志见证据目录）：

```text
# tests 16
# pass 16
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

## 5. 类型检查 / 构建新鲜度

```console
$ npm run typecheck:app        # tsc -p tsconfig.app.json
(rc=0)

$ bash scripts/build-wave3-release.sh --check
✓ built in 16.60s
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3
(rc=0)
```

## 6. 新问题

**无。** 四项均 PASS；未发现新的产品问题。本地 D1 未建表仅属本地冒烟环境，不计产品问题。

## 7. 结论

- **Beta head**: PASS（`b682f7d`，复验前后 `ls-remote` 一致）。
- **四项复验**: PASS（金库入口已移除 / 删除二次确认+撤销 / 未配 key 提示单处 / 模型目录来源与快照一致 396 个）。
- **与上轮差异**: 仅 beta head 前移（`f88fc86` → `b682f7d`）；四项相关源码、`_meta.json`、live bundle sha 均未变，结论不变。
- **测试/构建/冒烟**: PASS（定向 16/16、typecheck rc=0、release `--check` rc=0、真启动 `/` `/lab` 200 且 `/vault` 404）。
- **Merge**: N/A in this lane；合并到 beta 后本报告才算完成。

OA-BETA-VERIFY15-DONE
