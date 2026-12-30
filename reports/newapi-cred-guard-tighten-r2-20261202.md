# newapi 凭证守卫收紧修复 r2（1945 三缺口闭合）

- 执行道：`lane-guardr2-20261202T0500Z`（Colab 租约道，pi-remote）
- 基线主头：`migration/colab-20261126 @ 314bb5c8afc0b7ade644483516f43d942eb69891`（ls-remote 实测）
- 起点分支：`migration/cred-guard-tighten-20261202 @ c70f8dc76e4281561ca7898ebddb98decf398510`（在其之上续做，未从主头重来）
- 工作分支：`migration/cred-guard-tighten-r2-20261202`
- 独立复验来源：1945 道 `migration/cred-guard-verify-20261202 @ 29e9702eb17fc65a1a7ce5953e6ca8488a73c137`，报告 `reports/newapi-cred-guard-verify-20261202.md`
- 开工自证：`4939c0a`（UTC 2026-12-02T05:0x Z，基线/起点 sha 与 ls-remote 对照，双端一致）
- 变更面：仅 `tools/scan-credentials.mjs`、`tests/test_credential_scan_guard.mjs`、`reports/**`。未触碰 SSRF 校验体、R2/R3 运维面、`src/index.js` 值域行、历史凭据文件；`package.json` 未改。

> 方法变更：本次不跑 1927 自写六形态矩阵就宣布绿，而是把 1945 三条缺口当逐项修复靶，并把其 18 样本 / 21 断言覆盖的**形态**作为验收条件（自写等价样本，不复制其样本文件）。先复现 15/18、21/25 的假绿，再修复至 18/18、25/25，并用 1945 原脚本交叉复核。

## 1. 三缺口逐项：根因行号 → 修复 → 样本证据

### 缺口 1：40-hex 无差别豁免（F2-3 / A09 / A10）

- 根因（修复前 `tools/scan-credentials.mjs:239`）：
  `if (/^[0-9a-f]{40}$/i.test(match)) return 'false-positive:git-sha1-length';`
  `/i` 与文档「40 位小写 hex」口径不一致；且没有「非凭据绑定」前提，`api_key = "<40hex>"` 恒绿。
- 修复（现 `:251`）：
  `if (!hasCredentialBinding(line, start) && /^[0-9a-f]{40}$/.test(match)) return 'false-positive:git-sha1-length';`
  去掉 `/i`，加绑定前提；熵阈值未动。
- 证据：`hex40BoundL`（小写 40-hex 绑 `api_key`）与 `hex40BoundU`（大写）修复前绿、修复后 `entropy-hex:credential` 红；
  非绑定形态 `- <40hex> refs/heads/main` 仍判 `false-positive:git-sha1-length`（自证用例 + 负向断言 A24/A25）。
  真树 40-hex 条目（`c70f8dc` 实测 519 条命中，全为 git 对象 id）仍全部豁免，真凭据 0。

### 缺口 2：无 padding base64 无规则覆盖（F3-3 / A18）

- 根因（修复前 `:88`）：`entropy-b64` 以 `={1,2}` 收尾，40–47 字符无 padding 的 base64/base64url 令牌不匹配。
- 修复：
  - 正则（现 `:85`）：`/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/=])/g`
    （`={1,2}`→`={0,2}`；起边界由 `\b` 改为「前一字符非 base64 字母表」，否则值以 `+`/`/` 开头时会从第 2 字符起匹配、长度少 1）。
  - classify 增加无 padding 结构分支（现 `:265-284`）：无 padding 时失去「padding=真 base64」标记，改用第二结构判据——
    字符表常量 → `alphabet-constant`；URL 路径片段 → `url-path-fragment`；
    未加引号且未绑定且（含 `/` 或无数字）→ `identifier-or-path-run`；否则是引号字面量/绑定值，按凭据判红。
- 证据：`b64Raw`（44 字符无 padding，引号字面量）修复前绿、修复后 `entropy-b64:credential` 红；
  真实树新增命中全部落入上述三类结构误报（见 §2），真凭据仍 0。

### 缺口 3：空用户名连接串（F5-3 / A21）

- 根因（修复前 `:78`）：连接串用户名段 `[^\s:@/"'`]{1,64}` 要求至少 1 字符，`redis://:pass@host` 不匹配。
- 修复（现 `:78`）：`{1,64}`→`{0,64}`，并更新规则注释。
- 证据：`connStrEmptyUser`（`redis://:<20位合成口令>@cache.probe.internal:6379/0`）修复前绿、修复后
  `conn-string-credential:credential` 红；无口令连接串 `redis://host:6379/0`、`postgres://user@host/db`
  仍真命中 0（正/负向对照各 ≥2：另含 docs 占位 `postgres://user:<password>@...`、`postgres://user:xxxx@...` 仍误报）。

## 2. G2 真树 0 误报（自写 walk 审计，不调用 SUT 的 scanTree）

审计脚本：`reports/cred-guard-r2-20261202/scripts/tree-audit.mjs`（`git ls-files` 自走、跳过 `tests/fixtures/**`、>4MB/二进制跳过，仅 import `scanText`）。三组对照：

| 树 | 扫描器 | 跟踪/扫描 | 命中文件 | 总命中 | 真凭据 |
|---|---|---|---|---|---|
| `c70f8dc`（起点） | 修复前 | 705 / 705 | 155 | 777 | **0** |
| r2 树 | 修复前 | 710 / 710 | 158 | 783 | **0** |
| r2 树 | r2 修复后 | 710 / 710 | 191 | 1459 | **0** |

第一行与 1945 口径（705 文件 / 777 命中 / 真凭据 0）逐数一致。修复后总命中上升 676，全部为结构性误报，逐类理由：

| 误报类别 | 增量 | 结构理由 / 代表文件 |
|---|---|---|
| `hex-blob` | +562 | 40+ 连续 hex 现同时被 b64 规则枚举；纯 hex 无 base64 padding 语义，仍由 `entropy-hex` 判，真凭据 0 |
| `identifier-or-path-run` | +48 | 未引号、未绑定的字母表长串：测试里的路径/标识符列表（`tests/test_gap013_reaudit.mjs`、`tests/test_subscription_payment.mjs`）与 reports 的队列/分支名 |
| `url-path-fragment` | +25 | Vertex 长 URL 路径（`tests/test_gap006_vertex.mjs`×11、`tests/test_channel_vertex.mjs`×7、`src/vendor/jsep.js`），无 `?&=` 查询参数，属路径 |
| `hash-context` | +19 | 已有的 `sha256/md5/digest` 上下文里的长串，现被 b64 规则二次枚举 |
| `placeholder` | +6 | 文档/脚本里的占位符字面量（`YOUR_*`、`<token>` 等） |
| `alphabet-constant` | +4 | 字符表常量（`src/verification.js`、`src/auth/access_token.js`、本仓扫描器自身字母表） |
| `inline-asset` | +3 | 测试里的内联图片/资产串 |
| `placeholder-password` | +3 | docs 连接串 `user:xxxx@` 类占位 |
| `low-entropy` | +6 | 40+ 字母表 run 但熵 <4.0（测试里的重复/低熵串） |

说明：未通过抬高熵阈值换绿；`entropy-b64` 熵阈值仍 4.0，`entropy-hex` 仍 3.0。`node tools/scan-credentials.mjs --quiet` 退出码 0。

## 3. G3 消融（在 `/tmp` 副本上回退三处修复，不提交产物）

回退：① 40-hex 恢复 `/i` 且去掉绑定前提；② b64 正则回 `={1,2}` 并删无 padding 分类块；③ 连接串用户名回 `{1,64}`。

| 状态 | 矩阵 18 样本 | 断言 25 项 | `--self-test` |
|---|---|---|---|
| 消融 | 15/18 红，FAIL=`F2-hex-C,F3-b64-C,F5-conn-C` | 21/25，FAIL=`A09,A10,A18,A21` | FAIL(4)（四个正向形态转绿） |
| 恢复 | **18/18 红** | **25/25** | SELF-TEST-OK |

消融结果与修复前复现（§4 表）逐项相同，证明三处修改正是三条假绿面的成因；恢复后全红，假绿不可复现。

## 4. 与 1945 矩阵/断言对照

| 口径 | 修复前 | 修复后 |
|---|---|---|
| 本道自写 18 样本矩阵 | 15/18 红（F2-hex-C、F3-b64-C、F5-conn-C 绿） | **18/18 红** |
| 本道自写 25 断言 | 21/25（A09/A10/A18/A21 FAIL） | **25/25** |
| 1945 `v2-matrix2.mjs`（18 样本） | 15/18（1945 原报告） | 18/18，`MISMATCH: (none)` |
| 1945 `v6-assert.mjs`（21 断言） | 17/21（1945 原报告） | **21 PASS / 0 FAIL** |

本道矩阵脚本 `reports/cred-guard-r2-20261202/scripts/r2-matrix.mjs`：样本全由 mulberry32 种子确定性生成（仓内无可匹配字面量），覆盖 1945 的 F1–F6 形态并补 4 条负向断言（A22 无口令 postgres、A23 无口令 redis、A24/A25 非绑定 40-hex）。1945 两个脚本仅作**交叉复核**运行，未复制其样本文件进仓。

## 5. G4 整链逐段（144 段，双侧）

采集器 `reports/cred-guard-r2-20261202/scripts/chain-runner.mjs` 逐段跑满 144 段（不早停），原始记录在 `logs/g4-chain-*.json`。

| 项 | 主头 `314bb5c` | r2 头 |
|---|---|---|
| 段数 / 实跑 | 144 / 144 | 144 / 144 |
| FAIL 集 | `{115}`（rc=2） | `{115}`（rc=2） |
| 差集 | — | **∅（diff=0）** |
| 段 115 断点 | `test_subscription_payment.mjs:139` fetch `localhost:8787` 失败（环境前置），tail 同款 | 同左，tail 逐行一致 |
| 段 142（凭证守卫） | rc=0（17 项断言） | rc=0（52 项断言） |
| 段序列 sha256 | `4f0dbb6f9672a12485cbd86b97943f1618f3adbc0b6dd870889b789ff15d939e` | 同值 |
| `package.json` blob | `8589772f003fc7d37929013814200bff987b942b` | 同值 |

值域行守恒（`src/index.js` blob 双侧均为 `b70ed0379575342c294814eaa30709a202894643`，8198 行）：

| 行 | 主头 sha256 | r2 sha256 |
|---|---|---|
| 6116 | `cf07433943703b2faeeaefc17e14f9196643b3926b6461e4dac6abf0b26e89cc` | 同值 |
| 6136 | `3dbe772cbb492001507975dbe8be49d278d1e746943e8d73a8e9cbde8e21fa5a` | 同值 |
| 6189（当前实际值域行） | `63508b9cff43d11fafe7ec19da9d485c93dba0e4fa2264b693df2cc0b067e7e3` | 同值 |

段 115 断点两侧登记一致、非本刀引入；段 142 在整链中仍不可达（主头同款断点），属既有结构问题，本刀不扩大变更面处理。

## 6. 测试与自证

- `tests/test_credential_scan_guard.mjs`：**52 项断言全部通过**（新增 r2 植入 4 项必红 + 1 项负向对照 rc=0，并扩展残留检查到 `tmp/r2-probe-*`）。
- `tools/scan-credentials.mjs --self-test`：`SELF-TEST-OK`（全绿），真实树清理后真凭据 0。
- `node tools/scan-credentials.mjs --quiet`（r2 全树）：rc=0。
- 合成样本全部为种子生成假值；未输出任何真实令牌/密钥，未读取 `.git/config`。

## 7. 合并前置（明确写死）

1. r2 **不得直接合并**：须先过第 6 步独立复验（另一道按 1945 口径重跑 18 样本 / 21 断言 + 真树 + 整链），复验通过后才可进入合并准备。
2. 1948 合并准备的 base **必须从 r2 头重新取**（不得沿用 `c70f8dc` 或 `314bb5c` 作为合并准备起点），并在其报告中登记 r2 头 sha。
3. 本刀未改阈值、未触碰 SSRF/运维面/`src/index.js`/历史凭据文件；变更面与本文开头声明一致。
4. 遗留（非本刀范围）：整链段 115 环境断点导致段 142 守卫在整链中不可达，双侧同款，建议单独立项。

## 8. 收尾回执

- 修复提交：`4176c68`（三缺口修复 + 52 项测试）
- 报告+证据提交：`3bee4154ea9b7a53196d0f477bfdb38f9b9e9937`（本文件、矩阵/审计/整链脚本、G2/G3/G4 原始 JSON）
- `ls-remote` 复核（推送后实测）：`refs/heads/migration/cred-guard-tighten-r2-20261202 = 3bee4154ea9b7a53196d0f477bfdb38f9b9e9937`，与本地 HEAD 一致；
  `refs/heads/migration/colab-20261126` 仍为 `314bb5c8afc0b7ade644483516f43d942eb69891`（主头未推进）；
  起点分支仍为 `c70f8dc76e4281561ca7898ebddb98decf398510`。
- 本回执提交仅改本节；交付时分支头见终报（同 sha 复核）。

NEWAPI-CRED-GUARD-TIGHTEN-R2-DONE
