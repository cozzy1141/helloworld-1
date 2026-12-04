# OBS-A legacy index 块修复实施

- 远端：`https://github.com/stickland1101/one-agent.git`
- 工作分支：`oa-obs-a-fix-20261204`
- 本刀基线：`main` @ `35b20c99af7d86287879320836a23402df4be53c`
- 约束：分支-only；不写 `main`；不修改 `public/` 已提交产物；不部署；A4 面保持逐字节不变。
- 审计依据：`reports/oa-obsa-audit-20261203.md`（OBS-A 只读审计，处置清单见其 §2.2）。

## Gate0 与克隆

| 项目 | 结果 |
|---|---|
| `/work/credstage/.git-credentials` | 存在；397 字节；未读取内容 |
| credential helper | `store --file=/work/credstage/.git-credentials` |
| 显式远端 `git ls-remote ... HEAD` | rc=0；`35b20c99af7d86287879320836a23402df4be53c` |
| 基线核对 | 远端 HEAD 与任务基线 `35b20c9` 一致，未漂移 |
| 独占克隆 | `/work/one-agent-obsa-20261203T230918Z`；`--filter=blob:none --no-checkout` 后 sparse checkout |
| 工作分支 | `oa-obs-a-fix-20261204`，起点为 `35b20c9` |
| git identity | `one-agent OBS-A fixer <one-agent-obs-a-fix@localhost>` |

## 审计依据与基线差异

审计报告 `reports/oa-obsa-audit-20261203.md` 的原审计基线为 `956d6887b0f23322d5dd66e20699880ffa0be482`，而本刀 Gate0 核实的显式远端 `main` 为 `35b20c99af7d86287879320836a23402df4be53c`。因此旧报告中的 35 个 legacy `public/assets/index-*.js` 清单、引用行号和历史分级只作为处置背景；实施前必须在当前 `35b20c9` 树上逐项重核。当前任务的 `public/` 产物禁改约束优先，修复面只接受源码、脚本、测试和报告中的操作性 legacy index 引用迁移；不删除、重写或重建 `public/`。

审计处置清单的关键前置条件：

1. `index-6b43af336f.js` 的 prompt 提取链必须先迁移到可复现的权威 prompt 来源。
2. CI、eval、测试和 patch 脚本中把旧 bundle 当输入的操作性路径必须迁移或改成明确的归档/fixture 输入。
3. `catalog-data-v3.js` 与旧链的在线回滚承诺必须单独核对；本刀不碰 `public/` 产物。
4. 当前 HTML、wave3 入口和 57A 的 `404 + no-store` 逻辑不应因本刀被改动。

## 段0修复面登记（当前树重核中）

| 文件/面 | 当前状态 | 计划 | 证据/行号 | 结论 |
|---|---|---|---|---|
| `src/config/prompts.ts` | 待在当前树核对是否仍固定 legacy bundle provenance | 只在实际仍存在操作性依赖时最小迁移 | 待核 | 不预先改动 |
| `scripts/prompt_extract.mjs` | sparse checkout 外，待按当前树路径核对 | 若仍以 legacy bundle 为默认输入，迁移到权威 prompt 源 | 待核 | 不预先改动 |
| `prompts/` | sparse checkout 外，待按当前树路径核对 | 仅在提取链需要时更新来源说明/manifest | 待核 | 不预先改动 |
| `.github/workflows/deploy.yml` | sparse checkout 外，待按当前树路径核对 | 只迁移操作性旧 bundle 输入；不触 public 产物 | 待核 | 不预先改动 |
| `eval/`、`tests/`、补丁脚本 | 当前 sparse 树已含 tests；脚本/eval 部分待核 | 迁移实际运行时输入，保留必要的历史证据 | 待核 | 不预先改动 |
| `public/` | 未纳入 sparse checkout；任务明确禁碰 | 不修改、不删除、不重建 | 任务边界 | 禁止修改 |
| `worker/src/` A4 面 | 当前任务不涉及 | 逐字节保持与 main 相同并在收尾证明 | 待核 | 禁止修改 |
| 已删入口 | 当前源码/测试中待核 | `invitations/experts/skills/connectors/library/` 与假全局搜索继续不存在 | 待核 | 必须保持 |
| MCP 工具注册表 | 当前源码/测试中待核 | 保持真实注册表功能，不误删 | 待核 | 必须保持 |

## 段0停止条件与后续

- 若当前树的审计面与旧报告不一致，按当前树重新登记逐项差异后再实施。
- 只修改审计清单界定的 legacy index 操作性引用；不顺手清理无关历史文档。
- 段1结束前不修改 `public/`；段1完成后做定向测试与 diff 边界核验。
- 收尾必须完成全量套件、双 tsc、A4 字节对照和浏览器抽验；浏览器环境阻塞则报告为 `PARTIAL`。

<!-- OA-OBS-A-STAGE0-SKELETON -->

## 段1 当前树重核（恢复后检查点）

- 恢复时间（UTC）：2026-12-04T02:35Z；独占 sparse clone：`/work/one-agent-obsa-20261204T023533Z`。
- 当前分支头仍为 `8028124b0f9368aba6a1cf6f0f4d3c8e94552f42`，远端 `oa-obs-a-fix-20261204` 一致；远端 `main` 仍为 `35b20c99af7d86287879320836a23402df4be53c`。
- 当前树重核确认审计面仍存在：`scripts/prompt_extract.mjs` 默认读取 `public/assets/index-6b43af336f.js`；`src/config/prompts.ts`、`prompts/README.md` 和 `_prompt-manifest.json` 固定该 legacy bundle provenance；`.github/workflows/deploy.yml` 与 `eval/`/`tests/`/`scripts/patch_*` 仍把 legacy index 块作为历史回测输入。
- 当前主入口相关面保持 wave3 方向；本次 sparse checkout 未检出 `public/`，没有对 `public/` 作任何修改。
- A4 初步 blob 对照已采集；当前 `worker/src/*.ts` 尚未修改，收尾将以 `git diff main -- worker/src` 和逐文件 SHA-256 复核。

### 当前处置边界

1. 先迁移 prompt 提取/校验链，使无 `public/` 的源码 checkout 可以用已提交 `prompts/*.md` 与 manifest 完成可复现校验；显式传入 legacy bundle 时保留兼容的提取校验。
2. 对 workflow 和历史 backtest 输入逐项区分“仍需 legacy fixture”与“当前运行入口”；不把不兼容的旧回测强行改指 wave3 bundle。
3. 不删除 `public/assets/index-*.js`，不改 `public/`，不触碰 A4、已删入口和 MCP 注册表。

<!-- OA-OBS-A-STAGE1-CHECKPOINT -->
OA-OBS-A-FIX-PARTIAL
