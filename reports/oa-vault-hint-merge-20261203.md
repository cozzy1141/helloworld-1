# one-agent vault hint merge report — 2026-12-03

状态：段1预演通过；待段2合入。

## 实际后端与模型

- 后端：`gptload`（`PI_PROVIDER` 实测）
- 模型：`gpt-6.1-sol`（`PI_MODEL` 实测；本报告按 turn_end model 口径登记）
- 工作目录：`/tmp/oa-hint-merge`
- 工作分支：`oa-vault-hint-merge-20261203`
- 目标源：`origin/oa-vault-hintfix-20261203 @ 756cc5f`

## Gate0

| 项目 | 实测 |
|---|---|
| 凭据文件 | `/work/credstage/.git-credentials` 存在；值未写入报告、终端记录或 Git |
| Git helper | `store --file=/work/credstage/.git-credentials` |
| 远端自证 | `git ls-remote https://github.com/stickland1101/one-agent.git main` rc=0 |
| Gate0 main 头 | `956d6887b0f23322d5dd66e20699880ffa0be482` |
| 隔离 clone | `/tmp/oa-hint-merge`，checkout `main`，初始 HEAD 同上 |

### Gate0 基线

入口：`OUT=/tmp/oa-hint-baseline-full-rerun bash tests/run_oa_wave3_full_suite.sh`

| tests | pass | fail | skipped | rc |
|---:|---:|---:|---:|---:|
| 573 | 572 | 0 | 1 | 0 |

双项目类型检查：`tsc -p tsconfig.json --noEmit` rc=0；`tsc -p tsconfig.app.json --noEmit` rc=0。基线与任务提示预期 `573/572/0/1` 一致。未修改测试或基线数字。

## 段1：merge-tree 预演

预演命令：`git merge-tree --write-tree main origin/oa-vault-hintfix-20261203`

- rc=0，预演树：`cf1cb873e469a5b108ac2266d93f7723f8ef144f`
- 冲突：0
- 为在独立树验证预演结果，使用临时双父预览提交 `d5d9bc0d2f5653c95bf8ae55ba6c53c4f713a815`（仅本地，未推送）；其树即上述 merge-tree 树。
- 特性树 `756cc5f` 全量：`543/542/0/1`，rc=0；这是特性分支旧基线的读数。
- 当前 main 基线：`573/572/0/1`，rc=0。
- 合成预演树：`573/572/0/1`，rc=0；`not ok` 行数为 0。相对当前 main 的失败集差异为空，新增 FAIL=0。
- 合成预演树双 tsc：`tsc -p tsconfig.json --noEmit` rc=0；`tsc -p tsconfig.app.json --noEmit` rc=0。
- 特性树双 tsc：`tsc -p tsconfig.json --noEmit` rc=0；`tsc -p tsconfig.app.json --noEmit` rc=0。

### 预演改动面

相对当前 main，合成预演树的源码改动仅：

- `src/app/wave3-app.tsx`
- `src/ui/VaultUnlockPanel.tsx`

报告与三张证据图片来自特性分支；测试改动已由预演树保留。`public/**` 与 `worker/**`：`git diff --name-only main <preview-tree> -- public worker` 为空，diff 行数均为 0。

### A4 sha256 SAME

以下均为当前 main 与合成预演树的 sha256，逐项相同：

| 文件 | sha256 |
|---|---|
| `src/execution/secret-sink.ts` | `bcfbe9e70dbb42d3c7b76cbccf52c62b37c13d925776a6d6a5ed66951663aef9` |
| `src/execution/secret-redaction.ts` | `bb2e8c3f9c158d5b15d680d45b251e398e594365df5387f05ec33ed21169d12a` |
| `src/execution/secret-vault.ts` | `b2b9ed3d605950138f63806a1d3a9aca99e5f19c92ff8e08aa2d4c9be2412202` |
| `src/app/entry-secret-source.ts` | `8d50889a84012703eacabd863a7cf5ec0b0571c139ebb74c2babab0b77cf6c29` |
| `src/execution/host-credentials.ts` | `5c4a3aef7645dd1d76ef872d55ae65e7e73382f6737c6f653c8bda80e1d77518` |

结论：段1预演全过，允许进入段2；本报告随后作为段1检查点推送。

## 计划

1. 段2 push 前再次 `git ls-remote` 复查 main；若 2757 已推进，则针对新头重跑本段 merge-tree、双侧全量、双 tsc、A4 与 public/worker 门禁。
2. 预演全过后用 `git merge --no-ff` 合入，普通 push，禁止强推；ls-remote 自证 main 新头。
3. 合入后重跑全量套件与双 tsc，确认新增 FAIL=0，并补全本报告随合入提交进入 main。

## 纪律记录

- 本刀不修改 `public/**`；后续重建刀负责 public 产物。
- 本刀不修改 `worker/**`。
- 失败集与当前 main 基线逐项 diff；不以修改测试或基线数字凑绿。

标记：`OA-VAULT-HINT-MERGE-SEG1-PASS`
