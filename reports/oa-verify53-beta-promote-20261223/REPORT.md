# OA-VERIFY53-DONE — beta 整提清单 / FF 祖先 / 冒烟缺口核验

- **Lane**: `fix/oa-verify53-20261223`（marker `OA-VERIFY53-DONE`）
- **Repo**: `one-agent`；隔离目录 `/work/oa-verify53`（从 capability broker 新 clone，blobless）
- **目标**: `beta dcb2d75` → `main 88aca4d` 的整提核验
- **结论**: **GO，可整提（fast-forward）**。`main` 是 `beta` 祖先，`main-only=0`、`beta-only=22`；`merge-tree` 结果树等于 beta 树，零冲突；登记面无 registry/env/双写/schema 变更；相关聚焦冒烟全部通过。**已结算待合**（合并后才算完成）。

## 0. Gate0 正面条件

| 条件 | 实际 | 结论 |
|---|---|---|
| 宿主 | `hostname` = `07b3821ddae3`（12 位 hex；仅作记录，**不单独作为沙箱证明**） | 记录 |
| 磁盘 | `df -h /work` → overlay 108G，可用 106G（≥20G） | PASS |
| `/work/one-agent` 是 git 仓 | `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 指向 broker | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf 注入 | `url.https://code.stickland.top/...insteadof https://github.com/`（及 `git@github.com:`、cnb） | PASS |
| 隔离 | 新 clone `/work/oa-verify53`；会话专属 `/tmp/oa-verify53.5Ssvwk` | PASS |
| 凭据 | 走 capability broker；未匿名直连 github.com 私仓，未把凭据写入日志/报告 | PASS |

## 1. FF 祖先核验

确切命令与结果（原文见 `evidence/ancestry.txt`）：

```console
$ git ls-remote origin refs/heads/main refs/heads/beta
88aca4dcee33c28e2fc1761f135926958a6f29ee	refs/heads/main
dcb2d75c3fc890f2c2e15875a055635a3dc86aec	refs/heads/beta

$ git merge-base --is-ancestor main origin/beta ; echo rc=$?
rc=0

$ git rev-list --count main..origin/beta ; git rev-list --count origin/beta..main
22
0

$ git merge-tree --write-tree main origin/beta
rc=0 tree=b7ff3c114408e54adfec9c57ce7ce2982d238c6b
beta_tree=b7ff3c114408e54adfec9c57ce7ce2982d238c6b
```

- `main` 是 `beta` 祖先（rc=0），`beta` 不是 `main` 祖先（非 no-op）。
- main 独有提交 **0**，beta 独有提交 **22**；无回退/无冲突，可直接 fast-forward。
- `c8b737d..dcb2d75` 的非 `reports/` 差异为空：待提升代码树与已完成真 Worker/Chromium 冒烟的 `c8b737d` 相同，新增的只是报告/证据。

## 2. beta 整提清单

口径：以 `origin/beta` 头 `dcb2d75` 为准，共 **22 个提交、5 个 merge commit**；最老 `c47b280`，最新 `dcb2d75`。完整逐条清单见 `evidence/ff-list.txt`（sha / author-date / parents / subject）。

| 批次 / 分支 | 分支头 | 入 beta 方式 | 内容 |
|---|---|---|---|
| VERIFY52-r2（DiffPreview 结算） | `11fe3ac`（含 `c47b280`, `bb57d06`） | merge `be7b2e7` | rejected proposal 随 accepted apply 结算；in-flight 新提案保持 pending |
| VERIFY46 live-entry（pre-push） | `cb1ba31`（含 `79d36bd`） | merge `d6b0335` | pre-push 检查**被推提交树**，而非工作区 |
| MERGE-OA-BATCH-2248 | `7877969` | 线性 | `be7b2e7` + `d6b0335` + build `21e5a38` + 结算 |
| VERIFY57（capability snapshot） | `89c808f`（含 `18d49b3`） | merge `224a7a5` | 拒绝语义非法的持久化快照（source 归属、status/reason/version 一致性） |
| VERIFY53-r2（CronPanel） | `cac2744`（含 `a6d514b`, `be3f310`, `f9dc4ab`） | merge `ec8c270` | cron 创建失败显示内联 alert，保留草稿，无 unhandled rejection |
| MERGE-OA-BATCH-R3 | `c8b737d` | 线性 | `224a7a5` + `ec8c270` + build refresh |
| OA-BETA-PROMOTE-VERIFY | `955674d`（含 `e01bc5d`） | merge `d7b4f0e` | beta `c8b737d` 整树门/冒烟定版报告 |
| MERGE-OA-BATCH-0533 | `dcb2d75` | 线性 | `d7b4f0e` + 结算 |

- 产品代码实际变更仅 4 个文件：`src/ui/CronPanel.tsx`、`src/execution/capability-snapshot.ts`、`src/app/wave3-app.tsx`、`scripts/hooks/pre-push`；另有 `public/index.html` + wave3 构建资产、测试与 reports。
- 范围说明：`fix/merge-oa-batch-r3-20261223` 头 `1d9ff41` 与 `fix/oa-beta-promote-ff-check-20261223` 头 `cbe1ac0` **未入 beta**，两者均只含 `reports/`，不影响代码树；不计入本次整提清单。

## 3. 冒烟缺口核验

本 lane 在隔离 clone 的 `dcb2d75` 检出上真跑（非 unit/build 占位）：

```console
$ npm ci --no-audit --no-fund
npm_ci_rc=0   # added 271 packages

$ OUT=/tmp/oa-verify53.5Ssvwk/focused53 bash tests/run_oa_verify53_cron_create_error_20261222.sh
ok 1 - VERIFY53 cron create failure renders an alert, keeps the draft, and emits no unhandled rejection
# tests 1  # pass 1  # fail 0     rc=0

$ OUT=/tmp/oa-verify53.5Ssvwk/focused52 bash tests/run_oa_verify52_diff_preview_20261222.sh
ok 1 - VERIFY52 rejected proposal is cleared with the accepted apply, never landed
ok 2 - VERIFY52 proposal added while apply is in flight stays pending
# tests 2  # pass 2  # fail 0     rc=0

$ OUT=/tmp/oa-verify53.5Ssvwk/focused57 bash tests/run_oa_verify57_capability_snapshot_20261223.sh
# tests 8  # pass 8  # fail 0     rc=0

$ bash scripts/build-wave3-release.sh --check
wave3 bundle fresh: /assets/wave3-app-CneSxvGv.js
wave3 bundle sha256: 86f799cb8f632f9c146dbe4fb93c99e9caeeaad36dc557fe923e56b0a8a56a55
bundle_check_rc=0

$ printf 'refs/heads/fix/x <HEAD> refs/heads/beta <HEAD>\n' | TMPDIR=/tmp/oa-verify53.5Ssvwk \
    bash scripts/hooks/pre-push origin https://example.invalid
hook_live_rc=0
$ ... refs/heads/fix/x（非 live）      → hook_nonlive_rc=0
$ ... refs/heads/beta 全零 sha（删除） → hook_delete_rc=0
```

| 变更面 | beta 内已有冒烟 | 本 lane 实跑 | 缺口判定 |
|---|---|---|---|
| `CronPanel.tsx` | 真 Worker+Chromium C1/C2（invalid cron alert、草稿保留、修正后成功） | focused 真 DOM + 真 CronStore：1/1 | **无** |
| `wave3-app.tsx`（DiffPreview） | 真 DOM React 测试；报告明确未做浏览器点击冒烟 | focused 真 DOM：2/2 | **浏览器点击级缺**；关键路径已由真 DOM 覆盖，非阻塞 |
| `capability-snapshot.ts` | cap-snapshot 模块 CLI 冒烟 + 契约测试 | focused：8/8（含真 localStorage 路径） | **无** |
| `scripts/hooks/pre-push` | 合成 beta stdin 的真 hook 冒烟 | live / 非 live / 删除三路径均 rc=0 | **无** |
| `public/` bundle + `index.html` | 真浏览器 A0 启动 + bundle 新鲜度 | bundle check rc=0 | **无** |

- 原始日志：`evidence/focused-verify52.log`、`focused-verify53.log`、`focused-verify57.log`、`prepush-live-smoke.log`、`bundle-check.log`。
- hook 冒烟只喂合成 stdin，**未执行任何 push**。
- 本 lane 未跑全量套件（切面为整提核对 + 相关冒烟）；全量门记录以整提前核验支原文为准，本报告不代替。

## 4. 登记面清单（registry / env / 双写面 / 冲突面 / schema）

检查原文见 `evidence/registry-surface.txt`。

| 面 | 结论 | 理由 |
|---|---|---|
| registry | **无** | `main..beta` 未改 `package.json`、`wrangler.toml`、provider/model 注册表或目录清单；无 registry 类路径变更。 |
| env | **无** | 产品代码无 `process.env`/`import.meta.env` 新增；仅 `reports/.../browser-smoke.mjs` 证据脚本使用 `BASE`/`OUT` 两个冒烟参数，不是运行时配置。 |
| 双写面 | **无** | 改动为组件内错误状态（CronPanel）、读取校验收紧（capability-snapshot）、内存提案结算（DiffPreview）、只读提交树检查（pre-push）；无新增/修改持久化写入或 KV/D1 双写。 |
| 冲突面 | **无** | `main` 是 `beta` 祖先且 main-only=0；`merge-tree` rc=0 且结果树 `b7ff3c1` 等于 beta 树。 |
| schema | **无** | `SNAPSHOT_SCHEMA_VERSION` 未变，`schema.sql`/D1/KV schema 未变；capability snapshot 只收紧既有字段校验，不改持久化字段或协议。 |

## 5. 新问题

**无。** 未发现需要 `lane_notify(blocked/milestone)` 的新问题。已知的 DiffPreview 浏览器点击级冒烟缺口已在上节列明（既有说明，非本 lane 新引入，且真 DOM 测试覆盖）。

## 6. 推送范围与自核

- 只推本 lane 的 `fix/oa-verify53-20261223`；**未推 `main`，未推/合 `beta`**；未删除任何分支。
- 未使用 `--no-filter`、`--unshallow`、`--find-object`；clone 使用 `--filter=blob:none`。
- 未匿名直连 github.com 私仓；凭据由 capability broker 提供，未入日志/报告。
- 推送后以 `git ls-remote origin refs/heads/fix/oa-verify53-20261223` 自核分支头；`done` 通知携带 branch + marker + 该头。
- 当前状态：**已结算待合**（merge 后才算完成）。
