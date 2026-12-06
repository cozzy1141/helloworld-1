# P1 合入后复验残项收口（2026-12-06）

- 分支：`fix/oa-p1-postmerge-residual-20261206`（基点 `main @ 274d9e03d783e7af1ebec02695b831bc848ca75d`，**不合入 main、不部署**）
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断）
- 复验依据：`verify/oa-p1-postmerge-20261205 @ 86d2427a8b69fc1093854517d53bb4f29d122678`（conv 3458），结论 `OA-P1-POSTMERGE-PARTIAL`
- 范围：逐项处置 PARTIAL 残项——能修的修，环境性 BLOCKED 写明证据；定向用例 + 全量对账 vs main `274d9e0`

## Gate0

| 步骤 | 结果 |
|---|---|
| `git ls-remote <显式远端> HEAD refs/heads/main refs/heads/verify/oa-p1-postmerge-20261205 refs/heads/fix/oa-p1-postmerge-residual-20261206` | rc=0；main=`274d9e0`、verify=`86d2427`，residual 远端尚不存在（预期内，本刀新建） |
| 凭据 | `~/.config/git/credentials` mode=600 size=397（不输出内容），`credential.helper=store` |
| 工具链 | Node v22.23.4 / npm 10.8.2 / tsc 5.9.3，与复验侧一致 |
| 取仓 | 既有树在 `274d9e0` 上建本分支（未用 blob:none/裸 clone）；seg0 骨架推送后 `ls-remote` 回读 == 本地 `d0e39fa` |

## 逐项处置表

| # | 残项（86d2427 报告 §5） | 原判定 | 本刀处置 | 证据 |
|---|---|---|---|---|
| D1 / §4.1 | bundle 身份：线上 = `274d9e0` 构建 ≠ 被验 a177 构建 | BLOCKED | **对现行基线 274 已消除**：线上入口与 274 本地构建逐字节一致（见 §1）；对本分支的线上同源待合入+部署（环境性，见 §1.2） | `evidence/bundle-identity.json`、online-headers/home |
| D2 / §2 | `rec.usage` 端到端缺失：sink/attach 仅测试引用、入口未接线、bundle 无采集 | BLOCKED | **代码侧已修**（双 seam，见 §2）：wave3 入口接线 + legacy `rec.usage` 补丁产物；合成运行器端到端核对通过。真实线上委派核对仍待部署解锁（环境性，见 §2.3） | 定向 24/24、backtest 13/13、legacy oracle 67/67、bundle 字符串回读 |
| F2 | 助手生成 `VAULT_LOCKED`（无用户 key、fail-closed） | 非缺陷登记 | 维持非缺陷：本环境同样无用户 API key/vault 解锁，未冒充真生成；fail-closed 行为未变 | §2.3 |
| §1 P1-1 / §3 | 复验已 PASS（探针 17/17、定向 27/27、双侧全量对称差 ∅） | PASS | 本刀回归复跑保持：探针 17/17、定向 27/27、全量对账见 §3 | 本报告 §3 |
| 非缺陷 | 骨架 P0 全哈希少一 `e` | 已更正 | 无新增同类问题：本报告所有全哈希均由 `rev-parse`/`sha256sum` 实测 | — |

## 1. D1 bundle 身份

### 1.1 对 main `274d9e0`：MATCH（原 BLOCKED 的口径已失效）

原 D1 的被验对象是 a177，彼时 main 已漂移至 274 且线上即 274 构建，故「候选 ≠ 线上」。本刀按任务单以 `274d9e0` 为对账基线，2026-12-06 实测：

- 线上 `GET https://agent.stickland.top/`（200，cache HIT）：入口 `/assets/wave3-app-CMlvGNwm.js`，bundle 1,029,246 B，sha256=`5d5ae579ea8e09e6ae38dd26e4c957a113979981f35487f152a9282cc4039961`。
- 本地干净 worktree（detached `274d9e0`）`npm run build:wave3`：产物同名 `wave3-app-CMlvGNwm.js`，同尺寸、同 sha256 → **逐字节 SAME**。
- 附注：仓内已提交的 `public/index.html` 仍指向旧入口 `BZUnn3qe`，发布脚本 `scripts/build-wave3-release.sh` 在发布时构建并切换入口（该切换未回写仓内）——故身份必须以「构建产物 vs 线上」判定，上行即此口径。

### 1.2 对本 residual 分支：环境性 BLOCKED（非代码缺陷）

- 本分支本地构建入口 `wave3-app-DecCT5zk.js`（sha256 前缀 `6990e20a…`）含新接线（`__piSubUsageSinkAttached`=1、`legacy-sub-`=2、`__piSubRuntime`=1），线上对应计数全 0——合入 main 并经发布部署前，线上不可能与本分支一致。
- 解除条件：本分支合入 main → 发布构建部署 → 线上入口切换为本分支构建并逐字节回读一致 → 重跑复验 §4。任务单明示「不合入 main」，本刀不部署，故记环境性 BLOCKED，不谎报 DONE。

## 2. D2 `rec.usage` 端到端

复验事实（维持）：验收时 `attachSubagentUsageRecorder/createSubagentUsageSink` 在 `src/` 仅测试引用；legacy `__piSubRun` 的 `rec` 无 usage 字段；wave3 bundle 中相关计数全 0。本刀修两条 seam：

### 2.1 wave3 TS 入口接线（seg1，commit `381f6e7`）

- `src/app/wave3-app.tsx`：`createWave3Services` 用会话 `UsageLedger` + catalog `makePriceCost` 建 sink（boot 模型定价/归因兜底），并在宿主运行时实际存在时包装之——来源优先级：显式注入 `options.subagentRuntime` > `globalThis.__piSubRuntime` > `globalThis.__piSub`；无运行时则 `subagentRuntimeAttached=false`、sink 仍可用。包装/建 sink 失败不阻断启动。
- 生成回路：`tool_execution_end` 且工具名为 `subagent` 时，经新增导出的 `subagentRunFromResult` 提取运行并喂 sink，成功即刷新账本快照（`turnId` 透传；sink 抛错被吞，不破坏生成）。
- `Wave3Services` 新增可选字段 `recordSubagentUsage` / `subagentRuntimeAttached`（可选以兼容既有手工构造 services 的测试假对象；空安全调用）。

### 2.2 legacy 采集侧补丁（seg1，同一提交）

- 新脚本 `scripts/patch_subagent_usage_rec.py`（仓库 patch 惯例：锚点唯一、拒绝二次打补丁、确定性产物名）：在 `__piSubRun` 前插入 `__piSubSumUsage(msgs)`（语义与 `sumPiUsageMessages` 一致：多消息求和、任一 `totalFromProvider` 保持 billed、无 usage 返回 `undefined`），并在 `rec.compact = mode;` 后补 `rec.usage = __piSubSumUsage(msgs);`（`msgs` 于该点在作用域内）。
- 产物已生成并入仓：`public/assets/index-9ef2b59f40.js`（954,912 B，sha256=`9ef2b59f403b44ff5f805fcf6c1bcc06b4760539889eacd3b0f684250e5e7cfb`，`node --check` 通过）。不改 live `public/index.html`（live 为 wave3），与 `patch_p1_events_compat_usage.py` 同口径。
- 记录器侧适配（`src/providers/subagentUsage.ts`）：legacy 直返形状 `{content, details:{subagent:rec}}` 无 id——仅当结果真携带 usage 样本时合成 `legacy-sub-<seq>` 键（每 attach 一计数器），无 usage 仍记零条；v26 注册表形状 `{ok,id,result:{details:{subagent}}}` 行为不变。

### 2.3 验证（真跑）与残留口径

| 命令 | 结果 |
|---|---|
| 定向 `providers_subagent_usage + providers_metering`（含新增 5 例：legacy 直返有/无 usage、双形状提取、wave3 接线有/无运行时） | **24/24 pass, fail 0** |
| `python3 tests/subagent_usage_rec_backtest.py`（真跑补丁脚本→产物→截助手在 node 执行） | **13/13 PASS**（含拒二次补丁、billed 汇总、无 usage=undefined） |
| `python3 tests/session_entries_v49_backtest.py --js public/assets/index-9ef2b59f40.js --baseline-js <基线>` | **67/67 PASS**（补丁不破 P0 oracle） |
| `npm run build:wave3`（本分支） | rc=0；入口含 `__piSubUsageSinkAttached`/`legacy-sub-`/`__piSubRuntime`（线上仍为 0，见 §1.2） |
| `npm run typecheck:app` / P1-1 定向 27 / 探针 | rc=0 / 27/27 / 17/17（无回归） |

残留（环境性）：真实子代理委派的线上核对（`subagent:<id>:<seq>` 对父会话成本增量的活体比对）仍需「合入+部署」（§1.2）与已解锁 vault/用户 key（复验 F2 同一前置）。本机以合成运行时经真实 `createWave3Services` 接线端到端核对（宿主 `run` 返回 v26 形状即落账 `subagent:sub-host:1`，legacy 形状落 `legacy-sub-<seq>`），代码路径闭环；活体验收待部署后面补测，不在此冒充通过。

## 3. 全量双侧对账 vs main `274d9e0`

同一跑器 `tests/run_oa_wave3_full_suite.sh`、同 Node v22.23.4，隔离 OUT：

| 项 | main `274d9e0`（worktree） | 本分支 `fix/oa-p1-postmerge-residual-20261206` |
|---|---|---|
| tests / pass / fail / skipped | **606 / 605 / 0 / 1** | **611 / 610 / 0 / 1** |
| 失败集 | ∅ | ∅ |
| skip 集 | `{A4 R-c … [BLOCKED-CODEKNIFE]}` | 同名同 1 项 |
| 输出 sha256 | `30be9b03…c84c7` | `0b7de37a…73ebc16` |

- 差分：+5 tests 恰为本刀新增 5 例（`only_base=[]`，逐名比对）；失败集对称差 **∅**、skip 集对称差 **∅**；两侧均自洽（tests=pass+fail+skipped）。
- `npm run typecheck:app`：两侧 rc=0。

## 4. 结论

| 段 | 结论 | 要点 |
|---|---|---|
| D1 vs main 274 | PASS（口径更新） | 线上 `CMlvGNwm` 与 274 构建逐字节一致 |
| D1 本分支线上同源 | BLOCKED（环境性） | 待合入 main + 发布部署（任务禁合入，本刀不部署） |
| D2 代码接线 | DONE（本分支） | wave3 入口接线 + legacy `rec.usage` 补丁产物 + 记录器 legacy 形状适配 |
| D2 活体线上核对 | BLOCKED（环境性） | 待部署 + vault 解锁后真实委派比对 |
| 全量对账 | PASS | 606/605/0/1 vs 611/610/0/1，对称差 ∅ |

判定理由：可修的代码面（D2 双 seam）已修完并以定向/回测/oracle/双侧全量四重证据闭环，D1 对现行基线 274 的原始口径已证消除；但「本分支构建上线同源」与「真实委派活体核对」均系合入、部署与 vault 前置所限——任务明示不合入 main，本刀不部署——故不予 DONE，定 **PARTIAL**。解除路径即本分支合入 main → 发布部署 → 按复验 §4 重跑活体面（bundle 逐字节同源 + 真实子代理成本增量）。

远端仅推 `fix/oa-p1-postmerge-residual-20261206`；未写 main、未部署。

OA-P1-RESIDUAL-PARTIAL
