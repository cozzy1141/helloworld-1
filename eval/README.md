# eval/ — 评测集（Phase D 接线完成）

Phase 0 搭了骨架；Phase D 补齐 runner、参考解、回归门与页面载入。本题包**纯前端/Node 本地跑**，
不依赖任何服务端沙箱。

## 组成

| 路径 | 说明 |
|---|---|
| `tasks.json` | 任务清单（机读）：Tier A 10 + Tier B 20，含 id/类别/entry/test/testCmd/prompt |
| `tasks.js` | `tasks.json` 的浏览器镜像（`window.EVAL_TASKS`），使页面可从 `file://` 打开 |
| `index.html` + `app.js` | 跑分页：pass/fail、tokens/cost/turns、导出/载入 JSON、**Tier A 回归门**实时显示 |
| `references.mjs` | 30 题参考解（runner 覆盖到临时副本后跑测试，证明可解 + 建立复现基线） |
| `runner.mjs` | Node runner：`reference` / `buggy` / `patch` 三种模式，产出 JSON 报告 + 回归门 |
| `tier-a/A01..A10/` | 自家合成 bug（off-by-one / wrong-operator / missing-await / wrong-import） |
| `tier-b/B01..B20/` | Exercism 风格 JS 练习（stub + 测试；D 组已补参考解） |
| `gen_skeleton.mjs` | 生成器（Phase 0 遗留；重建清单与题目文件） |
| `report.reference.json` / `report.buggy.json` / `last-report.json` | 最近一次跑分产物 |

## Runner

```bash
# 参考解基线（可解性证明）：Tier A 10/10、Tier B 20/20
node eval/runner.mjs --mode reference

# 交付态基线（按原样）：Tier A 0/10、Tier B 0/20（bug/stub 预期失败）
node eval/runner.mjs --mode buggy

# 给 agent 产出的补丁打分：<patchRoot>/<ID>/ 下的文件覆盖到该题临时副本
node eval/runner.mjs --mode patch --dir /path/to/patches

# 合并真实 agent 的 token/cost/turns（JSON: { "A01": {"tokens":..,"cost":..,"turns":..} }）
node eval/runner.mjs --mode patch --dir /path/to/patches --metrics /path/to/metrics.json
```

runner 每次在 `os.tmpdir()` 下建临时副本、覆盖后 `node --test`，跑完即删；不写仓库大文件。

## 报告与回归门

- 报告 schema 与页面 `window.EvalHarness.getReport()` 一致，另加 `gate` 块；可在页面点「载入报告 JSON」。
- **回归门**：Tier A 必须 10/10。`reference` 模式下若 <10，runner 以退出码 1 失败；
  页面 `#gate` 横幅实时显示 PASS/FAIL（FAIL 即“回滚当阶段”）。

## 基线（2026-11-27，deterministic）

| 模式 | Tier A | Tier B | 合计 | 说明 |
|---|---|---|---|---|
| reference | 10/10 | 20/20 | 30/30 | 覆盖 `references.mjs`，可解性 + 复现基线 |
| buggy | 0/10 | 0/20 | 0/30 | 按交付原样（bug/stub 失败），证明测试确实失败 |

deterministic 模式下 tokens/cost/turns 记为 0；真实 agent 的数值通过 `--metrics` 合并。

## Tier A（10，合成 bug）

off-by-one：A01 sumRange、A02 takeFirst、A03 range；wrong-operator：A04 isEven、A05 max、A06 average；
missing-await：A07 getData、A08 double；wrong-import：A09 命名导出错、A10 路径错。
每题命令：`node --test eval/tier-a/<ID>/solution.test.mjs`。

## Tier B（20，Exercism 风格 JS 练习）

本机 20 题（数字/字符串/数组基础）。**偏差说明**：受当前环境无法拉取 Aider polyglot 真实语料库
所限，本轮沿用骨架里的 20 题并把 B10/B11/B12/B14 里把数组与 `JSON.stringify` 比较的断言修正为
`deepEqual`（原断言是错的）。`tasks.json` schema 不变，后续可平替为真实语料。
每题命令：`node --test eval/tier-b/<ID>/solution.test.mjs`；`patch` 模式最多 2 次尝试。

## 与提示词版本化的关系

改提示词必须在 PR 描述里附本评测分数（见 `prompts/README.md` 版本化规则）。`report.*.json` 的
`totals` 即为该分数的来源。