# one-agent beta 提升核验（2026-12-19）

- 分支：`fix/oa-beta-promote-verify-20261219`（从 `main` = `3a8c244` 切出，只新增本报告）
- 目标仓：`one-agent`
- 隔离目录：`/work/oa-promote-verify-20261219-044654-5835`
- 会话临时目录：`/tmp/oa-promote-verify-20261219-044654-5835`
- 性质：**只核验、不合并、不部署、不改产品代码**；beta 头做真构建与本地 HTTP/wrangler 冒烟。

## 0. Gate0

**PASS。**

| 项 | 现场值 | 判定 |
|---|---|---|
| hostname | `7dc80b524015`（容器 id，12 位 hex；不作为沙箱证据） | 记录 |
| `/work` | 存在，`/work/one-agent` 为目标仓 git checkout | PASS |
| 隔离落点 | `/work/oa-promote-verify-20261219-044654-5835`（独立 worktree，唯一后缀） | PASS |
| remote | `origin` = broker 前缀 `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → broker；另有 `cnb.cool` 两条 rewrite | PASS |
| credential helper | `credential.helper` 已配置（只查键名，**未打印任何凭据值**） | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 104G（≥20G） | PASS |

路径映射：控制面会话临时目录与执行面 `/work` 均在本次落点可用；无 BLOCKED 条件。

## 1. 头、祖先方向与 ahead/behind

`git ls-remote origin refs/heads/main refs/heads/beta`（2026-12-19T05:01Z 复核；前两次 broker 502，重试后成功）：

```text
df4e0f4b734b538e26e4ce6f85d7d892aec6bdb5	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- `beta` 头 = `df4e0f4`（merge-K 结算），父提交 = `83cbc5b`（batch J）与 `8580770`（beta verify next 报告）；与任务给的 `beta=df4e0f4`、`main=3a8c244` 一致。
- `git merge-base main origin/beta` → `3a8c244`。
- `git merge-base --is-ancestor main origin/beta` → **YES**（main 是 beta 祖先）。
- `git merge-base --is-ancestor origin/beta main` → **NO**。
- `git rev-list --left-right --count main...origin/beta` → **`0	782`**（落后 0、领先 782）。
- 因此当前头**技术上可 fast-forward**；旧 preflight3 在 `4459321` 的 “FF NO-GO” 已过期，不能沿用。本 lane 未合并、未推 main。

## 2. beta-only 提交清单摘要

`git rev-list --count main..origin/beta` → **782**（merge 129、非 merge 653；first-parent 323）；日期跨度 2026-11-16 .. 2026-12-19。

主题前缀粗分（启发式，仅用于概览）：`docs` 327、`fix` 97、`feat` 62、`test` 45、`chore` 42、`build` 10、`ci` 9、`merge:` 46、其他 116。最近的第一父链依次为 batch K/J/I/H/G/F 的报告合并、narrow/vault recheck、assets cleanup、bundle freshness、vault removal、header brand、picker fold 等。

**内容 delta 比提交数更重要**：

```text
$ git diff --name-status main..origin/beta
A	reports/oa-assets-cleanup-verify-20261219/report.md
A	reports/oa-assets-stale-audit-20261219/report.md
A	reports/oa-beta-promote-preflight2-20261219/report.md
A	reports/oa-beta-promote-preflight3-20261219/report.md
A	reports/oa-beta-verify-next-20261219/report.md
A	reports/oa-narrow-recheck-20261219/report.md
A	reports/oa-promote-deploy-manifest-20261219/report.md
7 files changed, 1312 insertions(+)
```

`git diff --name-only main..origin/beta | grep -v '^reports/'` → **空**。即 beta 相对 main **只多 7 个报告文件**，`src/`、`public/`、`worker/`、配置均无差异。

合并预判：`git merge-tree --write-tree main origin/beta` → exit 0，tree `8aba9f854a701dcfff70db58900b73c2ceab4a14`，**无冲突**。

## 3. beta 头真构建与门禁

在 `df4e0f4`（隔离 worktree）执行：

```bash
npm ci --no-audit --no-fund        # added 271 packages in 57s
npm rebuild esbuild workerd protobufjs --foreground-scripts
bash scripts/build-wave3-release.sh --check
npx tsc -p tsconfig.json && npx tsc -p tsconfig.app.json
npx tsc worker/src/*.ts --noEmit --target ES2022 --module ESNext --moduleResolution Bundler \
  --skipLibCheck --allowImportingTsExtensions --types node --lib ES2022,DOM
npx wrangler deploy --dry-run --outdir "$TMPD/dryrun"
OUT="$TMPD/full-build" bash tests/run_oa_wave3_full_suite.sh
```

结果：

| 门禁 | 结果 |
|---|---|
| bundle 新鲜度 | **rc=0**，`wave3 bundle fresh: /assets/wave3-app-DqWKKpuX.js`，sha256 `4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56` |
| tsc 项目 / app / Worker | 三条均 **exit=0** |
| wrangler dry-run | **exit=0**，Worker 176.01 KiB / gzip 50.14 KiB，绑定与 `wrangler.toml` 一致 |
| 全量 TS 套件 | **693 tests / 692 pass / 0 fail / 1 skipped**（324.7s，exit=0） |

全量套件的 tsc 步骤仍有仓库既有的 test-only 类型告警（runner 注释已说明），运行时以 node 结果为准：0 fail。

## 4. 冒烟（本地 wrangler + HTTP）

模块：**Worker 真启动（wrangler local）+ 静态 assets 关键页**。命令：

```bash
./node_modules/.bin/wrangler dev --port 8899 --ip 127.0.0.1 --local \
  --persist-to "$TMPD/wrangler-state"
# [wrangler:info] Ready on http://127.0.0.1:8899  (wrangler 4.162.0)

for p in / /logs.html /sandbox /preview /container /api/logs/health /robots.txt /favicon.1e6bda1f.ico; do
  curl -sS -o /dev/null -w '%{http_code}' "http://127.0.0.1:8899$p"
done
```

状态码原文（脱敏后）：

```text
/                                  200
/logs.html                         200
/sandbox                           200
/preview                           200
/container                         200
/robots.txt                        200
/favicon.1e6bda1f.ico               200
/assets/wave3-app-DqWKKpuX.js       200   # 从 index.html 唯一 type=module 入口解析
/api/logs/health                   503   # 首次：本地 D1 尚无 logs 表
/api/logs/health                   200   # 执行 schema.sql 后
```

说明与补跑：

```bash
npx wrangler d1 execute one-agent-logs --local --file=schema.sql -y \
  --persist-to "$TMPD/wrangler-state"        # exit=0
curl -sS http://127.0.0.1:8899/api/logs/health
# {"ok":true,"service":"one-agent-logs","schema":1,...,"d1":true,"kv":true,
#  "query_key_required":false,"sample_rate":1,"asset_sample_rate":0.05,"rows":0,...}
```

首次 503 是**全新本地 D1 缺表**导致（health 查询 `logs` 表失败），不是代码回归；建表后 200。`/` 响应头含 CSP、`Cross-Origin-Opener-Policy: same-origin`、`Cross-Origin-Embedder-Policy: credentialless`、`X-Content-Type-Options: nosniff`、`X-Trace-Id`。

## 5. 金库入口 / VAULT_LOCKED 回归检查

```bash
OA_REPO_ROOT="$TMPD/full-build" node --test \
  "$TMPD/full-build/tests/oneagent_vault_removal_regression_20261218.test.js"
```

结果：**3/3 pass，0 fail**。断言覆盖：

1. 旧金库模块文件（如 `src/ui/VaultUnlockPanel.tsx`、`src/execution/secret-vault.ts` 等）不存在；
2. `src/` 非注释代码不含 `VAULT_LOCKED`，也不含金库入口/文案 token；
3. live 入口唯一，且 `wave3-app-DqWKKpuX.js` bundle 不含金库残留。

**判定：金库入口/VAULT_LOCKED 无回归（应为无，实测无）。**

## 6. 前端守则

`git diff --name-only main..origin/beta` 只有 `reports/*.md`，**没有 `src/`、`public/` 或任何 UI 文件变化**，因此不存在新增副标题/说明标签。**PASS（零 UI delta）。**

## 7. 提升建议（整提 PR）

**GO（merge 方式）。** 依据：

- beta 头与 ls-remote 一致，main 是 beta 祖先；782 个 beta-only 提交的产品 delta 为 0，仅 7 个报告文件；
- `merge-tree` 无冲突；
- beta 头 build fresh、三条 tsc、wrangler dry-run、全量 693 项（0 fail）全部通过；
- 本地 HTTP 关键页全 200（health 建表后 200），金库无回归，无 UI 文案新增。

技术上可 FF，但按流程建议走 PR merge；**本 lane 未合 main、未部署**，部署仍为 UNKNOWN/未执行。

## 8. 新问题

无阻断性新问题。非阻断观察：

1. **模型目录快照新鲜度 UNKNOWN**：`fetchedAt=2026-12-07`，距本次约 12 天；运行时离线读仓内快照，不影响本次构建/冒烟，但是否满足业务新鲜度要求未知。
2. **broker 瞬时 502**：`ls-remote` 前两次失败（05:00Z 前后），第三次成功；属接入层瞬时错误，不是仓库问题，最终头已复核一致。
3. **本地 health 首探 503**：仅因全新本地 D1 无 `logs` 表；建表后 200，不代表生产。

## 9. 结算

`OA-BETA-PROMOTE-VERIFY-DONE`
