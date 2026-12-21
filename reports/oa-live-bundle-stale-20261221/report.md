# OA-LIVE-BUNDLE-STALE 结算报告

- Marker: `OA-LIVE-BUNDLE-STALE-DONE`
- Lane / 分支：`fix/oa-live-bundle-stale-20261221`
- 隔离目录：`/tmp/lane-oabundle2103/`
- 基线：`beta` = `b808388b9b96ed0bbca7e247f7da9c24ce388301`
- 范围：只推本支；未合 beta/main，未部署。

## 1. 结论

VERIFY46-NEW-01（P1）确认并修复：beta `b808388` 的 live bundle
`public/assets/wave3-app-YeuVCotF.js` 落后于源码，`build-wave3-release.sh --check`
rc=1。根因不是单次手滑，而是**新鲜度门只接在 main 部署流水线**：`21ec9e0`
刷新 bundle 后，源码修复 `354aa71` 合入 beta，但 beta/PR 没有任何 CI 检查
已提交 bundle。已重建 bundle 并把现成的 `--check` 接到 beta push / PR 触发上，
另加接线回归测试。修复后 `--check` rc=0、整树套件 rc=0、真浏览器关键页冒烟 rc=0。

## 2. Gate0（正面核落点）

| 检查 | 实际 | 结论 |
|---|---|---|
| hostname ≠ 控制面 `hcss-ecs-47d5` | 本次沙箱主机名随会话迁移变化（`cae8a63a317d` → `cf79546b83c6` → `69d09d257a95`），均非 `hcss-ecs-47d5` | PASS |
| `/work` 存在且目标仓是 git 仓 | `/work/one-agent` 存在，`git rev-parse --show-toplevel` = `/work/one-agent` | PASS |
| remote 经 insteadOf 指向 broker | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（及 `git@github.com:`）；origin 重写为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| df 充足 | `overlay 108G，Avail 101G（7% used）` | PASS |

未匿名直连 github.com；凭据由 capability broker 提供，本报告不含任何凭据值。

## 3. 缺陷复现与根因

修复前（beta 源码 + 已提交产物，真实运行）：

```console
$ bash scripts/build-wave3-release.sh --check
✓ built in 39.69s
STALE committed bundle: public/index.html -> /assets/wave3-app-YeuVCotF.js (sha256=0ae1bb0b7ab7b428166192bbc007c2c475d0c7daee83a472e559153249352e77)
  source build entry: /assets/wave3-app-Bv3O2v3X.js (sha256=01b8515f800512ef1fecae986863c5631752cd8fb2c4f5fc795544bfc814bf20)
  run 'bash scripts/build-wave3-release.sh' and commit the rebuilt bundle
check-before-rc=1
```

时间线（`git show -s --format='%ci %s'`）：

- `21ec9e0` 2026-12-21 04:27:10Z `fix: refresh stale wave3 bundle for OA-BETA-VERIFY39`
- `354aa71` 2026-12-21 07:27:44Z `fix(ui): focus the field that actually blocks sending from 去配置`
- `b808388` 2026-12-21 08:00:56Z beta HEAD

`git merge-base --is-ancestor 21ec9e0 354aa71` 为真，`354aa71` 又是 beta 祖先：
最后一次刷新早于源码修复，且 `--check` 只被 `.github/workflows/deploy.yml`
的 main push 触发，beta 合入时无人拦截。旧 bundle 在真实浏览器里把「仅缺网关」
的「去配置」焦点落到 `api-key`，而源码已改为 `gateway-base`，即源码有修复、
实际产物没有。

## 4. 修复（根因，不是手动刷一次）

1. 用现成发布脚本从当前源码重建并原子切换：
   `bash scripts/build-wave3-release.sh` → `wave3-app-YeuVCotF.js -> wave3-app-Bv3O2v3X.js`，
   提交 `public/index.html` + 新 assets。
2. `.github/workflows/deploy.yml` 增加 `pull_request`（base main/beta）与
   `push: branches: [main, beta]`，复用同一条 `build-wave3-release.sh --check`
   步骤；`deploy-production` 仍保留 `if: github.ref == 'refs/heads/main'`，
   beta/PR 不会部署。没有复制第二套检查逻辑。
3. 新增 `tests/oa_live_bundle_ci_wiring_20261221.test.ts` 静态守卫：
   检查真实 `--check` 步骤、beta/PR 触发、以及部署仍仅 main，防止接线被静默删掉。

## 5. 验证

### 5.1 Bundle 新鲜度（分支头）

```console
$ bash scripts/build-wave3-release.sh --check
✓ built in 18.45s
wave3 bundle fresh: /assets/wave3-app-Bv3O2v3X.js
wave3 bundle sha256: 01b8515f800512ef1fecae986863c5631752cd8fb2c4f5fc795544bfc814bf20
check-final-rc=0
```

### 5.2 类型检查

```console
$ npm run typecheck:app
> tsc -p tsconfig.app.json
typecheck-app-rc=0
```

### 5.3 整树套件（696 套件门）

第一次整树运行出现 1 个既有 live 测试的异步泄漏，不是本次改动路径：

```console
# tests 698
# pass 696
# fail 1
# skipped 1
# duration_ms 422404.533942
full-suite-rc=1
# Error: Test "Q4 live: pre-turn entry compaction persists + steering queues and delivers mid-run"
#   ... generated asynchronous activity after the test ended ...
#   "ReferenceError: window is not defined"
```

单测重跑与第二次整树均通过：

```console
$ OA_REPO_ROOT=/tmp/oa-full-build node --test /tmp/oa-full-build/tests/oa_gap_q4_wave3_live.test.js
ok 1 - Q4 live: pre-turn entry compaction persists + steering queues and delivers mid-run
# pass 1
# fail 0
q4-rerun-rc=0
```

```console
$ bash tests/run_oa_wave3_full_suite.sh
# tests 697
# pass 696
# fail 0
# skipped 1
# duration_ms 144489.776735
full-suite-2-rc=0
```

（697 = 既有 696 通过/跳过项 + 本支新增 1 个接线守卫；1 skipped 是仓库既有跳过项。）

### 5.4 真浏览器关键页冒烟

真启动（本地 Worker + 本地 D1）：

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oabundle2103-state/wrangler-state --file schema.sql -y
d1-rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8846 \
    --persist-to /tmp/lane-oabundle2103-state/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8846

$ curl -s -o /dev/null -w 'GET / HTTP %{http_code}\n' http://127.0.0.1:8846/
GET / HTTP 200
$ curl -s -o /dev/null -w 'GET /api/logs/health HTTP %{http_code}\n' http://127.0.0.1:8846/api/logs/health
GET /api/logs/health HTTP 200
$ curl -s http://127.0.0.1:8846/ | grep -o 'src="/assets/wave3-app-[^"]*"'
src="/assets/wave3-app-Bv3O2v3X.js"
```

Playwright 1.66.1 + Chrome Headless Shell 161.0.8219.4，预置 localStorage
`oa-wave3-settings-v1` = 有 API key、空网关，点「去配置」：

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-oabundle2103-state/ms-playwright node smoke.mjs
{
  "entry": "/assets/wave3-app-Bv3O2v3X.js",
  "reason": "未配置网关地址 · 去配置",
  "focused": "gateway-base",
  "gatewayAttention": true,
  "keyAttention": false,
  "errors": []
}
smoke-rc=0
```

即服务中的新 bundle 已包含 `354aa71` 的焦点修复（旧 bundle 此处为 `api-key`）。

## 6. 修改模块冒烟

| 模块/路径 | 确切命令 | rc 原文 |
|---|---|---|
| live bundle 重建/新鲜度（`scripts/build-wave3-release.sh` + `public/index.html` + assets） | `bash scripts/build-wave3-release.sh --check` | `wave3 bundle fresh: /assets/wave3-app-Bv3O2v3X.js`；`check-final-rc=0` |
| CI 接线（`.github/workflows/deploy.yml`） | `OA_REPO_ROOT=/tmp/oa-full-build node --test /tmp/oa-full-build/tests/oa_live_bundle_ci_wiring_20261221.test.js` | `# pass 1`；`wiring-test-rc=0` |
| 浏览器关键路径（真启动 + 真接口 + 真点击） | 见 §5.4 `wrangler dev` + Playwright `smoke.mjs` | `GET / HTTP 200`；`GET /api/logs/health HTTP 200`；`smoke-rc=0` |

不是只跑 unit/build：浏览器冒烟是真 Worker、真 HTTP、真 DOM 点击。

## 7. 新问题（本轮发现，非 NEW-01 本体）

1. **大 pack 推送 HTTP 400（工具/传输层，已绕过）**
   `git push` 推送约 3 MB 的 bundle pack 时稳定失败：
   `error: RPC failed; HTTP 400 ... send-pack: unexpected disconnect while reading sideband packet`（push-rc=1）。
   原因是默认 `http.postBuffer` 下 git 使用 chunked 传输；改为
   `git -c http.postBuffer=104857600 push`（Content-Length）后 rc=0。
   已推送到本支，未涉及任何凭据。
2. **`oa_gap_q4_wave3_live` 偶发异步泄漏（测试 flake，未定性为产品缺陷）**
   第一次整树运行时 test 结束后仍有异步活动（`window is not defined`）；
   单测重跑与第二次整树均 rc=0。作为观察项记录，不当作 PASS 掩盖，也未在本支改该测试。

## 8. 过程资源 / 不存在怎么办

- 用到：`/work/one-agent`（只读查询 remote/insteadOf）、隔离 clone
  `/tmp/lane-oabundle2103`、npm registry、Playwright 浏览器 CDN、本地
  `wrangler dev`/workerd、本地 D1、capability broker git remote。
- `/tmp` 在会话迁移中会被清空：已按远端分支重新 clone 并重放，所有关键节点
  先推 checkpoint；最终以远端分支头为准。
- 若 npm registry / Playwright CDN / wrangler 起不来：应如实 UNKNOWN/blocked，
  不换算成 PASS；本轮三者均真实可用（rc 原文见上）。
- 未整读大文件/整仓；用 `rg` 定位后小段读取。

## 9. 欠账（入 PLAN）

- beta/main 合并、部署、canary 未做（本 lane 明确只推本支；背压/canary UNKNOWN）。
- 观察项：`oa_gap_q4_wave3_live` 的异步泄漏 flake（本轮未复现）。
- 传输观察：大 pack 需 `http.postBuffer` 调整，属环境工具链，不是产品代码。

## 10. 推送范围与自核

- 只推 `fix/oa-live-bundle-stale-20261221`；未合 beta/main，未部署。
- 基线 `b808388`；本支独有提交 = 本报告提交加之前的 3 个（PLAN、CI 接线、
  bundle 重建），`git rev-list --count b808388..HEAD` > 0。
- 推送后以 `git ls-remote --heads origin fix/oa-live-bundle-stale-20261221`
  自核：远端头 = 本报告提交，且 ≠ `b808388`。
