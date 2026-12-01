# OA-14C4 rollup — 14C2 / 14C3 / 57A 合成分支核验报告（2026-11-30）

## 0. 范围与基线

- 基线：`main @ 1d81a8ccfb24025b77bf0f036c3ef3672b1b038c`（2026-11-30 实测，未改动）。
- 交付分支：`oa-14c4-rollup-20261130`（从 main 新建，未切换默认分支、未合 main、未部署、未 force-push）。
- 工作区：独立 worktree `/tmp/oa-14c4-rollup-work`；原 worktree `/work/one-agent` 的他人 staged 证据文件未被 checkout/改动。
- 约束自检：`git diff --name-only main` 中无 `src/ui/**`、`public/**`、`package.json`，无
  `src/execution/snapshot-storage-async.ts` / `src/execution/idb-adapter.ts`（并发 lane CS-04 文件）；
  执行模式仍为浏览器内 WebContainer + Pyodide，Worker 仅代理/网关/D1 日志，未接服务端沙箱。
- `OA_SECRET_SOURCE` 默认值仍为 `env`（`src/execution/host-credentials.ts`：`env[OA_SECRET_SOURCE_KEY] ?? "env"`），
  未改成 vault。

## 1. 三分支头（ls-remote 实测）

`git ls-remote --heads origin main <三个分支>` 两次（合并前 / 报告前）结果一致：

| 分支 | 实测头（full SHA） | 与任务给定值 |
| --- | --- | --- |
| `main` | `1d81a8ccfb24025b77bf0f036c3ef3672b1b038c` | 一致 |
| `oa-secret-vault-wiring-20261130`（14C2） | `327256821fb087c61e2751c3c15292e0da88ecba` | 一致（`3272568`） |
| `oa-secret-resolver-adopt-20261130`（14C3） | `7c427f94ee92a387ceba23aa0ad9a713554cd436` | 一致（`7c427f94`） |
| `oa-host-health-pin-20261130`（57A） | `4017c6f057f578954f9e39c5f1c3b71490c2feba` | 一致（`4017c6f`） |

合并前 `git fetch --unshallow` 解除浅克隆 graft，三分支与 main 的 merge-base 均为 `1d81a8cc`。
本地陈旧同名分支 `oa-host-health-pin-20261130` 指向 main（非远端头），因此第三次合并显式使用
`origin/oa-host-health-pin-20261130`（即 `4017c6f`）。

## 2. 合并顺序与冲突记录

严格按顺序执行三次 `git merge --no-ff`（无 squash、无 rebase、无 force）：

| # | 合并命令 | 结果 merge commit | 冲突 |
| --- | --- | --- | --- |
| 1 | `git merge --no-ff oa-secret-vault-wiring-20261130` | `e3bd7ee Merge oa-secret-vault-wiring-20261130 @3272568 into oa-14c4-rollup` | 无（fast 通过 ort 自动合并，`git status` clean） |
| 2 | `git merge --no-ff oa-secret-resolver-adopt-20261130` | `023bb46 Merge oa-secret-resolver-adopt-20261130 @7c427f94 into oa-14c4-rollup` | 无；两分支共有的 `host-bridge.ts` / `host-credentials.ts` / `secret-vault.ts` / `oa_secret_vault_wiring.test.ts` 内容相同，自动保留一份，未删任何用例 |
| 3 | `git merge --no-ff origin/oa-host-health-pin-20261130` | `c07e631 Merge oa-host-health-pin-20261130 @4017c6f into oa-14c4-rollup` | 无；双方共有的 `tests/fixtures/oa-browser-evidence/**`（8 个 pin 文件）内容一致，自动合并为同一份，两侧用例均完整保留 |

- 手工冲突解决次数：0；未删除任何测试、未改测试断言取绿。
- 未合入 CS-04 / IDB 并发 lane 的任何分支或文件；三次合并 `git diff --name-only --diff-filter=U` 为空。

## 3. 各次合并后的相关测试（原文数字）

1. 合并 14C2 后：`bash tests/run_oa_secret_vault_14c2.sh`
   → `# tests 10` / `# pass 10` / `# fail 0` / `# skipped 0` / `# duration_ms 508.594483`；`SCRIPT_EXIT=0`。
2. 合并 14C2 后：`bash tests/run_oa_secret_vault_wiring.sh`
   → `# tests 10` / `# pass 10` / `# fail 0` / `# skipped 0` / `# duration_ms 470.562733`。
3. 合并 14C3 后：`bash tests/run_oa_secret_resolver_adopt.sh`
   → `# tests 9` / `# pass 9` / `# fail 0` / `# skipped 0` / `# duration_ms 505.756697`（任务给定的 9/9）。
4. 合并 57A 后：`bash tests/run_oa_host_health_pin.sh`
   → `# tests 9` / `# pass 9` / `# fail 0` / `# skipped 0` / `# duration_ms 297.157115`。

以上四个 runner 退出码均为 0。

## 4. 合并后全量（原文数字）

`OUT=/tmp/oa-14c4-full-build bash tests/run_oa_wave3_full_suite.sh`（仅覆盖临时输出目录，未改仓库脚本）：

```
1..257
# tests 257
# suites 0
# pass 257
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 40326.218651
```

runner 退出码 0。19 个新增用例均在本次全量内执行并通过
（14C2 10 + wiring 10 + 14C3 9 + 57A 9；14C3 分支自身报告的 238/238 对应其中 19 个，
本分支再叠加 wiring 10 与 57A 9 → 257）。

full runner 的 `tsc` 仍报 5 条改动前已存在的测试类型 nit（runner 明示非致命，项目 gate 以 tsconfig 为准）：

```
tests/fetch_lint.test.ts(7,51): error TS7016: Could not find a declaration file for module '../eslint-rules/no-direct-code-fetch.mjs'.
tests/providers_metering.test.ts(132,17): error TS2345: ... not assignable to type 'LedgerEntry'.
tests/providers_metering.test.ts(133,17): error TS2345: ... not assignable to type 'LedgerEntry'.
tests/vendor_models_dev.test.ts(7,31): error TS7016: Could not find a declaration file for module '../scripts/vendor-models-dev.mjs'.
tests/worker_proxy.test.ts(147,48): error TS2322: ... not assignable to type 'D1DatabaseLike'.
warning: tsc reported issues (exit 2); see above. Project gates live in tsconfig(.app).json.
```

`npm run typecheck:app` 原文：

```
> workspace@1.0.0 typecheck:app
> tsc -p tsconfig.app.json
```

退出码 0，无输出错误。

## 5. 默认行为等价 / vault fail-closed 逐项验证

### 5.1 默认 env 与合并前等价（key 原样返回、缺 key 静默早退、vault 未 unlock 拒绝且无 env 回退）

- `OA_SECRET_SOURCE` 未设置 / `=env`：`resolveSecretSource()` 返回 `env`；未改成 vault（源码字面量核验）。
- **key 原样返回**：`resolveProviderCredential({legacyApiKey})` 对 `sk-rollup-exact`、`  padded-key  `、
  `中文-key` 均返回逐字节相同值，且等于合并前基线 fixture `baselineApiKey()`；即使 env 中存在同名 key
  也不覆盖 settings 值。全量用例 `A1`、`A3`、`E1`、`W6`（wired bridge 与 pin 的 pre-wiring bridge 行为一致）通过。
- **缺 key 静默早退**：`legacyApiKey=""`（含源未设置 / 显式 env 两种 env map）静默返回 `""`、
  `baselineCanSend()===false`，不抛错；底层 strict resolver 对缺失 key 仍抛 `UNKNOWN_KEY`。
  全量用例 `A2` 通过。
- **vault 未 unlock 拒绝且无 env 回退**：已 seed 的 vault storage + locked resolver + env 同时带有
  `OA_SECRET_SOURCE=vault` 与该 key 的明文：`resolveProviderCredential()` / `resolver.resolve()` 均
  拒绝 `VAULT_LOCKED`，返回值与错误信息中都不含 env 或 vault 明文。全量用例 `W2`、`D1`、`W7` 通过。

### 5.2 vault 模式 fail-closed 复测

| 场景 | 独立探针结果 | 全量对应用例 |
| --- | --- | --- |
| locked | `VAULT_LOCKED`，env 无回退、无明文泄漏 | W2 / D1 / C2 |
| 错口令 | `DECRYPT_FAILED` | W3 / S2 |
| 篡改 AES-GCM tag | `DECRYPT_FAILED` | W4 / S3 |
| rotate（旧密文回放） | 新 envelope 正常解析；旧 envelope 拒绝 `STALE_ENVELOPE` | W5 / S6 / S10 |

独立探针（临时脚本 `/tmp/14c4-verify.mjs`，编译产物来自本次 full build，未写入仓库）原文：

```
PASS OA_SECRET_SOURCE default literal is env :: source=env; default unchanged
PASS default env: key returned byte-for-byte (baseline equal) :: 3 values exact; env cannot override legacy settings
PASS default env: missing/empty key silently early-returns empty string :: no throw; strict resolver still UNKNOWN_KEY
PASS vault locked: rejects VAULT_LOCKED with no env fallback :: VAULT_LOCKED; env value never returned or leaked
PASS vault fail-closed: wrong passphrase :: DECRYPT_FAILED
PASS vault fail-closed: tampered ciphertext :: DECRYPT_FAILED
PASS vault fail-closed: rotate invalidates old envelope :: new envelope resolves; replay rejected STALE_ENVELOPE
SUMMARY pass=7 fail=0
```

全量日志中被点名的合并相关用例全部 `ok`（HH-01..09、A1..F1、S2/S3/S6/S10、W1..W10），无 `not ok`。

## 6. 结论与未做

- 三分支头与任务一致；三次 `--no-ff` 合并全部无冲突；两侧用例全留。
- 全量 257/257、typecheck:app 通过、独立等价/fail-closed 探针 7/7；无真回归，判定 **DONE**。
- 未做：未合 main、未部署、未 force-push、未切默认；未改 `OA_SECRET_SOURCE` 默认值
  （启用 vault 仍属用户部署决策）；未触碰 CS-04 并发 lane 文件；未修改 UI / 静态资源 / package.json。

OA-14C4-ROLLUP-DONE
