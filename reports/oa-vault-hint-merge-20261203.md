# one-agent vault hint merge report — 2026-12-03

状态：段1预演通过；待段2合入。

## 实际后端与模型

- 后端：`gptload`（`PI_PROVIDER` 实测）
- 模型：`gpt-6-astra`（`PI_MODEL` 实测）
- 会话：`01a23c7d-9a09-71d6-91ca-4b7efe71536a`
- 工作目录：`/tmp/oa-hint-merge`
- 工作分支：`oa-vault-hint-merge-20261203`
- 合入源：`origin/oa-vault-hintfix-20261203 @ 756cc5fba342407fb1cd05b9615fdb1d4a03988c`

## Gate0

| 项目 | 实测 |
|---|---|
| 凭据文件 | `/work/credstage/.git-credentials` 存在，397 bytes，权限 `600`；值未写入报告、终端记录或 Git |
| Git helper | `store --file=/work/credstage/.git-credentials` |
| 远端自证 | `git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main` rc=0 |
| Gate0 main 头 | `956d6887b0f23322d5dd66e20699880ffa0be482` |
| 隔离 clone | `/tmp/oa-hint-merge`，Gate0 checkout `main`，初始 HEAD 同上 |

### Gate0 基线

入口：`OUT=/tmp/oa-hint-baseline-build bash tests/run_oa_wave3_full_suite.sh`

| tests | pass | fail | skipped | rc |
|---:|---:|---:|---:|---:|
| 573 | 572 | 0 | 1 | 0 |

唯一 skip 为既有 A4 `[BLOCKED-CODEKNIFE]`。完整输出：`/tmp/oa-hint-baseline-full.txt`。项目 tsc `npx tsc -p tsconfig.json` rc=0；app tsc `npm run typecheck:app` rc=0。基线与任务提示预期 `573/572/0/1` 一致；未修改测试或基线数字。

## 段0检查点

- 报告骨架提交：`c4c9de260eae1ed7a5cce5de45f3e98ff1e3692a`。
- 已普通 push 至 `oa-vault-hint-merge-20261203`，并用 `git ls-remote` 自证。

## 段1：merge-tree 预演与全量门禁

### 预演树

- 基线：当前远端 `main` `956d6887b0f23322d5dd66e20699880ffa0be482`。
- 合入源：`756cc5fba342407fb1cd05b9615fdb1d4a03988c`。
- merge base：`dbe61f9171a7459c7548833d0be2209d004d23b0`。
- 命令：`git merge-tree --write-tree --name-only HEAD origin/oa-vault-hintfix-20261203`。
- 当前报告检查点基于分支 HEAD `f2ea8d80690d8fee84f9e5eb0f217051621cdebe` 重算；预测树：`6d4fb027d1d4ed3b9b878668e8d11b50a30c7238`。
- rc=0，冲突数 0。
- 相对当前合入准备分支，预测树涉及 `src/app/wave3-app.tsx`、`src/ui/VaultUnlockPanel.tsx`、`tests/oa_s3_vault_panel.test.tsx`、`tests/vault_unlock_ui.test.tsx`，以及源分支报告和三张脱敏证据图片。

### 双侧全量套件

| 树 | 运行方式 | tests | pass | fail | skipped | rc |
|---|---|---:|---:|---:|---:|---:|
| 基线 `956d6887` | `OUT=/tmp/oa-hint-baseline-build bash tests/run_oa_wave3_full_suite.sh` | 573 | 572 | 0 | 1 | 0 |
| 预测树 `6d4fb027` | 预测树同套件编译；`node --test --test-concurrency=1 /tmp/oa-hint-preview-build/tests/*.test.js` | 573 | 572 | 0 | 1 | 0 |

两侧唯一 skip 都是既有 A4 `[BLOCKED-CODEKNIFE]`。逐项失败集均为空，失败集 diff=0，预测树新增 FAIL=0。预测树首次默认并发运行曾出现 13 个测试文件级 `spawn /tools/node/bin/node ENOENT`，并只收集 470 项；抽查显示相关文件单独通过，随后用同一预测构建单并发完整收集 573 项并 rc=0。门禁采用完整单并发结果，输出为 `/tmp/oa-hint-preview-full-serial.txt`；基线输出为 `/tmp/oa-hint-baseline-full.txt`。

### 双 tsc

| 树 | `npx tsc -p tsconfig.json` | `npm run typecheck:app` |
|---|---:|---:|
| 基线 `956d6887` | rc=0 | rc=0 |
| 预测树 `6d4fb027` | rc=0 | rc=0 |

套件编译阶段的 test-only 类型警告与基线相同；项目和 app 类型门禁均通过。

### A4 面与禁止改动面

| A4 文件 | 基线 sha256 | 预测树 sha256 | 判定 |
|---|---|---|---|
| `src/execution/secret-sink.ts` | `bcfbe9e70dbb42d3c7b76cbccf52c62b37c13d925776a6d6a5ed66951663aef9` | `bcfbe9e70dbb42d3c7b76cbccf52c62b37c13d925776a6d6a5ed66951663aef9` | SAME |
| `src/execution/secret-redaction.ts` | `bb2e8c3f9c158d5b15d680d45b251e398e594365df5387f05ec33ed21169d12a` | `bb2e8c3f9c158d5b15d680d45b251e398e594365df5387f05ec33ed21169d12a` | SAME |
| `src/execution/secret-vault.ts` | `b2b9ed3d605950138f63806a1d3a9aca99e5f19c92ff8e08aa2d4c9be2412202` | `b2b9ed3d605950138f63806a1d3a9aca99e5f19c92ff8e08aa2d4c9be2412202` | SAME |
| `src/app/entry-secret-source.ts` | `8d50889a84012703eacabd863a7cf5ec0b0571c139ebb74c2babab0b77cf6c29` | `8d50889a84012703eacabd863a7cf5ec0b0571c139ebb74c2babab0b77cf6c29` | SAME |
| `src/execution/host-credentials.ts` | `5c4a3aef7645dd1d76ef872d55ae65e7e73382f6737c6f653c8bda80e1d77518` | `5c4a3aef7645dd1d76ef872d55ae65e7e73382f6737c6f653c8bda80e1d77518` | SAME |

预测树相对基线 `public/**` 零差异，`worker/**` 零差异。预演全部通过，进入合入前远端 main 复查。

标记：`OA-VAULT-HINT-MERGE-SEG1-PASS`

## 段2计划

1. 合入前再次 `git ls-remote` 检查远端 `main`；若头从 `956d6887` 推进，基于新头重做 merge-tree、双侧全量、双 tsc、A4 与 `public/**`/`worker/**` 门禁。
2. 预演通过且 main 未漂移，执行 `git merge --no-ff origin/oa-vault-hintfix-20261203`，随后普通 push，禁止强推。
3. 合入后重跑全量套件、双 tsc 和 Worker tsc，确认新增 FAIL=0，补全本报告并推送最终结果。

## 纪律记录

- 禁止修改 `public/**`、`worker/**`；本刀两面均保持零差异。
- 失败集逐项与基线比较；未修改测试或基线数字凑绿。
- 凭据值未写入报告、转录或 Git。

标记：`OA-VAULT-HINT-MERGE-SEG1-PASS`
