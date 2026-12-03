# OA OBS-1 文案刀合入 — oa-obs1-merge-20261203

- 状态：**DONE**（唯一写 main 串行刀；合入 + 全门 + push 自证）
- 合入分支：`oa-obs1-copyfix-20261203 @ 2b3976df71806b6356321b3ff36a5bc3d217f72b`
- 合入目标：`main @ 095b674d1b251110b62382947baef946fcc11369`（Gate0 `ls-remote` 实测；全程零漂移）
- 本刀 lane：`oa-obs1-merge-20261203`
- 合入方式：`--no-ff` merge commit（`0 冲突`）
- 独占克隆：`/work/oa-obs1merge-385203ea`（`--filter=tree:0 --no-checkout --sparse`，禁 `data/*`，`gc.auto=0`）
- 凭据：`credential.helper=store --file=/work/credstage/.git-credentials`（system/global 同值，值带引号；未读取/输出内容）
- 工具：node v22.23.4 / npm 10.8.2 / tsc 5.9.3
- git 远端命令全部 `timeout 120`；全量套件前台上限 1500s 执行

> 纪律：**未做 public 重建**（重建排 B4 修复合入后一次上架；本刀只合 `src` + `tests` + `reports`）。
> 禁面：`public/**`、`worker/**` 零改动；A4 面（`MAX_EVER_SEEN_VALUES = 128`、`CREDENTIAL_SHAPES`）逐字节不变。

## 0. Gate0 自证

| 项 | 实测 | 判定 |
|---|---|---|
| 凭据文件 | `/work/credstage/.git-credentials` 存在 | PASS |
| helper | system = global = `store --file=/work/credstage/.git-credentials`（值带引号） | PASS |
| `git ls-remote HEAD` | `095b674d1b251110b62382947baef946fcc11369`，rc=0 | PASS |
| main 钉值 | `095b674` == 派发值，**未漂移** | PASS |
| 合入分支头 | `2b3976d` == 派发值 | PASS |
| 合入前 diff 面 | `095b674..2b3976d` 仅 6 文件（3 源码 + 2 测试 + 1 报告），无 `public/**`、无 A4 面 | PASS |

## 1. 合入步骤与检查点

| 步 | 动作 | 结果 |
|---|---|---|
| 1 | 段0 骨架 `07d286e` push 硬门到 `oa-obs1-merge-20261203` | PASS（远端头 = `07d286e`，`ls-remote` 绑定自证） |
| 2 | merge-tree 预演 `095b674 + 2b3976d` | `fb6e0f39…1199e61`，rc=0，**冲突面空** |
| 3 | 真合并 `git merge --no-ff 2b3976d` | `2867cec`，0 冲突；合并树 `63d4fb49…43267` == 预演预测树，**自洽** |
| 4 | 合入后全套门禁 | 见 §2 |
| 5 | 回滚树等价 | 见 §3 |
| 6 | push 前 main 未漂移自守卫 | 漂移 = 0；push main 见 §5 |

- 真合并实际改动面：仅合入分支的 5 个代码/测试文件 + `reports/oa-obs1-copyfix-20261203.md`；`2b3976d..HEAD` 仅多出本报告 1 文件。

## 2. 合入后门禁

### 2.1 全量单测（`tests/run_oa_wave3_full_suite.sh`，`node --test`）

| 树 | tests | pass | fail | skipped | rc | 新增 FAIL |
|---|---|---|---|---|---|---|
| 合入前基线 `095b674`（+骨架） | 543 | 542 | **0** | 1 | 0 | — |
| 合入后 `2867cec` | 543 | 542 | **0** | 1 | 0 | **0** |

用例总数不变（543），无删/改名，**新增 FAIL = 0**。

### 2.2 双 tsc

| 命令 | rc |
|---|---|
| `tsc -p tsconfig.json --noEmit` | **0** |
| `tsc -p tsconfig.app.json --noEmit` | **0** |

### 2.3 A4 面字节等价（与合入前逐字节同）

| 文件 | 合入前 sha256 | 合入后 sha256 | 判定 |
|---|---|---|---|
| `src/execution/secret-sink.ts`（128 cap） | `bcfbe9e70dbb42d3…51663aef9` | `bcfbe9e70dbb42d3…51663aef9` | 相同 |
| `src/execution/secret-redaction.ts`（`CREDENTIAL_SHAPES`） | `bb2e8c3f9c158d5b…1169d12a` | `bb2e8c3f9c158d5b…1169d12a` | 相同 |
| `src/execution/secret-vault.ts` | `b2b9ed3d60595013…be2412202` | `b2b9ed3d60595013…be2412202` | 相同 |

计数：`MAX_EVER_SEEN_VALUES = 128` = 1；`const CREDENTIAL_SHAPES` = 1（均不变）。

### 2.4 禁面树断言

| 面 | 合入前树 | 合入后树 | 判定 |
|---|---|---|---|
| `public/` | `7493d84e30e66f59b5f656d6f6214683663189a0` | `7493d84e…189a0` | **零改动** |
| `worker/` | `3755e761a7fcb826e531a167b827a9ea5443991b` | `3755e761…3991b` | **零改动** |
| `095b674..HEAD -- public/ worker/` | — | 空 | PASS |

（构建后工作区 `git status -- public worker` = 0。）

### 2.5 旧文案新 emit 0 命中复核

`vite build --outDir /tmp/oa-obs1-merge-dist`（rc=0，20.94s，**未写 `public/`**）：

| 断言 | 结果 |
|---|---|
| 新 emit chunk 数 | 72 |
| 新 emit 中 `env 默认` 命中 | **0**（仅 `wave3-app-BZUnn3qe.js` 1 命中） |
| 该唯一命中性质 | vite `publicDir` 原样拷入的**旧 committed bundle**：sha256 与 `public/assets/wave3-app-BZUnn3qe.js` 逐字节相同（`d371944c…545369`）→ 非本次新 emit |
| 新入口 `wave3-app-0yoHwZ7I.js` 含新文案 | `凭据路径保持 vault 默认` / `OA_SECRET_SOURCE（默认 vault` 均命中 |
| fail-closed 未弱化 | 新入口中 `不会回退到 env 读取` = 1 |
| `src`/`tests` 源码面 `env 默认` 剩余命中 | 1 处，为**反向护栏** `tests/vault_unlock_ui.test.tsx:382`（`assert ... === false`），有意保留；`OA_SECRET_SOURCE=env（默认` 反向护栏 2 处（`oa_s3_vault_panel.test.tsx:140/323`） |

## 3. 回滚树等价

| 测试 | revert 后树 | 对照树 | 判定 |
|---|---|---|---|
| scratch：`095b674` → merge `2b3976d` → `revert -m1` | `23d69c05d897d2438c659e8f97e74d6d79ffaaa6` | `095b674^{tree}` = `23d69c05…aaa6` | **等价 YES** |
| 实分支：`2867cec` → `revert -m1` | `a7be4ac00aff8378dccf155dc0331ba181ee6216` | 合入前树 `07d286e^{tree}` = `a7be4ac0…216` | **等价 YES** |

即：合入可完整回滚到合入前树（scratch 面严格等于 `095b674` 树，差异仅本刀骨架报告）。

## 4. 未做项（按派发）

- **未做 public 重建 / 未提交 public 改动**：`public/assets/wave3-app-BZUnn3qe.js` 仍为含旧文案的旧 committed bundle。重建 + 新 bundle 断言（§2.5 等价项）排 **B4 修复合入后**一次上架执行。
- 未触碰 `worker/`、A4 面、fail-closed 语义（`:67`/`:75`/`:16-18` 零改动）。

## 5. push 自证

- push 前 `ls-remote refs/heads/main` = `095b674d1b251110b62382947baef946fcc11369`（与 Gate0 相同，**零漂移**，无需 rebase）。
- push 命令：`timeout 120 git push origin HEAD:main`（见 push receipt）。
- push 后：`ls-remote refs/heads/main` 与本刀合入头一致（见 push receipt）。

OA-OBS1-MERGE-DONE

## 6. push receipt（实测）

| 项 | 实测 |
|---|---|
| push 前 main | `095b674d1b251110b62382947baef946fcc11369`（与 Gate0 一致，零漂移） |
| push | `timeout 120 git push origin HEAD:main` → `095b674..b381045  HEAD -> main`，rc=0 |
| push 后 `ls-remote main` | `b381045d590189b0cf89fd74e9abc7313fb88bb1` |
| 远端 main 树 | `87cad2c2bc3a2783e05446fea0a51ce06a0b7f7c`（= 本地 HEAD 树） |
| 合入分支头在 main 内 | `git merge-base --is-ancestor 2b3976d origin/main` = yes |
| 分支检查点 | `oa-obs1-merge-20261203` = `b381045`（远端一致） |

- main 拓扑：`095b674` →（merge `2b3976d`）`2867cec` →（本报告）`b381045`。

OA-OBS1-MERGE-DONE

- 注：本报告 receipt 提交（父 `b381045`）为本次最后一推，**main 头即该提交**；其树 = `b381045` 树 + 本节文字。

OA-OBS1-MERGE-DONE
