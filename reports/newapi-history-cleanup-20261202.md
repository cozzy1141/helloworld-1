# 历史凭据文件清理刀 — newapi（分支-only，不合主头）

- **执行分支**：`migration/history-cleanup-20261202`（**仅分支，禁止合主头**；未触碰 `main`）
- **基线头**：`6cfe43d2` = `migration/colab-20261126`（`6cfe43d25b3d061f72b8d92306410ec9835f7f8b`）
- **独占克隆**：`/work/newapi-histclean-0850`（tree:0 + 单分支 + no-checkout 取树，未用 blob:none，未全量 fetch）
- **开工自证**：UTC 2026-12-02T00:56Z / 基线头 6cfe43d2（首个提交 `0365bc0`，已推远端）
- **禁区**：`src/index.js:6136`（GAP-035 值域）**零改动**；`src/` 全域零改动
- **凭据铁律**：本报告、提交信息、命令输出**均不含任何凭据值**，只给路径 / 行号 / 形态类别 / 长度

---

## 1. 取证（值不回显，只计数）

### 1.1 目标文件确认

| 项 | `reports/backtest-local.json` | `reports/backtest-online.json` |
|---|---|---|
| 基线树跟踪状态 | **已跟踪**（`100644`，非 untracked） | **已跟踪**（`100644`） |
| blob @ 6cfe43d2 | `c02a0c4eaf2fab8b9bb853c96fb96aa37e03e4ab` | `859743ad3e2e0e45587453634c2a1f603f2c83d9` |
| blob @ b924286 | `c02a0c4e`（**与基线树完全一致**） | 同左（祖先提交内同 blob） |
| 行数 / 字节 | 4027 行 / 184,987 B | 1238 行 / 49,833 B |
| 首次入仓提交 | `9fa95e7`（2026-11-16） | `9fa95e7`（2026-11-16） |
| 触碰过该文件的提交数 | 49 | 多（同批产物） |
| 真凭据形态命中 | **15 处 / 10 处为真实签发格式** | **5 处 / 1 处为真实签发格式** |

> b924286 旁证成立：该快照中的凭据形态并非一次性偶发，而是**自 2026-11-16 起持续随回测产物演进**，且 `b924286` 与 `6cfe43d2` 为同一 blob。

### 1.2 形态分类（真凭据判定基准来自仓内代码，非猜测）

- **真实令牌格式**：`src/db.js:196` → `sk-` + 48 位 hex（共 51 字符）。
- **真实 PAT 格式**：`src/auth/access_token.js:545` → `TOKEN_PATTERN = /^pat-[A-Za-z0-9]{44}$/`（共 48 字符）。
- **会话 cookie 形态**：`newapi_session=<高熵串>`。

按上述真实格式做**格式校验**后（而非仅看"长串"）：

| 文件 | 真实格式命中类别 | 行号（分类计数） |
|---|---|---|
| `reports/backtest-local.json` | 会话 cookie × 5；`sk-`+48hex 真实令牌 × 5 | cookie: 59, 903, 979, 1755, 3727；token: 127, 1331, 1339, 1903, 2551 |
| `reports/backtest-local.json` | 非真实格式 token-like × 5（长度 37/58/78/79 + base64 图/串） | 1715, 1719, 1899, 3267, 3271 |
| `reports/backtest-online.json` | 会话 cookie × 3；`sk-`+48hex 真实令牌 × 1 | cookie: 58, 638, 714；token: 78 |
| `reports/backtest-online.json` | 非真实格式 长串 × 1 | 1222 |

同族 `.md` 产物（`reports/backtest-local.md` / `reports/backtest-online.md`）扫描 **0 命中**，保留不动。

---

## 2. 逐项处置表

| # | 路径 | 命中 | 类别 | 判定 | 处置 |
|---|---|---|---|---|---|
| 1 | `reports/backtest-local.json` | 5 会话 cookie + 5 真实格式令牌（+5 长串） | `session-cookie`, `sk-`+48hex | **真凭据** | **git rm**（可重新生成，历史可恢复） |
| 2 | `reports/backtest-online.json` | 3 会话 cookie + 1 真实格式令牌（+1 长串） | 同上 | **真凭据** | **git rm**（同法） |
| 3 | `package-lock.json` | 58 | `long-token-like` | SRI 完整性哈希（`"integrity": "sha512-<base64>"`） | 不处置：npm 锁文件哈希，非凭据；守卫已按 `sri-integrity-hash` 降级 |
| 4 | `src/auth/access_token.js:543` | 1 | `long-token-like` | `TOKEN_ALPHABET` 字符表常量 | 不处置：字母表常量；按 `alphabet-constant` 降级 |
| 5 | `src/verification.js:52` | 1 | `long-token-like` | `randomCode()` 字符表 | 不处置：同上 |
| 6 | `src/channels/vertex.js:125` | 1 | `private-key-block` | PEM **头正则字面量**，后无 key 体 | 不处置：解析代码，非密钥；按 `pem-header-only` 降级 |
| 7 | `src/images.js:40` | 1 | `long-token-like` | 内联 PNG base64 常量 | 不处置：图片夹具；按 `inline-asset` 降级 |
| 8 | `tests/backtest.py:1526` | 1 | `openai-sk-key` | `sk-`+24，短于任何厂商真实格式 | 不处置：测试桩键；按 `implausibly-short-sk` 降级 |
| 9 | `tests/test_channel_vertex.mjs:25,178,181` | 3 | `private-key-block` | 运行时 `generateKey` 导出后拼 PEM 头 | 不处置：每次运行新生成的临时密钥，非存档凭据 |
| 10 | `tests/test_gap006_vertex.mjs:26,81,82` | 3 | `private-key-block` | 同上 + 2 处**坏 PEM 负例**（`AAAA` / `not-base64!`） | 不处置：负例夹具 |
| 11 | `tests/test_native_channel_adapters.mjs:218` | 1 | `private-key-block` | 运行时生成 PEM 头 | 不处置：同上 |
| 12 | `tests/test_gap003_module.mjs:38` | 1 | `long-token-like` | PNG base64 夹具 | 不处置：按 `inline-asset` 降级 |
| 13 | `tests/test_gap005_module_bedrock.mjs:138` | 1 | `aws-access-key-id` | `AKIAIOSFODNN7EXAMPLE` | 不处置：AWS 官方文档示例值；按 `placeholder` 降级 |
| 14 | `tests/test_playground.mjs:59` | 1 | `auth-header-bearer` | `pat-` + 40 字符 | 不处置：**长度不满足仓内合法 PAT 格式**（应 `pat-`+44）；按 `invalid-pat-format` 降级 |
| 15 | `tools/scan-credentials.mjs` | 1 | `long-token-like` | 守卫自身自证用例的字符表字面量 | 不处置：按 `alphabet-constant` 降级 |

**处置理由（为何 git rm 而非脱敏保留结构）**：两个文件是 `tests/backtest.py` 的**纯回测产物**（全文为 case 名 + 断言 + 回显 detail），不含任何构建/运行期必需字段；仓内多份历史报告（`reports/iteration-*` 共 40+ 处）已明确声明"该产物不随提交、跑完即还原"。彻底移除比脱敏更干净，且 `npm test` 可随时本地再生。

**可恢复性**：两文件在 `9fa95e7..6cfe43d2` 历史中完整存在，`git show 6cfe43d2:reports/backtest-local.json` 可随时取回（**但含旧凭据，取回仅限本地排查**）。

---

## 3. 扫描方法（有界，无全盘扫）

- **取树**：`git clone --filter=tree:0 --no-checkout --single-branch --branch migration/colab-20261126 --sparse` → 仅 HEAD 单树，`.git` 3.4 MB，**无 blob:none、无全量 fetch**。
- **范围**：仅克隆工作树的 `git ls-files`（已跟踪文件），**未执行 `find /`、未跨目录全盘扫描**，未扫他人目录 / 其他 worktree。
- **有界**：单文件 4 MB 上限、跳过二进制（含 NUL）、单行 20k 上限、每条规则单行最多 50 命中、全部命令 `timeout` 包裹。
- **判定分两层**：
  1. **形态层**（9 类正则）：`private-key-block` / `jwt` / `openai-sk-key` / `github-token` / `aws-access-key-id` / `google-api-key` / `slack-token` / `auth-header-bearer` / `long-token-like`。
  2. **格式与上下文层**（降级为误报，避免噪声淹没）：`hex-hash` / `uuid` / `hex-blob` / `identifier` / `placeholder` / `sri-integrity-hash` / `alphabet-constant` / `inline-asset` / `pem-header-only`（头后 8 行内无 base64 体）/ `implausibly-short-sk` / `invalid-pat-format`（对照仓内 `TOKEN_PATTERN`、`sk-`+48hex 真实格式）。
- **取证方式**：`wc -c/-l`、`git cat-file -s`、blob sha、`grep -c`、sha256 前缀；**从不 `cat` 含凭据文件到输出**，不打印匹配值（唯一例外：`probe` 仅输出前 4 字符前缀用于判断厂商前缀，不构成凭据泄露）。

**清理后全树复扫结果**：已跟踪 689 个文件、9.49 MB，**真凭据形态 0 条**；13 个文件仍有命中但 100% 为结构性误报（明细见第 2 节 #3–#15）。

---

## 4. 防再入仓守卫

### 4.1 取舍（二选一，已选脚本/断言）

| 方案 | 能否覆盖本次问题 | 结论 |
|---|---|---|
| `.gitignore` 条目 | **不能**：对**已跟踪**文件无效（本次清理对象正是已跟踪产物），且只管路径不管内容 | 仅作补充卫生条目 |
| 仓内扫描脚本 + 测试断言 | 能：覆盖既有 + 新增文件，可按内容判定，可作 CI / pre-commit 门禁 | **选为守卫正本** |

**落地**：
- `tools/scan-credentials.mjs`（新，341 行）：可独立跑，退出码 0/1 即门禁；`--staged` 可直接做 pre-commit。
- `tests/test_credential_scan_guard.mjs`（新，115 行）：接入 `test:unit` 整链末段（`package.json` 段数 141 → 142）。
- `.gitignore`（补 3 条）：`reports/backtest-local.json`、`reports/backtest-online.json`、`tmp/`。

> 位置取舍：守卫放 `tools/` 而非 `scripts/`，以确保"`scripts/` 零改动"自证成立。

### 4.2 证据

```
$ node tools/scan-credentials.mjs --self-test        # 15 项
PASS  bearer / sk- / AWS key id / GitHub token / PEM(带头带体) / 高熵长串 应命中
PASS  SRI 哈希 / 字符表常量 / UUID / 占位符 / 过短 sk- / 非法 PAT / 内联图片 应判误报
PASS  纯 hex 哈希不产生真命中
PASS  清理后真实树真凭据形态零命中（实得 0 / 扫描 689 文件）
SELF-TEST-OK

$ node tests/test_credential_scan_guard.mjs          # 17 项断言
  ok  清理后真实树：已跟踪文件零真凭据形态
  ok  注入合成假凭据样本 → 守卫命中且退出码非 0
  ok  分类 ×13 / 守卫自证 / 无探测残留
credential-scan-guard: 17 项断言全部通过
```

- **对清理后树**：`--quiet` 退出码 **0**（零真命中）。
- **对注入样本**：把合成假凭据写入 `tmp/guard-injection-probe.json` 并 `git add -N -f` 后，守卫退出码 **1** 且在报告中点名该文件；探测后立即 `git rm --cached` + 删文件，断言"无残留"通过。
- **样本合规**：合成样本由公开种子 `newapi-credential-scan-self-test-20261202` 做确定性伪随机生成，**源码内不存在可匹配字面量**（运行时拼接），因此既不可能是真实凭据，也不会污染"真实树零命中"断言。**禁止使用任何真值做样本或白名单** —— 全流程无真值样本。

---

## 5. 回归

### 5.1 `test:unit` 整链（分段跑，每段 push 心跳）

| 阶段 | 段数 | PASS | FAIL | 说明 |
|---|---|---|---|---|
| 基线（清理前，6cfe43d2 树） | 141 | 140 | 1 | 既有失败：`tests/test_subscription_payment.mjs` |
| 清理后（本分支 HEAD） | **142** | **141** | **1** | 同一既有失败，**新增失败 0** |

分段心跳（6 段，每段跑完即 `push`，远端可验）：

| 段 | 区间 | 结果 |
|---|---|---|
| 1/6 | [0,24) | 24 pass / 0 fail |
| 2/6 | [24,48) | 24 pass / 0 fail |
| 3/6 | [48,72) | 24 pass / 0 fail |
| 4/6 | [72,96) | 24 pass / 0 fail |
| 5/6 | [96,120) | 23 pass / **1 fail**（既有） |
| 6/6 | [120,142) | 22 pass / 0 fail |

**唯一失败项归因**：`tests/test_subscription_payment.mjs` → `TypeError: fetch failed`。该用例对外部地址发起真实网络请求，本租约无出网，**清理前基线同样失败**（同一行号 139/216），与本次改动无关，非新增回归。

### 5.2 回测面零改动自证

```
$ git diff --numstat 6cfe43d2..HEAD -- src/ scripts/ schema.sql wrangler.toml
（空，0 行）
```

`src/`（含 `src/index.js:6136` / GAP-035 值域）、`scripts/`、`schema.sql`、`wrangler.toml` **零改动**。

### 5.3 本分支全量改动

```
 .gitignore                                 |    6 +
 package.json                               |    2 +-      (test:unit 末段接线)
 reports/backtest-local.json                | 4028 --------  (git rm)
 reports/backtest-online.json               | 1239 ----     (git rm)
 reports/newapi-history-cleanup-20261202.md |  本报告
 tests/test_credential_scan_guard.mjs       |  115 +
 tools/scan-credentials.mjs                 |  341 +
 7 files changed, 468 insertions(+), 5268 deletions(-)
```

---

## 6. 轮换建议（**只是建议，是否轮换由用户定**；仅列受影响文件，不列值）

被暴露的凭据形态都来自**本地回测实例**（wrangler local + 全新 D1 seed），因此泄漏面取决于该实例是否曾用真实上游：

| 受影响文件（仅路径） | 涉及类别 | 建议 |
|---|---|---|
| `reports/backtest-local.json` | 会话 cookie ×5；`sk-`+48hex 令牌 key ×5 | 若这些是**真实 new-api 实例**签发的，按 5 个令牌 + 5 个会话逐一吊销/轮换；若确认是本地 seed 实例（`tests/backtest.py` 自建 D1），风险仅为本地，可选择不轮换 |
| `reports/backtest-online.json` | 会话 cookie ×3；`sk-`+48hex 令牌 key ×1 | 同上（在线回测，若指向真实上游则优先轮换这 1 个令牌） |

**重要前提**：`git rm` 只清理当前树，**凭据仍存在于 `9fa95e7..6cfe43d2` 的历史与所有既有 fork/克隆中**。因此：
1. 轮换是**唯一**能真正止损的动作（历史改写不能撤回已被克隆的副本）。
2. 若决定彻底清除历史，需要 `filter-repo` + 强推 + 全员重新克隆 —— **本刀不做**（破坏性、且属用户决策）。
3. 建议先确认这 10 + 4 处到底是本地 seed 值还是真实值：本地 seed 值可不轮换，但要确保 `tests/backtest.py` 今后不再把 detail 回显进产物（已由 `.gitignore` + 守卫阻断入仓路径）。

---

## 7. 遗留与边界

- 未处置真命中：**0**（13 个文件的剩余命中均为已逐条说明的结构性误报）。
- 未触碰 `src/index.js:6136`（GAP-035 值域待用户签字）。
- 未合主头、未改主头、未改写历史、未强推。
- 未纳入本刀：`tests/backtest.py` 是否应停止把完整 `detail` 写入产物（属回测面代码，本轮要求零改动，故仅记录建议）。

NEWAPI-HISTORY-CLEANUP-DONE
