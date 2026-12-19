# one-agent beta 提升部署 preflight（2026-12-19，纯报告 + 验收清单）

- marker：`OA-BETA-PROMOTE-PREFLIGHT-DONE`
- 分支：`fix/oa-beta-promote-preflight-20261219`（从 `origin/beta` 切出，只新增本报告）
- 会话目录：`/tmp/lane-beta-preflight-0303/`
- 隔离 clone：`/work/oa-beta-preflight-20261218-191712-24446`
- 性质：**纯报告**，不改产品代码；**不部署、不合并 `main`**，只推本报告分支。

## 0. Gate0

**PASS**（本机 hostname=`0c27c2933f4f`，12 位 hex 本身不作为沙箱证据，以下为正面核验）：

- `/work` 真实存在；`df -h /work` 可用 106G（≥20G）。
- `/work/one-agent` 是 git 仓（`git rev-parse --show-toplevel` → `/work/one-agent`）。
- 现有 checkout remote 原文：`origin https://github.com/stickland1101/one-agent.git`（fetch/push 同）。
- `insteadOf` 原文（`/tmp/.gitconfig`）：
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`
  （另有 `git@github.com:`、cnb 两条同形 rewrite）。
- `credential.helper` = `!cred-git-helper`。
- 隔离 clone 经上述 rewrite 指向 broker `code.stickland.top` 成功，未匿名直连 GitHub 私仓。

## 1. 双头与祖先关系

`git ls-remote origin`（2026-12-18T19:20Z）：

```text
e158376f8538e55df7c85e4b5a76ccac1ad6c445	refs/heads/beta
ed69d54326b1ee4f5827408568bc09071b2927c2	refs/heads/fix/oa-assets-rebase-20261219
885c3725015092be50b4311266fecea55c87e947	refs/heads/fix/one-agent-assets-stale-cleanup-20261219
666b198c2d2197ab50b5240587656652a3708f05	refs/heads/main
```

```console
$ git merge-base --is-ancestor origin/main origin/beta; echo $?
0
$ git merge-base --is-ancestor origin/beta origin/main; echo $?
1
$ git rev-list --left-right --count origin/main...origin/beta
0	75
$ git rev-list --left-right --count origin/main...885c372
0	2
$ git merge-base --is-ancestor origin/beta 885c372; echo $?
1
$ git rev-list --left-right --count origin/beta...ed69d54
0	3
$ git merge-base --is-ancestor origin/beta ed69d54; echo $?
0
```

结论：

- **`main` 是 `beta` 的祖先，main-only=0、beta-only=75 → `main → beta` 可 fast-forward。**
- `885c372`（6280 stale-cleanup）基于 `main`（main+2），**不是** beta 的后代（beta...885 = 75/2）。
- `ed69d54`（oa-assets-rebase）是 beta 的后代（beta+3）。

## 2. live bundle 闭包

- `public/index.html:42` 唯一模块入口：`<script type="module" crossorigin src="/assets/wave3-app-DqWKKpuX.js">`。
- 以该入口为根，用 `reports/one-agent-assets-wave3-cleanup-20261218/audit_closure.py` 对 `public/assets` 解析引用闭包：

```console
$ python3 scripts/wave3_entry.py resolve --index public/index.html
wave3-app-DqWKKpuX.js
$ python3 reports/one-agent-assets-wave3-cleanup-20261218/audit_closure.py public/assets wave3-app-DqWKKpuX.js | head -1
25
```

- 闭包总数 **25**，逐个核对 `public/assets/<name>` 存在：**missing=0**。
- beta 内 `wave3-app-*` 共 63 个，闭包外 38 个为历史/回滚资产。
- 对照：`main` 入口仍是旧的 `/assets/index-5285dcbc10.js`；本次提升会切换前端入口，部署后必须按第 5 节复验。

## 3. 6280 / 6291 资产对账

```console
$ git diff --name-status --diff-filter=D origin/main 885c372 | wc -l
16
$ git diff --name-status --diff-filter=D origin/beta ed69d54 | wc -l
0
# 885 删除的 16 个路径逐个在 beta 中检查
$ git cat-file -e origin/beta:<path>   # 16/16 均不存在
present_count=0
```

- `885c372` 相对 main 删除 16 个陈旧 `wave3-app-*` bundle；**这 16 个在 beta 中已全部不存在**（beta 早前的 wave3 清理已删除）。
- `ed69d54` 相对 beta **删除 0 个文件**；3 个 commit 只新增 `reports/one-agent-assets-*` 证据/报告 16 个文件，无产品代码或资产变更。
- 因此：**不要把 `885c372` 先合进 main**。它会让 main 获得 beta 没有的 2 个 commit，破坏 FF；FF 之后再合它则是空操作（其删除已包含在 beta 中）。`oa-assets-rebase` 等不等待都不影响产品内容，只影响证据文档是否进 main。

## 4. 金库入口 / 解锁提示现状

```console
$ rg -n -i 'vault|金库' src worker scripts
src/app/error-plain.ts:5:  * (`生成失败：credential resolution failed: VAULT_LOCKED`). New failures already
src/app/error-plain.ts:18: *   - Pure functions: no network, no vault, no secret access.
$ ls src/app/entry-secret-source.ts
ls: cannot access 'src/app/entry-secret-source.ts': No such file or directory
$ rg -n -i 'vault|金库|解锁' public/index.html   # 无输出
$ rg -c -i 'vault' public/assets/wave3-app-DqWKKpuX.js
0
```

- 仅剩 `error-plain.ts` 两行历史注释；金库入口源文件已不存在；live bundle 中 `vault` 命中 0。
- `src/providers/settings.ts` 明确“no passphrase, no unlock step”；`wave3-app.tsx:1183` 注释为“no unlock step: fill it once and the very next send uses it”。
- 回归测试：`tests/oneagent_vault_removal_regression_20261218.test.ts`。

## 5. 冒烟（模块 + 确切命令 + 结果）

模块：`public/` 静态入口（index + live bundle 闭包）。环境无 chromium/playwright，故为**真实 HTTP 启动冒烟**（静态服务器真启动 + 对入口和全部 25 个闭包模块发真实请求），不做浏览器 DOM 执行。

```console
$ python3 -m http.server 23604 --bind 127.0.0.1 --directory public
$ curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' http://127.0.0.1:23604/<path>
```

结果（26/26 全 200，non200=0）：

```text
/ HTTP 200 bytes=3249
/assets/wave3-app-DqWKKpuX.js HTTP 200 bytes=6726971
/assets/wave3-app-adapters-D1MLuEMQ.js HTTP 200 bytes=9588
/assets/wave3-app-anthropic-messages-OcmNpttB.js HTTP 200 bytes=218286
/assets/wave3-app-classifier-shared-C9F0xq6b.js HTTP 200 bytes=774
/assets/wave3-app-github-copilot-headers-BkGc3mJQ.js HTTP 200 bytes=11884
/assets/wave3-app-google-generative-ai-Db-NdQWm.js HTTP 200 bytes=478009
/assets/wave3-app-json-request-spyEDnYn.js HTTP 200 bytes=1297
/assets/wave3-app-node.browser-CDC3o24E.js HTTP 200 bytes=2136
/assets/wave3-app-node.browser-Dm_mdonR.js HTTP 200 bytes=574
/assets/wave3-app-openai-completions-tOiUclJ1.js HTTP 200 bytes=25053
/assets/wave3-app-openai-decisions-wKCpwjuI.js HTTP 200 bytes=3340
/assets/wave3-app-openai-prompt-cache-BmLgioFH.js HTTP 200 bytes=395996
/assets/wave3-app-openai-responses-DnVKusPk.js HTTP 200 bytes=20833
/assets/wave3-app-openrouter-chat-images-COuyX_Gr.js HTTP 200 bytes=2223
/assets/wave3-app-openrouter-cost-Dn0t07DV.js HTTP 200 bytes=608
/assets/wave3-app-openrouter-finish-reason-B-VQjVdQ.js HTTP 200 bytes=534
/assets/wave3-app-openrouter-images-CEjjzZo5.js HTTP 200 bytes=1907
/assets/wave3-app-openrouter-images-shared-BuF_efac.js HTTP 200 bytes=1446
/assets/wave3-app-opfs-C2XQBNMU.js HTTP 200 bytes=10545
/assets/wave3-app-portable-BmMaWIJD.js HTTP 200 bytes=73017
/assets/wave3-app-provider-retry-C21XuZeT.js HTTP 200 bytes=3739
/assets/wave3-app-quickjs-DxHHhBGO.wasm HTTP 200 bytes=637405
/assets/wave3-app-sanitize-unicode-cmozpu7l.js HTTP 200 bytes=125
/assets/wave3-app-transform-messages-CHMfGTvB.js HTTP 200 bytes=10307
/assets/wave3-app-typesafe-system-one-xnWiml14.js HTTP 200 bytes=3684
```

服务端 access log 对以上请求均为 200；测试后已停止服务。

## 6. 提升定版建议

**结论：整提 FF（`main → beta`），不 cherry-pick，不必等 rebase 再提。**

- `main` 是 `beta` 祖先且 main-only=0，直接 `--ff-only` 即可，无需 merge commit。
- 不 cherry-pick：beta 的 75 个 commit 已包含全部产品改动；6280 的 16 个删除在 beta 中早已生效，单独 cherry-pick `885c372` 只会制造重复历史。
- 不等 `oa-assets-rebase`：`ed69d54` 相对 beta 只新增报告/证据，删 0 文件；提升后如需把证据带进 main，可再 FF 到 `ed69d54`（或直接关闭该支）。
- 顺序建议：**先 FF `main → beta`，再处理 `885c372`/`ed69d54`**。若先合 `885c372` 到 main，会失去 FF 并产生分叉。
- 本 lane 未执行任何合并/部署。

## 7. 部署后回测清单

| # | 区域 | 操作 | 期望 | 证据/测试 |
|---|---|---|---|---|
| 1 | 金库入口 | 打开首页/设置，查找“金库/vault”入口 | 入口不存在；无金库页面可进入 | `tests/oneagent_vault_removal_regression_20261218.test.ts`；bundle `vault` 命中 0 |
| 2 | 解锁提示 | 首次启动、填写 secret、刷新页面 | 不出现解锁/passphrase 提示；secret 填写后下一次发送即可用，刷新后无需解锁 | `src/providers/settings.ts`（no passphrase/unlock）+ 同测试 |
| 3 | 删除确认 | 会话列表行菜单→删除；再点取消；模拟持久化删除失败 | 第一次点击不删除，出现“确认删除/取消”；取消后行保留；失败时行恢复并提示；成功后可撤销 | `tests/oa_delete_confirm_20261218.test.tsx`（`wave3-app.tsx` OA-DELETE-CONFIRM） |
| 4 | 窄屏 | 375/390/640/767/768/1280 宽度逐档检查：会话菜单、删除确认、设置、输入框 | ≤767px 为 bottom sheet 而非整页接管；≤640px 无横向溢出；按钮可点、文案不截断；≥768px 恢复常规布局 | 手动 viewport + `oa_ui_residual_20261214.test.tsx` 等 UI 回归 |
| 5 | 启动/缓存 | 部署后强刷/清缓存再打开；Network 看入口与闭包 | index 200、入口与 25 个闭包 chunk 全 200、无 console 报错、无旧入口 `index-5285dcbc10.js` 残留 | 本报告第 5 节 + 部署环境 DevTools |
| 6 | 回滚面 | 确认旧入口/旧资产仍可回滚 | 回滚入口与闭包可用（不删回滚资产） | 63 个 bundle = 25 live + 回滚/历史 |

## 8. 新问题

**无阻断性新问题。** 注意项（非阻断）：`885c372` 基于 main 而非 beta，且其 16 个删除在 beta 已生效；若先合入 main 会破坏 FF。建议按第 6 节顺序处理。

## 9. 结论

**GO（可整提 FF）**：

- 双头：main=`666b198` 是 beta=`e158376` 的祖先，main-only=0，可 FF。
- live 闭包：25/25 存在，index+25 个真实 HTTP 请求全部 200。
- 6280/rebase：16 个删除在 beta 已生效；rebase 支只加证据文档，无产品 delta。
- 金库入口已移除，live bundle 0 残留；解锁提示无残留代码路径。
- 提升后按第 7 节做部署后回测（金库入口/解锁提示/删除确认/窄屏）。

本 lane 只推报告分支，未合并/提升 `beta` 或 `main`，未部署。
