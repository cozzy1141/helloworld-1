# OA-VERIFY46-LIVE-ENTRY 结算报告（pre-push 旁路修复）

- Marker: `OA-VERIFY46-LIVE-ENTRY-DONE`
- 分支: `fix/oa-verify46-live-entry-20261222`
- 隔离目录: `/work/oa-verify46-ea024a4b/repo`（唯一后缀 `ea024a4b`）
- 会话 tmp: `/tmp/oa-verify46-ea024a4b`
- 基线: `beta` = `3c1436c5e189d1bdcf146f67b58243bba9c4096e`（开工 `ls-remote` 实测）
- 代码提交: `79d36bde40a6d42decc4c5a2cb6ff30e8c0eb85c`
- 范围: 只推本 fix 支；未合 beta/main，未部署。

## 1. 结论

- 任务快照所指 `b808388` 的 live entry stale 问题（源码变更进入 beta 而
  `public/index.html` 仍指向旧 wave3 bundle）已由既有提交
  `9591c33` / merge `3faf26e` 与后续重建 `630ccd9`、`3c1436c` 修复；
  当前 beta `3c1436c` 上 `bash scripts/build-wave3-release.sh --check`
  实测 `rc=0`，不再复现旧 stale。
- 但复核既有 pre-push 门时发现一个真实 P1 旁路：门只检查当前工作树，
  不检查实际推送提交。若 stale live entry 已提交，推送前仅在工作树删掉/重建，
  门会放行并把这个 stale 提交推到 `beta`/`main`。
- 本支先加失败夹具复现该旁路（修复前 `rc=1`），再做最小修复：
  `scripts/hooks/pre-push` 改为对每个实际推送的 `local_sha` 执行
  `git archive` 到临时目录，再在该提交树上运行同一条
  `scripts/build-wave3-release.sh --check`。修复后夹具 `rc=0`，
  全树测试 709 pass / 1 skipped / 0 fail，真实调用与 Wrangler/Chromium 冒烟均通过。

## 2. Gate0（正面条件）

| 检查 | 实际 | 结论 |
|---|---|---|
| 租约宿主可用 | 本会话隔离目录 `/work/oa-verify46-ea024a4b/repo`，tmp `/tmp/oa-verify46-ea024a4b` | PASS |
| `/work/one-agent` 是 git 仓 | `git -C /work/one-agent rev-parse --is-inside-work-tree` 可用 | PASS |
| remote 经 insteadOf 指向 broker | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof=https://github.com/`；origin 有效 URL 为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| df >= 20G | `overlay 108G 7.2G 101G 7%`（Avail 101G） | PASS |
| 主机名 | `85f8c0c22a7e`（12 位 hex；仅记录，不单独证明沙箱） | 记录 |
| 隔离 clone | `git clone --branch beta --single-branch` 到 `/work/oa-verify46-ea024a4b/repo`；未使用共享 checkout | PASS |
| 禁止项 | 未匿名直连 github.com；未使用 `--no-filter` / `--unshallow` / `--find-object`；凭据值未入日志/报告 | PASS |

说明：`executor-one-agent.md` 在隔离执行环境及 `/work`、`/tmp` 下未找到，
本报告按任务消息内嵌的验收与 Gate0 条件执行，不伪造已读记录。

## 3. 远端头核对（任务快照 vs 实测）

```console
$ git ls-remote --heads origin refs/heads/beta refs/heads/main
3c1436c5e189d1bdcf146f67b58243bba9c4096e	refs/heads/beta
0fda30a1cb7b9006dc293ed9d6f2a6477e92c9b7	refs/heads/main
$ git merge-base --is-ancestor b808388 3c1436c ; echo $?       # 0
$ git merge-base --is-ancestor 9591c33 origin/beta ; echo $?   # 0
```

任务分发快照为 `beta=b808388`；实测 beta 已前进到 `3c1436c`，旧 stale 修复与重建
均已包含在祖先中。未对 main/beta 推送或合并。

## 4. 缺陷复现与根因

既有 pre-push 门修复前逻辑：

```bash
done
[ "$gate" -eq 1 ] || exit 0
if bash scripts/build-wave3-release.sh --check; then exit 0; fi
```

`build-wave3-release.sh --check` 在当前工作树读取 `public/index.html` 与
`public/assets`，并不读取将要推送的 commit tree。因此以下场景会发布 stale live entry：

1. 提交一个 stale live entry（夹具用已提交的 `.stale` 标记模拟）；
2. 工作树删除该标记（模拟本地已刷新但未提交）；
3. `git push origin beta`：旧门检查工作树通过，stale commit 到达远端。

修复前夹具原文（失败）：

```text
not ok 2 - pre-push gate checks the pushed commit, not uncommitted working-tree files
  error: 'stale committed tree must be refused'
  expected: 0
  actual:   0
  operator: 'notStrictEqual'
...
# tests 4
# pass 3
# fail 1
fixture-before-rc=1
```

## 5. 失败夹具与最小修复

- 夹具更新：`tests/oa_live_entry_prepush_gate_20261222.test.ts`
  - 原有 stale 用例改为提交 `.stale` 后再推送，并提交重建后的删除，使夹具语义与真实触发条件一致；
  - 新增“工作树干净但被推送提交仍含 stale”的失败夹具。
- 最小修复：`scripts/hooks/pre-push`
  - 收集所有目标为 `refs/heads/beta` / `refs/heads/main` 的非零 `local_sha`（去重）；
  - 对每个 `sha` 用 `git archive` 解出到一个会话级临时目录，软链现有
    `node_modules`，在该提交树中运行 `bash scripts/build-wave3-release.sh --check`；
  - 任一提交树陈旧则拒绝 push 并保留原提示与 `--no-verify` 应急出口；
  - 非 live 分支、删除推送不触发检查。

修复后同夹具原文：

```text
ok 1 - pre-push gate blocks a stale live entry on beta and leaves the remote head untouched
ok 2 - pre-push gate checks the pushed commit, not uncommitted working-tree files
ok 3 - pre-push gate does not run for non-live branches
ok 4 - hook is wired into npm prepare and calls the real freshness check
# tests 4
# pass 4
# fail 0
fixture-after-rc=0
```

## 6. 检查项清单登记（修改面）

| 面 | 本支动作 | 与在飞 7978/7991 面关系 |
|---|---|---|
| `scripts/hooks/pre-push` | 修改（按推送提交树检查） | 无交集，未触碰业务 UI/source |
| `tests/oa_live_entry_prepush_gate_20261222.test.ts` | 修改（提交态夹具） | 无交集 |
| `reports/oa-verify46-live-entry-20261222-r2/REPORT.md` | 新增结算报告 | 无交集 |
| `public/index.html`、`public/assets/**` | 未改（当前 beta 已 fresh） | 未触碰 |
| `src/**`、`worker/**`、`package.json`、`.github/workflows/deploy.yml`、`wrangler.toml` | 未改 | 未触碰 |

未触碰既有旧报告 `reports/oa-verify46-live-entry-20261222/REPORT.md`，避免改写历史结算。

## 7. 验证

### 7.1 类型检查

```console
$ npm run typecheck:app
> workspace@1.0.0 typecheck:app
> tsc -p tsconfig.app.json
typecheck-app-rc=0
$ ./node_modules/.bin/tsc -p tsconfig.json
tsc-project-rc=0
```

### 7.2 全树测试

```console
$ OUT=/tmp/oa-verify46-ea024a4b/full-suite \
  TMPDIR=/tmp/oa-verify46-ea024a4b/tmp \
  bash tests/run_oa_wave3_full_suite.sh
...
1..710
# tests 710
# suites 0
# pass 709
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 240713.27397
full-suite-rc=0
```

### 7.3 Live entry 新鲜度

```console
$ TMPDIR=/tmp/oa-verify46-ea024a4b/tmp bash scripts/build-wave3-release.sh --check
...
✓ built in 21.19s
wave3 bundle fresh: /assets/wave3-app-CBpeJUXu.js
wave3 bundle sha256: 2fb63e75c6ffe56d3651e182a69340e8e30e002bf3e165ee9f91a1d97b345e61
final-check-rc=0
```

### 7.4 快速验证节（修改模块真调用）

模块：`scripts/hooks/pre-push`。确切命令：安装本支 hook 后，向临时 bare remote
真实执行一次推到 `refs/heads/beta` 的 `git push`，触发 hook 的
`git archive` + 真实 `build-wave3-release.sh --check`（非 stub，非纯 unit）：

```console
$ bash scripts/install-git-hooks.sh
install-git-hooks: installed live-entry pre-push gate: /work/oa-verify46-ea024a4b/repo/.git/hooks/pre-push
$ git init --bare -q /tmp/oa-verify46-ea024a4b/hook-remote.git
$ TMPDIR=/tmp/oa-verify46-ea024a4b/tmp \
  git push /tmp/oa-verify46-ea024a4b/hook-remote.git HEAD:refs/heads/beta
...
✓ built in 32.43s
wave3 bundle fresh: /assets/wave3-app-CBpeJUXu.js
wave3 bundle sha256: 2fb63e75c6ffe56d3651e182a69340e8e30e002bf3e165ee9f91a1d97b345e61
To /tmp/oa-verify46-ea024a4b/hook-remote.git
 * [new branch]      HEAD -> beta
hook-real-push-rc=0
remote-beta=79d36bde40a6d42decc4c5a2cb6ff30e8c0eb85c
local-head=79d36bde40a6d42decc4c5a2cb6ff30e8c0eb85c
```

### 7.5 Wrangler + Chromium 真打开冒烟

模块：live entry / Wave 3 启动路径。确切命令：本地 D1 schema，`wrangler dev --local`，
Playwright Chromium 打开 `http://127.0.0.1:8856/` 并等待 `#boot` 消失：

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-verify46-ea024a4b/wrangler-state --file schema.sql -y
d1-rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8856 \
    --persist-to /tmp/oa-verify46-ea024a4b/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8856

$ curl -sS -o served-index.html -w '%{http_code}' http://127.0.0.1:8856/
200
served-entry=/assets/wave3-app-CBpeJUXu.js
served-entry-http=200 bytes=6733497

$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-verify46-ea024a4b/browser/browsers \
  BASE=http://127.0.0.1:8856 node /tmp/oa-verify46-ea024a4b/browser-tools/smoke.mjs
{
  "base": "http://127.0.0.1:8856",
  "httpStatus": 200,
  "bootRemoved": true,
  "appTextLength": 38251,
  "moduleEntries": ["/assets/wave3-app-CBpeJUXu.js"],
  "assetResponses": [
    {"url": "/assets/pi-logger-c5fd8d090d.js", "status": 200},
    {"url": "/assets/index-7282b95bd7.css", "status": 200},
    {"url": "/assets/wave3-app-CBpeJUXu.js", "status": 200},
    {"url": "/assets/wave3-app-opfs-BwLQc1Wj.js", "status": 200}
  ],
  "consoleErrors": [],
  "pageErrors": []
}
smoke-rc=0
```

## 8. 新问题

- 发现并已在本支修复的 P1 旁路：pre-push 门只验工作树不验被推提交树。
  - 现象：提交 stale live entry 后仅清理工作树，旧 hook 放行并更新远端 beta。
  - 证据：修复前夹具 `pre-push gate checks the pushed commit...` 失败，
    `notStrictEqual` expected 0 actual 0，`fixture-before-rc=1`；修复后 4/4 pass。
  - 影响：绕过原有 `OA-VERIFY46-ENTRY` 门，使 stale bundle 可再次发布到 beta/main。
  - 建议 executor 段：所有本地 hook 门校验对象都应是实际推送 SHA 的树，不得信任
    可能被未提交改动污染的工作树；同仓其他 pre-push/pre-commit 门可复查同类模式。
  - 处置：已发 `lane_notify` milestone（lane `oa-verify46-live-entry-20261222`），
    本支已修复并完成上面的真调用与全树验证，等待合并。
- 环境说明：`executor-one-agent.md` 在该执行环境缺失，未计入产品缺陷。

## 9. 结算

已结算待合（settled pending merge）。本支只推 `fix/oa-verify46-live-entry-20261222`，
未合 beta/main，未部署。最终头以推送后
`git ls-remote origin refs/heads/fix/oa-verify46-live-entry-20261222` 自核为准。
