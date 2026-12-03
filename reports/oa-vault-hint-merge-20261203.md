# one-agent vault hint merge report — 2026-12-03

状态：**DONE**；vault env 回滚态 hint 语义修复已合入远端 `main`。

## 实际后端与模型

- 后端：`gptload`（`PI_PROVIDER` 实测）
- 模型：`gpt-6-astra`（`PI_MODEL` 实测）
- 工作目录：`/tmp/oa-hint-merge`
- 合入准备分支：`oa-vault-hint-merge-20261203`
- 合入源：`oa-vault-hintfix-20261203 @ 756cc5fba342407fb1cd05b9615fdb1d4a03988c`

## Gate0

| 项目 | 实测 |
|---|---|
| 凭据文件 | `/work/credstage/.git-credentials` 存在；凭据值未写入报告、终端记录或 Git |
| Git helper | `store --file=/work/credstage/.git-credentials` |
| 远端自证 | `git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main` rc=0 |
| Gate0 main 头 | `956d6887b0f23322d5dd66e20699880ffa0be482` |
| 隔离 clone | `/tmp/oa-hint-merge`，checkout `main`，初始 HEAD 同上 |

### Gate0 基线

命令：`OUT=/tmp/oa-hint-baseline-full-rerun bash tests/run_oa_wave3_full_suite.sh`

| tests | pass | fail | skipped | rc |
|---:|---:|---:|---:|---:|
| 573 | 572 | 0 | 1 | 0 |

双项目类型检查：`tsc -p tsconfig.json --noEmit` rc=0；`tsc -p tsconfig.app.json --noEmit` rc=0。基线与任务预期 `573/572/0/1` 一致。失败集为空，未修改测试或基线数字。

## 段0检查点

- 报告骨架提交：`c4c9de260eae1ed7a5cce5de45f3e98ff1e3692a`。
- 已普通 push 至 `oa-vault-hint-merge-20261203`，并用 `git ls-remote` 自证。

## 段1预演

合入源：`origin/oa-vault-hintfix-20261203 @ 756cc5fba342407fb1cd05b9615fdb1d4a03988c`。

- 预演命令：`git merge-tree --write-tree <current-main> origin/oa-vault-hintfix-20261203`。
- 冲突：0；预演阶段当前 main 与合成树均为 `573/572/0/1`，双 tsc 均 rc=0，失败集逐项 diff 为空，新增 FAIL=0。
- 段1检查点已普通 push；远端 `oa-vault-hint-merge-20261203` 实测头：`390ed9029d75d2729d7f6a89878e88e334f66401`。
- 预演/合入前复核使用该已推送检查点作为第一父，避免使用未推送的本地临时提交。

### A4 与禁止改动面

当前 main 与预演合成树中的 A4 文件 sha256 相同：

| 文件 | sha256 |
|---|---|
| `src/execution/secret-sink.ts` | `bcfbe9e70dbb42d3c7b76cbccf52c62b37c13d925776a6d6a5ed66951663aef9` |
| `src/execution/secret-redaction.ts` | `bb2e8c3f9c158d5b15d680d45b251e398e594365df5387f05ec33ed21169d12a` |
| `src/execution/secret-vault.ts` | `b2b9ed3d605950138f63806a1d3a9aca99e5f19c92ff8e08aa2d4c9be2412202` |
| `src/app/entry-secret-source.ts` | `8d50889a84012703eacabd863a7cf5ec0b0571c139ebb74c2babab0b77cf6c29` |
| `src/execution/host-credentials.ts` | `5c4a3aef7645dd1d76ef872d55ae65e7e73382f6737c6f653c8bda80e1d77518` |

相对 Gate0 main，A4 五文件差异数为 0。相对 Gate0 main，`public/**` 与 `worker/**` 差异数均为 0，未碰重建面。

## 段2合入

### 合入前复查

- 段1检查点远端自证：`390ed9029d75d2729d7f6a89878e88e334f66401`。
- push 前 `git ls-remote` 实测远端 main：`956d6887b0f23322d5dd66e20699880ffa0be482`，与 Gate0 相同；未触发 2757 漂移重演路径。
- 执行：`git merge --no-ff origin/oa-vault-hintfix-20261203`。
- 合入提交：`58a5520202378be64776be8054269862fcc74e28`。
- 合入提交父提交：`390ed9029d75d2729d7f6a89878e88e334f66401`、`756cc5fba342407fb1cd05b9615fdb1d4a03988c`。
- 合入后实际树：`de42fe98c4cba88d7c44a9bfc4eb5c5f404f3f0f`。
- 最终复核 `git merge-tree --write-tree 390ed902... 756cc5f...` 得到 `de42fe98...`，与实际 `HEAD^{tree}` 完全相同；冲突 0。

### 普通 push 自证

- 命令：`git push origin HEAD:main`。
- 未使用 force push。
- push rc=0。
- push 后 `git ls-remote`：

```text
58a5520202378be64776be8054269862fcc74e28 refs/heads/main
```

## 段2合入后门禁

命令：`OUT=/tmp/oa-hint-merged-full bash tests/run_oa_wave3_full_suite.sh`

| tests | pass | fail | skipped | rc |
|---:|---:|---:|---:|---:|
| 573 | 572 | 0 | 1 | 0 |

合入后失败集为空；与 Gate0 基线失败集 `{}` 对照，新增 FAIL=0。唯一 skip 为既有 A4 `[BLOCKED-CODEKNIFE]`。

合入后三类类型检查：

| 检查 | rc |
|---|---:|
| `tsc -p tsconfig.json --noEmit` | 0 |
| `tsc -p tsconfig.app.json --noEmit` | 0 |
| `npx tsc worker/src/*.ts --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --skipLibCheck --allowImportingTsExtensions --types node --lib ES2022,DOM` | 0 |

合入后相对 `956d6887b0f23322d5dd66e20699880ffa0be482` 的 `public/**` 与 `worker/**` 改动仍均为 0。

## 段3报告落地

本报告在合入后以单独 docs 提交补全并普通 push 到远端 `main`；报告记录合入提交、合入前后门禁、预演树、A4 sha256、禁止改动面与远端 `ls-remote` 证据。最终远端 `main` 的代码合入提交自证为 `58a5520202378be64776be8054269862fcc74e28`；随后仅更新本报告的 docs 提交仍使用普通 push。

纪律确认：未修改测试或基线数字；未写出凭据值；未强推；未修改 `public/**` 或 `worker/**`。

OA-VAULT-HINT-MERGE-DONE
