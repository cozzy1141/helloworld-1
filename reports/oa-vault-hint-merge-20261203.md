# one-agent vault hint merge report — 2026-12-03

状态：段0检查点；待段1预演。

## 实际后端与模型

- 后端：`gptload`
- 模型：`gpt-6-astra`（`PI_PROVIDER` / `PI_MODEL` 实测）
- 工作目录：`/tmp/oa-hint-merge`
- 目标分支：`oa-vault-hint-merge-20261203`

## Gate0

| 项目 | 实测 |
|---|---|
| 凭据文件 | `/work/credstage/.git-credentials` 存在；值未写入报告、终端记录或 Git |
| Git helper | `store --file=/work/credstage/.git-credentials` |
| 远端自证 | `git ls-remote https://github.com/stickland1101/one-agent.git main` rc=0 |
| Gate0 main 头 | `956d6887b0f23322d5dd66e20699880ffa0be482` |
| 隔离 clone | `/tmp/oa-hint-merge`，checkout `main`，初始 HEAD 同上 |

### Gate0 基线

任务提示预期 `573/572/0/1`；当前 main `956d6887` 的重跑实测为 `573 tests / 572 pass / 0 fail / 1 skip`，与预期一致。完整输出：`/tmp/oa-hint-baseline-full.txt`（运行输出目录：`/tmp/oa-hint-baseline-build`）。套件编译阶段保留既有 test-only TypeScript 警告，运行门禁结果仍为上述 573/572/0/1；未修改测试或基线数字。

入口：`OUT=/tmp/oa-hint-baseline-build bash tests/run_oa_wave3_full_suite.sh`

## 计划

1. 段1：以当前远端 main 为基准，对 `oa-vault-hintfix-20261203@756cc5f` 做 `merge-tree` 预演；双侧全量套件逐项对照，新增 FAIL 必须为 0；双 tsc rc=0；A4 sha256 SAME；确认 `public/**` 与 `worker/**` 零改动。
2. 段2：push 前再次 `ls-remote` 复查 main。若 main 已推进，按新头重跑段1门禁。预演全过后用 `--no-ff` 合入并普通 push，禁止强推；合入后复跑全量与双 tsc。
3. 段3：补全本报告，报告随合入提交进入 main。

## 纪律记录

- 本刀不修改 `public/**`；后续重建刀负责 public 产物。
- 本刀不修改 `worker/**`。
- 失败集与当前 main 基线逐项 diff；不以修改测试或基线数字凑绿。

标记：`OA-VAULT-HINT-MERGE-WIP`
