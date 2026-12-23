# OA merge batch 2248 结算报告

- 分支：`fix/merge-oa-batch-20261222-2248`（本地；仅推送 `beta` 一次）
- marker：`MERGE-OA-BATCH-2248-DONE`
- 仓库：`one-agent`（broker：`code.stickland.top`）
- 隔离目录：`/work/oa-merge2248-b09cceaa`（唯一后缀 `b09cceaa`，独立 clone；未使用共享 checkout）
- 会话临时目录：`/tmp/oa-merge2248-b09cceaa`
- 合入范围：`7991` `fix/oa-verify52-r2-20261222` + `7993` `fix/oa-verify46-live-entry-20261222` → `beta`

## 0. Gate0（正面条件逐项核验）

| 项 | 实测 | 判定 |
|---|---|---|
| 租约宿主 | `BRIDGE_CRED_LEASE=lease-cred-one-agent-20261216`、`BRIDGE_CRED_LANE=b09cceaa`；hostname `aac2ce228873` 仅记录，12 位 hex **不单独**作沙箱证明 | PASS |
| `/work` 与目标仓 | `/work` 存在；`git -C /work/one-agent rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` fetch/push 均为 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `https://github.com/`、`git@github.com:` 均 rewrite 到 `https://code.stickland.top/v1/cred/v1/git/git/github/`（CNB 两条亦在）；未匿名直连 github.com | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 5.8G 102G 6% /`（可用 102G ≥ 20G） | PASS |
| 隔离 clone | broker URL 部分克隆 `git clone --filter=blob:none --no-checkout --branch beta --single-branch` → rc=0；检出/操作均在独立隔离目录；为避开大包慢速传输，只读借用本机既有对象库作 alternate，无共享工作树 | PASS |
| 凭据 | `credential.helper=!cred-git-helper`，能力经 broker；凭据值未读取、未写入日志/报告 | PASS |

Gate0 通过，未触发 BLOCKED。

## 1. 合前核头 / 祖先 / 冲突

合前 `ls-remote` 实测：

```console
$ git ls-remote origin refs/heads/beta refs/heads/fix/oa-verify52-r2-20261222 refs/heads/fix/oa-verify46-live-entry-20261222
0a1a2dabf43a7545eb7e55714d76d93b272aed11	refs/heads/beta
cb1ba31ab2d49231ef49773e85989c9d8294d891	refs/heads/fix/oa-verify46-live-entry-20261222
11fe3ac7e0dade92a67387e015820308bb803aff	refs/heads/fix/oa-verify52-r2-20261222
```

| PR | 源支 | 实测头 | 处理 |
|---|---|---|---|
| 7991 | `fix/oa-verify52-r2-20261222` | `11fe3ac7e0dade92a67387e015820308bb803aff`（匹配期望 `@11fe3ac`） | 非 beta 祖先；merge 无冲突，**合入** |
| 7993 | `fix/oa-verify46-live-entry-20261222` | `cb1ba31ab2d49231ef49773e85989c9d8294d891`（含 `79d36bd` + `cb1ba31`） | 非 beta 祖先；merge 无冲突，**合入** |

缺失源支：0；跳过：0；冲突：0。

## 2. 合并结果

- 本地分支 `fix/merge-oa-batch-20261222-2248` 基于 `beta@0a1a2da`。
- `git merge --no-ff --no-edit origin/fix/oa-verify52-r2-20261222` → rc=0，merge `be7b2e7`。
- `git merge --no-ff --no-edit origin/fix/oa-verify46-live-entry-20261222` → rc=0，merge `d6b0335`。
- 合后按源码重建 live entry 并提交：`21e5a38`；新入口 `/assets/wave3-app-P5ktk_qt.js`，sha256 `ab68106e4d6c71ce526564cc4392835c156007d2009913cafc0bd83968a4318a`。
- `main` 未推送/未 force；仅后续向 `origin beta:beta` 推一次。

## 3. 验收测试（确切命令 + 结果原文）

类型门：

```console
$ npm run typecheck:app
typecheck-app-rc=0
$ ./node_modules/.bin/tsc -p tsconfig.json --noEmit
tsc-project-rc=0
```

修改面 focused：

```console
$ OA_REPO_ROOT=/tmp/oa-merge2248-b09cceaa/full-suite node --test \
    /tmp/oa-merge2248-b09cceaa/full-suite/tests/oa_verify52_diff_preview_20261222.test.js
# tests 2
# pass 2
# fail 0
verify52_focused_rc=0

$ OA_REPO_ROOT=/tmp/oa-merge2248-b09cceaa/full-suite node --test \
    /tmp/oa-merge2248-b09cceaa/full-suite/tests/oa_live_entry_prepush_gate_20261222.test.js
# tests 4
# pass 4
# fail 0
live_entry_prepush_focused_rc=0
```

合后整树（先由 `bash tests/run_oa_wave3_full_suite.sh` 编译到 `OUT=/tmp/oa-merge2248-b09cceaa/full-suite`；首次单并发因会话工具 360s 超时被中止，非测试失败；最终整树用已编译全量测试并行 4 实跑）：

```console
$ TMPDIR=/tmp/oa-merge2248-b09cceaa/tmp OA_REPO_ROOT=/tmp/oa-merge2248-b09cceaa/full-suite \
    node --test --test-concurrency=4 /tmp/oa-merge2248-b09cceaa/full-suite/tests/*.test.js
1..718
# tests 718
# suites 0
# pass 717
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 242506.85027
full-suite-rc=0
```

## 4. 冒烟节（修改模块，真启动 / 真调用）

模块：Wave3 live entry 启动路径（含 `src/app/wave3-app.tsx` 合入后的新 bundle）+ 本地 D1/KV Worker。
确切命令：先 `TMPDIR=/tmp/oa-merge2248-b09cceaa/tmp bash scripts/build-wave3-release.sh`（`build_release_rc=0`）；`wrangler d1 execute ... --local --persist-to ... --file schema.sql -y`（`d1_rc=0`）；随后 `/tmp` 会话脚本启动 `./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 18825 --persist-to /tmp/oa-merge2248-b09cceaa/wrangler-state` 并 curl 真请求。

结果原文（脱敏）：

```console
READY=1 INDEX=200 ENTRY=wave3-app-P5ktk_qt.js ENTRY_RESP=200:6733774 HEALTH=200 LOGS=200
wrangler_smoke_rc=0
```

`/api/logs/health` 返回 `{"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,...}`；冒烟后已终止本地 wrangler 进程。

## 5. 登记面清单

| 面 | 路径 | 状态 |
|---|---|---|
| 源码 | `src/app/wave3-app.tsx` | 合入 verify52 修复（DiffPreview accepted/rejected 快照结算） |
| Hook | `scripts/hooks/pre-push` | 合入 verify46-live-entry 修复（检查实际推送 commit 树） |
| 测试 | `tests/oa_verify52_diff_preview_20261222.test.tsx`、`tests/run_oa_verify52_diff_preview_20261222.sh`、`tests/oa_live_entry_prepush_gate_20261222.test.ts` | 合入 |
| 报告 | `reports/oa-verify52-r2-20261222/REPORT.md`、`reports/oa-verify46-live-entry-20261222-r2/REPORT.md`、`reports/merge-oa-batch-2248-20261222/REPORT.md` | 合入/本结算 |
| 构建产物 | `public/index.html` + `public/assets/` 19 个新 bundle 文件 | 合后重建提交 |
| 未触碰 | `main`、`worker/**`、`wrangler.toml`、`package.json`、`package-lock.json`、依赖凭据面 | 未改/未推 main |

源支删除尝试（beta 推送成功后执行，403 等结果如实登记于最终结算 / lane done，不在本报告提交前修改）：

| 源支 | 动作 | 结果 |
|---|---|---|
| `fix/oa-verify52-r2-20261222` | `git push origin --delete ...` | 推送后尝试，结果见 lane done / 最终回复 |
| `fix/oa-verify46-live-entry-20261222` | `git push origin --delete ...` | 推送后尝试，结果见 lane done / 最终回复 |
| `main` / `beta` | 保护支 | 未尝试删除；`beta` 仅正常推送一次 |

## 6. 新问题

无。

## 7. 结算

已合并入隔离 `beta` 并完成整树测试与 wrangler 冒烟，待唯一一次推送 `beta` 后写 `MERGE-OA-BATCH-2248-DONE`；最终头以 push 后 `ls-remote origin refs/heads/beta` 自核为准。
