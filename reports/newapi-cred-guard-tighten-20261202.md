# newapi 凭据扫描守卫收紧（D7）— 2026-12-02

- 工作分支：`migration/cred-guard-tighten-20261202`（从**实测**主头切出）
- 开工自证 commit：`b3cd3ac`（`CKPT-cred-guard-tighten-20261202.txt`，UTC `2026-12-02T03:26Z`）
- 克隆方式：`git clone --filter=tree:0 --no-checkout --sparse --branch migration/colab-20261126`
- 本刀只推工作分支；**主头未推进**（ls-remote 自证见 §7）

## 0. 基线漂移登记（实测 vs 任务书预期）

| 项 | 任务书预期 | 实测（2026-12-02T03:22Z, `git ls-remote`） | 结论 |
|---|---|---|---|
| 主头 sha | `98a54c7` | **`314bb5c8afc0b7ade644483516f43d942eb69891`** | 已漂移（+3 提交，含 R6 合入）。以实测头为基线 |
| 主头主题 | — | `docs(ssrf-r6-merge): 追加推送回执…` | 与漂移相符 |
| `test:unit` 段数 | 143 | **144**（R6 新增第 144 段 `test_ssrf_r6_fix.mjs`） | 段数漂移已登记；段序列比对以实测 144 段为基底 |
| 守卫所在段 | 142/143 | **第 142 段**（第 143/144 是 SSRF 两段） | 位置未变 |
| `src/index.js` 值域行 | `:6136` | **`:6189`**（+53 行漂移，来自历史合入的 import/分支区增长） | 行号漂移，内容逐字节相同（见 §6） |

`test:unit` 段序列字符串 sha256（我方改动前后一致）：`4f0dbb6f9672a12485cbd86b97943f1618f3adbc0b6dd870889b789ff15d939e`，144 段。

---

## 1. F1 现状复现：先证伪绿，再修（真跑证据）

样本全部为**自造假值**：由固定种子做确定性伪随机生成（`makeSyntheticSamples()`），源码与输出中均不回显任何值；不含任何真实/疑似真实凭据。

判定口径：`real = verdict ∈ {credential, weak}` 的命中数；`real>0` ⇔ 守卫退出码 1（红）。

| 形态（合成假值） | 基底守卫（HEAD `314bb5c`） | 收紧后 | 基底 rc | 收紧后 rc |
|---|---|---|---|---|
| F1-1 全大写 bearer（`BEARER` + A-Z0-9×32） | 命中 (real=1) | 命中 (real=1) | 1 | 1 |
| F1-2 纯 hex 64 位高熵 | **漏检 (real=0)** | 命中 (real=1) | **0** | 1 |
| F1-3 base64 带 padding（含 `+`/`/`，48+`==`） | **漏检 (real=0)** | 命中 (real=1) | **0** | 1 |
| F1-4a `Authorization: Bot <64 全大写>` | **漏检 (real=0)** | 命中 (real=1) | **0** | 1 |
| F1-4b `X-Api-Key: <40 长串>` | **漏检 (real=0)** | 命中 (real=1) | **0** | 1 |
| F1-5 `postgres://user:pass@host/db` | **漏检 (real=0)** | 命中 (real=1) | **0** | 1 |
| F1-6 JWT 三段式（`eyJ…`） | 命中 (real=1) | 命中 (real=1) | 1 | 1 |
| 全仓真实树 | trueHits=0（704 文件） | trueHits=0（704 文件，白名单跳过 0） | 0 | 0 |

**结论**：D7 登记的假绿面实测成立 —— 7 个子形态中 **5 个在基底守卫下 rc=0（假绿）**；
只有「全大写 bearer」（旧规则 `auth-header-bearer` 本就 `/i` 不区分大小写）与「JWT 三段式」（旧 `jwt` 规则已覆盖）本来就能红。
所以 D7 的真正缺口是 **纯 hex / 带 padding base64 / 非 bearer-basic 头 / 连接串口令** 四类。

复现命令（同一批样本，基底模块从 `git show HEAD:tools/scan-credentials.mjs` 取出）：

```bash
# 基底守卫（合入前版本）
git show HEAD:tools/scan-credentials.mjs > /tmp/baseline-scan.mjs
node --input-type=module -e "
import { makeSyntheticSamples, scanText } from './tools/scan-credentials.mjs';
const base = await import('/tmp/baseline-scan.mjs');
const s = makeSyntheticSamples();
const n = (h) => h.filter((x) => x.verdict === 'credential' || x.verdict === 'weak').length;
for (const k of ['upperBearer','hexSecret','b64Padded','botHeader','xApiKey','connStr','jwt3'])
  console.log(k.padEnd(12), 'base=' + n(base.scanText(s[k])), 'tight=' + n(scanText(s[k])));"
# → 期望：upperBearer/jwt3 两侧相同（>0），其余 5 项 base=0 / tight>0
```

---

## 2. F2 收紧规则与白名单（逐条理由）

设计原则：**Entropy（Shannon 熵）× 结构（绑定位置 / 协议 / 头部 / 长度）双判据**。
白名单只用「结构证据」，不放宽阈值；每条降级都落在一个可解释的 `false-positive:<reason>` 上。

### 2.1 新增规则（`tools/scan-credentials.mjs` RULES）

| 规则 id | 判据 | 覆盖 D7 项 |
|---|---|---|
| `auth-header-generic` | `authorization / proxy-authorization / x-api-key / x-auth-token / x-access-token / x-goog-api-key / api-key` 后接 ≥20 字符值，scheme **不限**（bearer/basic 之外不再漏） | F1-4a / F1-4b |
| `conn-string-credential` | `postgres(ql)/mysql/mariadb/mongodb(+srv)/redis(s)/amqp(s)/mssql/clickhouse/kafka/ftp(s)/ldap(s)/smtp(s)://user:pass@host` | F1-5 |
| `entropy-hex` | `\b[0-9a-fA-F]{32,}\b` + 熵 ≥ 3.0 bit/char | F1-2 |
| `entropy-b64` | `\b[A-Za-z0-9+/]{40,}={1,2}` + 去 padding 后熵 ≥ 4.0 bit/char | F1-3 |

保留原 9 条规则不变（含 `jwt`、`auth-header-bearer`、`long-token-like`），因此原有命中面不缩小。

### 2.2 白名单 / 误报降级（每条在真实树上的实际条数）

| 降级理由 | 判据（结构） | 真实树条数 | 归因文件（示例） |
|---|---|---|---|
| `git-sha1-length` | 纯小写 hex **恰好 40 位** = git 对象 id（SHA-1） | **514** | 111 个 `reports/**` 合并回执与 `CKPT-*.txt` |
| `hash-context` | 同段 ±4/-+2 行内出现 `sha1/224/256/384/512`、`sha-256`、`md5`、`digest`、`checksum`、`etag`、`integrity`、`hmac`、`fingerprint`、`blob/commit/tree/oid/hash-object/rev-parse/ls-remote/HEAD`、`request id/requestId`、`bytesToHex/hexToBytes`、`sigv4/aws4/signature` | **69** | `reports/**` 摘要表、`reports/e2b-*/raw/**/*.headers`（`x-oneapi-request-id`）、`tests/test_gap005_module_bedrock.mjs`（SigV4 签名断言） |
| `sri-integrity-hash` | 同行含 `"integrity"` / `shaXXX-` 前缀 = npm SRI | **149**（`package-lock.json` 单文件） | 包锁 integrity |
| `hash-listing-output` | 值后紧跟 `\s{2,}<文件名>` = `sha256sum/md5sum` 输出格式 | 0（已被 `hash-context` 先吃掉） | `reports/testchain-nq-r2-20261201.md` |
| `resource-id-binding` | 值绑定名为 `id/zone/zone_id/account_id/namespace/binding/kv/revision/version/etag/digest/hash/md5/sha*` = 资源/元数据标识 | **4** | `wrangler.toml`(KV id)、`scripts/bind-domain.sh`(ZONE)、`tests/verify_subscription_payment.mjs`(KV id)、`reports/iteration-gap034-kvfix-20261130.md`(revision) |
| `url-path-fragment` | 值位于 `http(s)://` 之后且 URL 中无 `?`/`&`/`=` = 链接路径 slug（**query 里的值不豁免**） | **1** | `reports/iteration-032-033-log-audit-task-topup.md` 的博客链接 |
| `placeholder` | `xxxx/X{6,}`、`example/dummy/placeholder/redacted/sample/fake`、`your-(api|token|key|secret|pass|host|user)`、`changeme`、`test-token`、`<…>`、`{{…}}`、`${…}` | **8** | `docs` 系示例、`reports/**postman` 占位、测试字面量 |
| `placeholder-password` | 连接串口令段 ∈ {`pass/password/pwd/secret/changeme/***/.../xxx`} 或以 `<`/`${`/`{{` 开头 | **3** | `docs` 示例连接串 |
| `code-identifier` | 头部值是代码引用：`a.b` 点号标识符，或无数字且 <32 字符的纯标识符 | **2** | `src/channels/tencent.js`（`authorization: signed.authorization`） |
| `inline-asset` | ±3 行内出现 `data:image`/`;base64,`/`image/png|jpeg|gif|webp`/`PNG` | **6** | `src/images.js`（内联 1×1 PNG）、两个测试 |
| `alphabet-constant` / `pem-header-only` / `implausibly-short-sk` / `invalid-pat-format` | 原有结构性降级（未改动） | 3 / 6 / 1 / 1 | 原样保留 |

**路径白名单**（`PATH_ALLOWLIST`，写死在源码里以进入 review/diff）：

| 路径 | 理由 | 当前真实树命中文件数 |
|---|---|---|
| `^tests/fixtures/` | 测试夹具目录：内容全部是合成假值，结构上不可能是真凭据 | 0（该目录当前不存在；测试用探针验证白名单生效） |

> 任务书点名的四类白名单均已覆盖：`tests/fixtures/**`（路径白名单）、`docs/**` 示例占位（`placeholder` / `placeholder-password`）、
> `package-lock.json` 的 integrity（`sri-integrity-hash`）、`reports/**postman_collection.json` 占位（`placeholder`）。
> **没有任何一条白名单是通过抬高熵阈值/缩短长度换来的**；`entropy-hex` 的 32 位下限与 3.0 熵、`entropy-b64` 的 40 位下限与 4.0 熵，均按「真凭据形态」而非「让真实树归零」设定（真实树归零靠的是上表的**结构**理由）。

**硬约束验证**：全仓 704 个已跟踪文件，`trueHits = 0`，与合入前基线一致（0 → 0）。
767 条全部命中（含既有规则）均带 `false-positive:<reason>`，见上表逐条归因；无一条靠「放宽阈值」消化。

---

## 3. F3 测试与链

### 3.1 测试新增（`tests/test_credential_scan_guard.mjs`）

断言从 13 项扩到 **39 项**，新增：

- **D7 逐类「植入必红」**（真写文件 → `git add -N` → 跑守卫 → 断言 rc=1 → 清理）：7 项
  （全大写 bearer / 纯 hex64 / 带 padding base64 / `Authorization: Bot` / `X-Api-Key` / 连接串口令 / JWT 三段式）。
- **还原后 rc=0**：探测移除后守卫必须回到 0（1 项）。
- **白名单不误杀**：`tests/fixtures/**` 路径白名单实测（注入夹具目录 → 仍 rc=0，1 项）
  + 6 类占位/哈希样本逐类判定（走 `selfTestCases()` 同一张表）。
- **`--self-test` 总闸**：新增 13 条样本断言（含「纯 hex64 在凭据位置必须真命中」——原来自证里把
  `hexOnly` 断言成「不产生真命中」，正是 D7 假绿面的固化，本刀已改正为「哈希上下文才豁免」）。
- 探测残留检查扩展到 `tmp/guard-injection-probe.json`、`tmp/d7-probe-*.txt`、`tests/fixtures/cred-probe.txt`。

### 3.2 `test:unit` 结构校验（段序列）

- 实测基底：**144 段**（任务书 143 段已漂移，见 §0）。
- 我方改动前后 `test:unit` 字符串 **完全未变**：`sha256 = 4f0dbb6f…d939e`，`segments = 144`。
- 逐段命令序列比对（`package.json` 解析后 split `&&`，逐行 diff）：**144/144 段逐字相同，无新增段**。
- 守卫仍在第 **142** 段（末段区），未前移、未挪动。

### 3.3 整链实跑与 FAIL 集 diff

| 侧 | `npm run test:unit` | 逐段 rc 扫描（144 段） | FAIL 集 |
|---|---|---|---|
| 基底 `314bb5c` | rc=**2**（3m54s，止于第 115 段） | 143×rc0 + 1×rc2 | `{115: test_subscription_payment.mjs, rc=2}` |
| 收紧后 | rc=**2**（5m17s，止于第 115 段） | 143×rc0 + 1×rc2 | `{115: test_subscription_payment.mjs, rc=2}` |

**FAIL 集 diff = 0**（唯一失败项两侧同为需要本地 `127.0.0.1:8787` 的 `test_subscription_payment.mjs`，rc=2，按任务书允许保留）。
第 142 段（守卫测试）两侧逐段 rc 均为 0。

> **结构性发现（需 owner 知情，未擅自修）**：整链因第 115 段 rc=2 而中止，第 116–144 段
> （含第 142 段守卫、143/144 SSRF 两段）在 `npm run test:unit` 里**根本不会执行**。
> 也就是说「守卫接在 test:unit 末段」目前是**结构上接上、运行时不可达**。本刀不动链语义
> （改它 = 改既有 143 段行为），只登记到 §8「待用户」。

---

## 4. F4 消融（反假绿）

做法：临时把 4 条新增规则从 `RULES` 中整块删除（1011 字节），跑同一套 39 项断言；再从备份还原。

| 状态 | 39 项断言 | rc | 变红的植入用例 |
|---|---|---|---|
| **新增规则关闭（消融）** | **23 通过 / 16 失败** | 1 | 纯 hex64、带 padding base64、`Authorization: Bot`、`X-Api-Key`、连接串口令（5 项）＋分类断言 10 项 ＋ `--self-test` 总闸 |
| **还原** | **39 / 39 通过** | 0 | —（`SELF-TEST-OK`，真实树 rc=0） |

消融下 `全大写 bearer` 与 `JWT 三段式` 仍为绿 —— 与 F1 一致：这两类基底守卫已覆盖，
新规则的净增量正是另外 5 类。消融前后「植入必红」由 7/7 降为 2/7，量化了本刀的实际覆盖面。

---

## 5. 改动面

```
 tests/test_credential_scan_guard.mjs |  84 +++++++++++---
 tools/scan-credentials.mjs           | 194 +++++++++++++++++++++++++++++++-
 2 files changed, 256 insertions(+), 22 deletions(-)
```
（+ 本报告与开工自证 `CKPT-cred-guard-tighten-20261202.txt`）

禁区核查（`git diff --name-only`）：

| 路径 | 结果 |
|---|---|
| `src/**`（含 `src/index.js` 值域行）、`wrangler.toml`、`schema.sql`、`package.json` | 改动 0 个文件 |

---

## 6. `src/index.js` 值域行（GAP-035 A/B 待签字面）前后对照

| 项 | 基底 `314bb5c` | 本刀 HEAD |
|---|---|---|
| 行号 | 6189（历史任务书的 `:6136` +53 漂移） | **6189（同）** |
| 行内容（不回显敏感值，仅为 `relayErr('user disabled', …)` 一行） | — | — |
| 该行 sha256（无换行结尾，与历史报告同口径） | `63508b9cff43d11fafe7ec19da9d485c93dba0e4fa2264b693df2cc0b067e7e3` | **`63508b9cff43d11fafe7ec19da9d485c93dba0e4fa2264b693df2cc0b067e7e3`** |
| `src/index.js` blob | `b70ed0379575342c294814eaa30709a202894643` | **`b70ed0379575342c294814eaa30709a202894643`** |

`63508b9c…` 与 `reports/newapi-ssrf-r6-merge-20261202.md` 登记的历史值一致 → 值域行**逐字节未变**。
`src/**` 全域零改动。

---

## 7. 收尾自证（ls-remote 双 ref，实测）

实测时间：`2026-12-02T04:02:47Z`

```text
314bb5c8afc0b7ade644483516f43d942eb69891	refs/heads/migration/colab-20261126
05a2d3e2e5cce028b1600e12b4a583e973ec627c	refs/heads/migration/cred-guard-tighten-20261202
```

| 项 | 本地 | 远端（ls-remote） | 结论 |
|---|---|---|---|
| 主头 `migration/colab-20261126` | 未检出/未改 | `314bb5c8afc0…69891` | **未被本刀推进**（= 开工实测基线） |
| 工作分支 `migration/cred-guard-tighten-20261202` | `05a2d3e2e5cc…27c` | `05a2d3e2e5cc…27c` | 一致（push `b3cd3ac..05a2d3e`，非强推） |

提交序列（分支内，基线之上）：

| commit | 内容 |
|---|---|
| `b3cd3ac` | `chore(ckpt):` 开工自证（基线 314bb5c + 漂移登记） |
| `05a2d3e` | `feat(cred-guard):` 守卫收紧 + 测试 39 项 + 本报告 |

## 8. 待用户（不代行）

1. **整链断点**：第 115 段 `test_subscription_payment.mjs` rc=2 使 116–144 段不可达，守卫测试在 `test:unit` 里实际从不执行。
   两个选项都属链语义变更，需 owner 裁决：(a) 该段改为「无 8787 时 skip 且 rc=0」；(b) 链尾拆成独立 job/脚本。
2. **40 位 hex 结构豁免的残余盲区**：本仓 514 条 40-hex 全是 git 对象 id，故对「恰好 40 位 hex 的密钥」无覆盖。
   若要覆盖，需要区分 commit 上下文（成本高、误报高）；建议维持现状并知会。
3. **32 位 hex 仅在「非凭据绑定名」时豁免**：`token = "<hex32>"` 会红，但 `id = "<hex32>"` 不红。
   这是有意的结构性取舍（Cloudflare/D1/KV 资源 id 就是 32-hex），若 owner 认为资源 id 也应视为敏感，需另立刀。
4. **未绑定位置的高熵串**（例如裸写在一行里的 64-hex，附近无任何哈希词）：本刀**判红**（更保守）。
   若后续在 `reports/**` 出现新的摘要表把哈希词放到 5 行以外，会再触发误报 —— 届时按 §2.2 追加结构理由，
   **不要**通过提高熵阈值/加长最小长度来消化。
5. **`tests/fixtures/**` 路径白名单目前为空目录**：若后续放入夹具，注意该目录内**任何**形态都不再被守卫检查（这是白名单的固有代价）。

## 9. 过程记录（审计用）

- 开工后一次误操作：为恢复某测试临时产物执行了 `git checkout -- .`，把我方**尚未提交**的两处改动回滚；
  已从备份重放并复核（§4 的消融/还原用的就是重放后的文件）。工作树/索引无任何非预期内容变化，
  最终 `git diff --name-only` 仅 2 个预期文件（+报告/自证文件）。
- 观察到一次测试残留：某测试运行期写入并使 `reports/backtest-local.json` 短暂进入索引（随后自行清理），
  导致一次扫描结果瞬时多出 1 个文件；复跑稳定为 704 文件、trueHits=0。
