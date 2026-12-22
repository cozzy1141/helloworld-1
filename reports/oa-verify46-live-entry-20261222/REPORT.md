# OA-VERIFY46-LIVE-ENTRY 结算报告

- Marker: `OA-VERIFY46-ENTRY-DONE`
- 分支: `fix/oa-verify46-live-entry-20261222`
- 隔离目录: `/work/oa-v46-01a29d49`（唯一后缀 `01a29d49`）
- 基线: `beta` = `630ccd9eb622422662e787e0daf3276356fec54c`（开工时 `ls-remote` 实测）
- 范围: 只推本 fix 支；未合 beta/main，未部署。

## 1. 结论

- 任务快照说 beta 头是 `bb93563`，实测已前进到 `630ccd9`（7911 的
  `fix/merge-oa-batch-20261222-1733` 已重建 wave3 live entry）。`bb93563` 仍是
  `630ccd9` 的祖先。
- 在 `bb93563` 上可真实复现 `build-wave3-release.sh --check` rc=1（见 §4）；
  在现头 `630ccd9` 上 rc=0。即 7911 已把当前 live entry 刷新，本支不再改
  `public/index.html` / `public/assets`，避免与 7911 冲突。
- 复发根因不是单次手滑：合入 beta 的 merge 可以带上 source 变更而 live entry 仍是
  上一次 build，而现有 CI 门在 push 之后才跑，拦不住已经落到 beta 的 stale merge。
- 本支修复：新增 pre-push 门，只对推 `beta`/`main` 时运行同一条
  `build-wave3-release.sh --check`，stale 即拒绝 push；由 `npm prepare` 安装。
  先写的失败夹具在修复前 rc=1，修复后 rc=0。

## 2. Gate0（正面条件）

| 检查 | 实际 | 结论 |
|---|---|---|
| 落租约宿主 | 本会话隔离目录 `/work/oa-v46-01a29d49`，会话专属 tmp `/tmp/oa-v46-01a29d49` | PASS |
| `/work/one-agent` 是 git 仓 | `git -C /work/one-agent rev-parse --is-inside-work-tree` 可用 | PASS |
| remote 经 insteadOf 指向 broker | 全局 `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof=https://github.com/`；origin 有效 URL 为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| df >= 20G | `overlay 108G，Avail 107G` | PASS |
| 主机名 | `a02a14d80924`（12 位 hex；只作记录，不单独证明沙箱） | 记录 |
| 隔离 clone | `git clone --branch beta --single-branch --depth 50` 到 `/work/oa-v46-01a29d49`；未使用共享 checkout | PASS |

未匿名直连 `github.com`；凭据由 capability broker 提供，本报告不含凭据值。

## 3. 远端头核对（任务快照 vs 实测）

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
630ccd9eb622422662e787e0daf3276356fec54c	refs/heads/beta
23ff809384ffc82627dfff762010bbb14c7f2ed3	refs/heads/main
$ git merge-base --is-ancestor b808388 630ccd9 ; echo $?   # 0
$ git merge-base --is-ancestor bb93563 630ccd9 ; echo $?   # 0
```

- `b808388` 2026-12-21 08:00:56 +0000 beta merge HEAD。
- `bb93563` 2026-12-22 07:55:31 +0000（任务快照头，现已不是头）。
- `630ccd9` 2026-12-22 09:56:24 +0000 `build(wave3): rebuild live bundle from merged 7824+7869 sources [MERGE-OA-BATCH-1733]`。

## 4. 缺陷复现与根因

在独立 worktree `/tmp/oa-v46-probe-bb93563`（bb93563，不共享 checkout）真实运行：

```console
$ bash scripts/build-wave3-release.sh --check
✓ built in 57.96s
STALE committed bundle: public/index.html -> /assets/wave3-app-C3v9TJ-v.js (sha256=5fe7febe8bdad1b3512b485ae570eec22abedfe41f3b4f9352294bb25ec3286c)
  source build entry: /assets/wave3-app-i5srScJR.js (sha256=a6266106fe14fff2a9622359771020face08032de86a203df3a9d9924836a770)
  run 'bash scripts/build-wave3-release.sh' and commit the rebuilt bundle
check-rc=1
```

同一检查在现头 `630ccd9`：

```console
$ bash scripts/build-wave3-release.sh --check
✓ built in 24.51s
wave3 bundle fresh: /assets/wave3-app-BxAQuzNd.js
wave3 bundle sha256: 94740c8e5ff33575089a92be9f77540d9980883eda194ca464850e332d9e0361
final-check-rc=0
```

`b808388` 的第二父提交带来 `src/app/wave3-app.tsx` 等 source 变更（`git diff --stat b808388^2 b808388`），但 merge 没有重建 `public/index.html` 指向的 bundle。之后虽有 CI 检查，它只在 push 后运行；直接推 beta 时 stale merge 已经落地。此前 `reports/oa-live-bundle-stale-20261221/` 已加过 CI 接线，但没有客户端 push 门，所以 `bb93563` 再次 stale。

## 5. 失败夹具与修复

夹具: `tests/oa_live_entry_prepush_gate_20261222.test.ts`。它建临时 bare remote + work repo，真实执行 `git push origin beta` / `git push origin fix/not-live`，并断言 stale 时远端头不变、非 live 分支不触发检查。

修复前（hook 尚不存在）：

```console
# tests 3
# pass 0
# fail 3
error: "ENOENT: no such file or directory, open '.../scripts/hooks/pre-push'"
fixture-rc=1
```

修复后：

```console
# tests 3
# pass 3
# fail 0
fixture-after-rc=0
```

实现：

- `scripts/hooks/pre-push`：解析 pre-push stdin，仅当远端 ref 是 `refs/heads/beta` 或
  `refs/heads/main` 时运行 `bash scripts/build-wave3-release.sh --check`；失败则
  拒绝 push 并提示重建命令。紧急情况可 `git push --no-verify`。
- `scripts/install-git-hooks.sh`：把 hook 安装到 `git rev-parse --git-path hooks`；
  已存在非本仓 hook 时不覆盖。
- `package.json`: `"prepare": "bash scripts/install-git-hooks.sh"`，`npm ci` 即装好门。

## 6. 面清单（与 7911 / `630ccd9` 逐项）

7911 在本环境的落点是 `fix/merge-oa-batch-20261222-1733` = `630ccd9`。下表逐项登记其改动面与本支是否触碰：

| 面 | 7911 `630ccd9` | 本支 | 冲突 |
|---|---|---|---|
| `public/index.html` | 改入口到 `wave3-app-BxAQuzNd.js` | 未改 | 无 |
| `public/assets/wave3-app-BxAQuzNd.js` | 新增/替换 | 未改 | 无 |
| `public/assets/wave3-app-adapters-YZy0FT06.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-anthropic-messages-xUYMz-He.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-classifier-shared-CtjyoLBI.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-github-copilot-headers-DIM_12kV.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-google-generative-ai-Dj39R56d.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-json-request-BuC1Kc4-.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-node.browser-CA5pqYOe.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-node.browser-DWRxMB3r.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-openai-completions-BaqbgtRR.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-openai-decisions-Cp25U-Hk.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-openai-responses-D6tlq1AB.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-openrouter-chat-images-CswVHeoc.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-openrouter-images-DwnEnZ0d.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-openrouter-images-shared-BeBgEn7H.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-opfs-NUcEy7bf.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-provider-retry-DGAbDu6k.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-transform-messages-CYOk3q1B.js` | 改 | 未改 | 无 |
| `public/assets/wave3-app-typesafe-system-one-DSGitqyV.js` | 改 | 未改 | 无 |
| `scripts/build-wave3-release.sh` | 未改 | 未改（hook 只调用） | 无 |
| `scripts/wave3_entry.py` | 未改 | 未改 | 无 |
| `scripts/hooks/pre-push` | 无 | 新增 | 无 |
| `scripts/install-git-hooks.sh` | 无 | 新增 | 无 |
| `package.json` | 未改 | 加 `prepare` | 无 |
| `tests/oa_live_entry_prepush_gate_20261222.test.ts` | 无 | 新增 | 无 |
| `reports/oa-verify46-live-entry-20261222/` | 无 | 新增 | 无 |
| `.github/workflows/deploy.yml` | 未改 | 未改 | 无 |
| `wrangler.toml` | 未改 | 未改 | 无 |

## 7. 验证

### 7.1 类型检查

```console
$ npm run typecheck:app
> tsc -p tsconfig.app.json
typecheck-app-rc=0

$ ./node_modules/.bin/tsc -p tsconfig.json
tsc-project-rc=0
```

### 7.2 全量测试

```console
$ bash tests/run_oa_wave3_full_suite.sh
# tests 706
# pass 705
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 289914.28641
full-suite-rc=0
```

（706 = 既有 703 + 本支新增 3；1 skipped 是仓库既有跳过项。）

### 7.3 Live entry 新鲜度

见 §4 的 `final-check-rc=0`：`/assets/wave3-app-BxAQuzNd.js`，sha256 `94740c8e...e0361`。

### 7.4 Wrangler + Chromium 真打开冒烟

模块: live entry / Wave 3 启动路径。确切命令: 本地 D1 schema，`wrangler dev --local`，
Playwright Chromium 打开 `http://127.0.0.1:8846/` 并等待 `#boot` 消失。

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/oa-v46-wrangler-state --file schema.sql -y
d1-rc=0

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8846 \
    --persist-to /tmp/oa-v46-wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8846

$ curl -sS -o /tmp/oa-v46-home.html -w 'GET / HTTP %{http_code}\n' http://127.0.0.1:8846/
GET / HTTP 200
served-entry=wave3-app-BxAQuzNd.js
GET /assets/wave3-app-BxAQuzNd.js HTTP 200

$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-v46-pw-browsers BASE=http://127.0.0.1:8846 node smoke.mjs
{
  "base": "http://127.0.0.1:8846",
  "httpStatus": 200,
  "moduleEntries": ["/assets/wave3-app-BxAQuzNd.js"],
  "bootRemoved": true,
  "appTextLength": 121,
  "assetResponses": [
    {"url": "/assets/wave3-app-BxAQuzNd.js", "status": 200},
    {"url": "/assets/wave3-app-opfs-NUcEy7bf.js", "status": 200}
  ],
  "errors": []
}
smoke-rc=0
```

## 8. 新问题

无。仅记录任务快照头 `bb93563` 与实测头 `630ccd9` 的快照漂移；7911 已重建当前
live entry，本支因此不重复改其文件面。

## 9. 结算

已结算待合（settled pending merge）。本支只推 `fix/oa-verify46-live-entry-20261222`，
未合 beta/main，未部署。最终头以推送后 `git ls-remote origin refs/heads/fix/oa-verify46-live-entry-20261222` 自核为准。
