# vault 2 个 FAIL 真修复（代码先行）— `oa-vault-failfix2-20261201`

- 时间：2026-12-01（UTC），lane `vault-failfix2`（pi-remote 执行面，`/work/one-agent/vault-failfix2`）
- 分支：`oa-vault-failfix2-20261201`（**只推本分支，不碰 main**）
- 基线：**开工实测** `git ls-remote --heads … main` = `cec0078b0256d59985f2261d47767ed67e451db5`（15:37Z）
- 收尾实测 main 已前移 = `4ca1a8d92b29b2fe1b9281b821b438175bd0c71c`（另一 lane 1676 合入 MCP-B 所致，**未合入本分支，也未 rebase**）
- 凭据纪律：全程只用假占位 key `sk-FAKE-…`；本报告与日志中**无任何 token/密钥**，未 `cat .git/config`

## 0. 三个 commit（自证链）

| # | sha | 内容 |
| --- | --- | --- |
| 1 | `f36c9e4` | `chore(vault-failfix2): 开工自证 baseline main cec0078b @ 2026-12-01T15:37:57Z`（90 秒检查点，已 push） |
| 2 | `fbb911e` | `test(vault-failfix2): red-first repro … (3/3 red)`（复现测试，**先红**，已 push） |
| 3 | `b3c75bb` | `fix(vault): V12b visible write-failure degrade + V13 keep api key out of DOM value attr`（src 修复，已 push） |

本报告 commit 为第 4 个（见末行 `git ls-remote` 实测）。

## 1. 两个 FAIL 的判定定义（逐字摘录，不凭印象）

来源：1626 验证报告 = 分支 `oa-vault-verify-20261201` 上的 `reports/oa-vault-verify-20261201.md`
（本 lane 以 `git fetch --filter=tree:0 --depth 1 origin oa-vault-verify-20261201` 取到，`git show FETCH_HEAD:reports/oa-vault-verify-20261201.md`，**未凭记忆改写**）。

### 1.1 FAIL-1 = `V12b`（该报告第 55 行，`§2 逐项结论表`）

> `| V12b | **写失败"降级"在 UI 可见** | **FAIL** —— 静默吞掉，用户无任何提示（见 §4.2） | E10 |`

`§4.2`（第 131–143 行）原文要点：

> 契约要求"不得静默降级"，落地实现是**写盘前 `payloadCarriesSecret` 命中即放弃写入**（fail-closed）—— 这一条我未能在 UI 触发（正常路径不会命中）。但**存储层失败**（配额/私密模式）走的是 `catch {}` 静默：
>
> ```
> Storage.prototype.setItem 抛 QuotaExceededError
> → window.__thrown = 1（写盘确实尝试过并失败）
> → localStorage 仍是旧 baseUrl（本次设置没存下去）
> → Gateway base URL 输入框显示新值（内存态），应用存活、无报错
> → /QuotaExceeded|写入失败|保存失败|StorageError|无法保存/.test(innerText) = false
> ```
>
> **fail-open 目的达成**（不阻断回合），但"降级"对用户完全不可见：用户以为设置已保存，刷新后丢失且无任何提示。判定：V12a PASS、V12b FAIL。

→ **判定定义（可测形式）**：`setItem` 抛错时，(a) 回合不阻断（V12a 保 PASS），(b) 但页面可见文本必须命中 `/QuotaExceeded|写入失败|保存失败|StorageError|无法保存/`。

### 1.2 FAIL-2 = `V13`（该报告第 56 行，`§2 逐项结论表`）

> `| V13 | 附加项：秘密不进 **DOM 可序列化面**（`outerHTML`） | **FAIL（附加项，不属任务四类硬性面）** —— 见 §4.3 | E11 |`

`§4.3`（第 145–157 行）原文要点：

> ```
> input[aria-label="API key"].hasAttribute("value") = true
> input.getAttribute("value") = "sk-FAKE-VERIFY-W1B-NOT-A-REAL-KEY"
> → document.documentElement.outerHTML 含明文秘密
> ```
>
> 机制归因（不是 W1 写侧代码引入的）：React 受控 input 在 value 非空时会同步 `defaultValue`，而 `defaultValue` 会写 `value` 属性…
> 建议后续切片把 `API key` 输入框改为非受控提交（提交后清空）。

→ **判定定义（可测形式）**：`input[aria-label="API key"]` **不得有 `value` 属性**，`document.documentElement.outerHTML` **不得含明文 key**。

### 1.3 为什么必须重做（1643 失败原因，来自 1674 报告 §3）

1674（`oa-fixverify-20261201 @ a4f4b02`，marker `OA-FIXVERIFY-DONE`）§3.2（第 210、211、214 行）逐字判定：

> | **FAIL-1** `1626 V12b`… | … | `src/providers/settings.ts:199-203` …（返回 `void`，无错误码）| ❌ 未改（逐字相同） |
> | **FAIL-2** `1626 V13`… | … | `src/app/wave3-app.tsx:1020` `value={settings.apiKey}`（…）| ❌ 未改（逐字相同） |
>
> **判定 B1 = FAIL**：这两个 FAIL 在 `859b846c` 上**一条都没修**；该分支只是「改前复现取证」。

本 lane 开工前静态复核，与 1674 一致（测于 `cec0078b`）：

```
$ git grep -n "value={settings.apiKey}" cec0078b -- src
cec0078b:src/app/wave3-app.tsx:1020:                  value={settings.apiKey}
```

`src/providers/settings.ts:199-203`（= `saveSettings` 的 `try { storage?.setItem(...) } catch {}`）原样存在，返回类型 `void`。

## 2. 代码先行：先红后绿

### 2.1 新增复现测试（当前必红）

- `tests/oa_vault_failfix2.test.tsx`（3 条：V12b 单元 + V12b 真 DOM + V13 真 DOM）
- `tests/run_oa_vault_failfix2.sh`（沿用本仓 `run_oa_*` 惯例：全 `src` + 该测试 tsc 到 tmp 后 `node --test`）

commit `fbb911e` 时（未改任何 src）实测红：

```
$ bash tests/run_oa_vault_failfix2.sh
not ok 1 - V12b: saveSettings reports a storage write failure instead of swallowing it
  error: 'saveSettings must return a result object (pre-fix: undefined)'
not ok 2 - V12b: a failing localStorage write surfaces a visible, persistent notice
  error: 'no visible save-failure notice (pre-fix: silently swallowed)'
not ok 3 - V13: the API key never reaches the DOM serializable surface (input[value])
  error: 'input must not carry a value attribute'
# tests 3
# pass 0
# fail 3
$ echo RC=$?   # RC=1
```

原始日志：`reports/oa-vault-failfix2-20261201/red-run.txt`。
（jsdom 未实现 `innerText`，测试用 `textContent` 等价复现 1626 的「页面可见文本」断言，见 §5.4。）

### 2.2 src 修复（两处，均落到代码）

**(1) `src/providers/settings.ts` — 写盘失败不得静默吞掉（V12b）**

`saveSettings` 由 `void` 改为返回结构化结果，三条失败路径各有稳定错误码（`STORAGE_WRITE_FAILED` / `STORAGE_UNAVAILABLE` / `SECRET_BLOCKED`）与**面向用户的文案**（`SETTINGS_SAVE_FAILED_MESSAGE` 含「保存失败」，命中 1626 的可见性正则）；失败文案**不含 key**，且**永不降级为明文写入**：

```ts
// src/providers/settings.ts:189-238（HEAD）
export type SettingsSaveCode = "STORAGE_UNAVAILABLE" | "STORAGE_WRITE_FAILED" | "SECRET_BLOCKED";
export interface SettingsSaveResult { ok: boolean; code?: SettingsSaveCode; message?: string; }
export const SETTINGS_SAVE_FAILED_MESSAGE =
  "保存失败：浏览器本地存储不可写（配额已满或隐私模式）。本次修改仅在当前会话内存中生效，刷新后会丢失。";

export function saveSettings(…): SettingsSaveResult {
  …
  if (payloadCarriesSecret(payload, apiKey)) {
    return { ok: false, code: "SECRET_BLOCKED", message: "保存失败：本地存储载荷含未脱敏的秘密，已拒绝写入。…" };
  }
  if (!storage) return { ok: false, code: "STORAGE_UNAVAILABLE", message: SETTINGS_SAVE_FAILED_MESSAGE };
  try {
    storage.setItem(SETTINGS_KEY, payload);
    return { ok: true };
  } catch {
    return { ok: false, code: "STORAGE_WRITE_FAILED", message: SETTINGS_SAVE_FAILED_MESSAGE };
  }
}
```

**(2) `src/app/wave3-app.tsx` — 失败可见（V12b）+ 明文不进 DOM 属性（V13）**

- `applySettings` 接收结果并置 `settingsSaveError`（后续成功写入即清除），**内存态照旧生效**（V12a fail-open 不破）；
- 通知渲染在**应用根节点**（`data-testid="settings-save-error"`、`role="alert"`、`aria-live="assertive"`），因此**右面板收起时也可见**（不是藏在可折叠 aside 里、也不是会自动消失的 toast）；文案无 key；
- API key 输入框删除 `value={settings.apiKey}`，改为**非受控**（DOM 属性面不再出现 key）。

```tsx
// src/app/wave3-app.tsx:325, 347-352, 769-781, 1043-1050（HEAD）
const [settingsSaveError, setSettingsSaveError] = useState<SettingsSaveResult | null>(null);
…
const saved = saveSettings(next);
setSettingsSaveError(saved.ok ? null : saved);
…
{settingsSaveError ? (
  <div data-testid="settings-save-error" data-code={settingsSaveError.code ?? "STORAGE_WRITE_FAILED"}
       role="alert" aria-live="assertive" style={{ … }}>
    {settingsSaveError.message ?? "保存失败：本次修改未能写入本地存储。"}
  </div>
) : null}
…
<input data-testid="api-key" type="password" autoComplete="off" aria-label="API key"
       onChange={(event) => updateSettings({ apiKey: event.target.value })} … />
```

## 3. 验收实测（逐项贴证据）

| # | 验收项 | 结果 | 证据 |
| --- | --- | --- | --- |
| 1 | 复现测试变绿 | **3/3 pass，RC=0** | `bash tests/run_oa_vault_failfix2.sh` → `# tests 3 / # pass 3 / # fail 0`（`green-run.txt`） |
| 2 | vault 套件全绿且 ≥ 基线 | **12/12、10/10、10/10（= 基线）** | `vault-suites.txt`；基线见 1674 §3.3（同为 12/12、10/10、10/10） |
| 3 | 全量套件不退化 | **314 tests / 314 pass / 0 fail**（基线同套件：314 / 311 / 3） | 见 §3.1 对照表 |
| 4 | typecheck | **`tsc -p tsconfig.app.json` → rc=0**（无输出） | `/tmp/vf2-tsc3.log` 为空，`TSC_EXIT=0` |
| 5 | `git diff --name-only <main>` 含 src 改动 | **含 2 个 src 文件** | 见 §3.2 |
| 6 | 报告 + marker | 本文件，末行 marker | 见文末 |

### 3.1 全量套件对照（同一条命令、同一套测试文件，唯一变量 = src 是否修复）

| 树 | 命令 | tests | pass | fail | 说明 |
| --- | --- | --- | --- | --- | --- |
| **main 源码 + 本 lane 的复现测试**（`git stash push -- src`，实跑后 `stash pop`，`rc=0`） | `OUT=/tmp/oa-full-base3 bash tests/run_oa_wave3_full_suite.sh` | 314 | 311 | **3** | 3 个失败**恰为**新增的 V12b/V13 复现测试；其他 311 全绿 → 基线无其它异常 |
| **修复后（HEAD `b3c75bb`）** | `OUT=/tmp/oa-full-final bash tests/run_oa_wave3_full_suite.sh` | 314 | **314** | **0** | RC=0；无退化、无新增 skip |
| 参考：main 源码（无本 lane 测试） | 同上 | 311 | 311 | 0 | 与上一行相减即本 lane 新增 3 条 |

> 说明：首轮基线曾因本 lane 稀疏检出缺 `worker/ skills/ prompts/` 出现 7 个**环境性**失败（`mcp_proxy_entry`/`worker_proxy`/`skills_loader` 等报「文件不存在」）；补齐稀疏目录后重测得到上表 311/314 这组干净基线，未把环境问题算进代码结论。

### 3.2 diff（`git diff --name-status cec0078b..HEAD`）

```
A	reports/oa-vault-failfix2-20261201/baseline-full-suite-main-src.txt
A	reports/oa-vault-failfix2-20261201/ckpt.txt
A	reports/oa-vault-failfix2-20261201/green-run.txt
A	reports/oa-vault-failfix2-20261201/red-run.txt
A	reports/oa-vault-failfix2-20261201/vault-suites.txt
A	reports/oa-vault-failfix2-20261201.md
M	src/app/wave3-app.tsx
M	src/providers/settings.ts
A	tests/oa_vault_failfix2.test.tsx
A	tests/run_oa_vault_failfix2.sh
```

- **`src/` 非空**：`src/app/wave3-app.tsx`、`src/providers/settings.ts`（这正是 1643 缺的那一块）
- `git diff --stat cec0078b..HEAD -- src` = `src/app/wave3-app.tsx | 31 +-`、`src/providers/settings.ts | 44 +-`

### 3.3 与当前 main（`4ca1a8d`，1676 合入 MCP-B 后）的关系

- `git diff --name-status 4ca1a8d..HEAD -- src tests` 显示本 lane 的 src 改动仍是**同样两处**；其余差异是 main 新增/改名的 MCP-B 文件（`src/mcp/client.ts`、两份 `oa_mcp_auth_b_*` 测试、`public/assets/*` 新 bundle）。
- **无同文件接触**：`git diff --name-status cec0078b..4ca1a8d -- src/providers/settings.ts src/app/wave3-app.tsx` → **空**（1676 未动这两个文件），故合并无文本冲突。
- 未做 `merge-tree` 预演：本 lane 是 `--depth 1` 浅克隆，新 main 与本分支**无共同祖先对象**，`git merge-tree` 报 `refusing to merge unrelated histories`（**如实登记，未伪造预演结果**）。合并动作留给合并 lane。

## 4. 覆盖面与 CANNOT-TELL（不假装验过）

| 面 | 状态 | 说明 |
| --- | --- | --- |
| V12b 判定（页面文本命中可见性正则） | **本 lane 已测（jsdom）** | 真实 `Wave3App` + 覆写 `Storage.prototype.setItem` 抛 `QuotaExceededError`；断言 `data-testid="settings-save-error"` 存在、`role=alert`、文本命中 `/保存失败/`、60ms 后仍在、应用仍挂载、且**不在** `aside.wb-right` 内 |
| V13 判定（`hasAttribute("value")` / `outerHTML` 含 key） | **本 lane 已测（jsdom）** | 先 seed 旧明文载荷 → `loadSettings()` 把 key 迁入 sink（state 里真有 key）→ 断言 `hasAttribute("value") === false`、`outerHTML` 不含 key；再模拟键入，断言 `input.value === KEY`（功能未坏）且属性/HTML 仍干净、localStorage 仍不含 key |
| **真浏览器 / 真配额（chromium + 真 `QuotaExceededError` + 截图）** | **CANNOT-TELL** | 本执行面**无 chromium/agent-browser**，无法跑 1626 的浏览器取证（E10/E11 那种）；上述结论是 jsdom 级等价复现，**不等价于**真浏览器实测。需要浏览器 lane 复测：填 base URL → 触发配额失败 → 看页面文本；填 key → 看 `input[value]` 属性与 `outerHTML` |
| 真浏览器「右面板收起时通知可见」 | **CANNOT-TELL** | 只静态保证通知挂在 `data-testid="wave3-app"` 根节点、不在可折叠 `aside` 内；CSS 层是否被遮挡未在真浏览器验证 |

### 4.1 如实登记的残留风险（不在本次 2 个 FAIL 定义内，未擅自扩面）

1. **`loadSettings()` 旧明文迁移的 `catch {}` 仍是静默的**（`src/providers/settings.ts:174-178`）—— 若「擦除明文」的这次写入失败，`localStorage` 里会继续留着旧明文 key。它不属于 V12b 的「用户可见降级」定义（发生在挂载期、无 UI 通道可挂），本次**未改**，建议单独切片（迁移失败 → 启动横幅或强制 `removeItem` 重试）。
2. **API key 输入框改为非受控后**：DOM `value` 属性面干净，但 `input.value`（IDL 属性，不序列化）在页面存活期间仍持有明文——这与 1626 的判定定义相容（它测的是属性/`outerHTML`）。1626 建议的「提交后清空」需要引入显式「保存」按钮（当前是逐键写入），**未做**；当前清空时机 = reload / 卸载。
3. **程序化清空 key 时输入框不会自动清空**（非受控的固有代价）：全树 grep 无 `updateSettings({ apiKey: "" })` 调用点，故当前无实际路径；若将来引入「清除密钥」按钮，需同时清 DOM。
4. 写盘失败通知是**粘性**的（后续成功写入才清除）——这是刻意的「不得静默」，但也意味着通知可能跨操作停留；非回归项。

## 5. 与 1626 / 1674 的对照表（FAIL 定义 → 修复 → 实测）

| FAIL | 1626 判定（行号） | 1674 复验 | 本次修复 | 本 lane 实测 |
| --- | --- | --- | --- | --- |
| V12b 写失败不可见 | 第 55 行 + §4.2（131–143） | B1 FAIL（第 210、214 行） | `saveSettings` 返回结果 + 根节点 `role=alert` 粘性通知（文案含「保存失败」） | jsdom：`3/3` 绿；全量 `314/314` |
| V13 明文进 `value` 属性 | 第 56 行 + §4.3（145–157） | B1 FAIL（第 211、214 行） | 去掉 `value={settings.apiKey}`，改非受控；key 只留 sink + React state | jsdom：`hasAttribute("value")=false`、`outerHTML` 不含 key |
| （V12a fail-open 不得破） | 第 54 行 PASS | 未变 | 写失败仍应用内存态、不抛、不崩 | 测试断言 app 仍挂载 + sink 仍持有 key |

## 6. 复现命令（只读、可重跑）

```bash
git clone --depth 1 --filter=tree:0 --no-checkout --single-branch \
  --branch oa-vault-failfix2-20261201 https://github.com/stickland1101/one-agent vf2
cd vf2 && git sparse-checkout init --cone && \
  git sparse-checkout set src tests reports public scripts eslint-rules worker skills prompts .github && \
  git checkout oa-vault-failfix2-20261201
ln -sfn <某份已有 node_modules> node_modules   # 依赖版本锁定在 package.json
./node_modules/.bin/tsc -p tsconfig.app.json                      # 期望 rc=0
bash tests/run_oa_vault_failfix2.sh                              # 期望 3/3 pass
bash tests/run_oa_vault_write_contract.sh                        # 期望 12/12
bash tests/run_oa_secret_vault_wiring.sh                         # 期望 10/10
bash tests/run_oa_secret_vault_14c2.sh                           # 期望 10/10
bash tests/run_oa_wave3_full_suite.sh                            # 期望 314/314
```

## 7. 收尾自证

- 只推本分支：`git push origin HEAD:oa-vault-failfix2-20261201`，**未 push main、未合 main**。
- 收尾 `git ls-remote` 实测（本报告 commit 之后重跑一次，见会话回执）：
  `refs/heads/oa-vault-failfix2-20261201` = 本报告所在 commit；`refs/heads/main` = `4ca1a8d92b29b2fe1b9281b821b438175bd0c71c`（未被我改动）。

`OA-VAULT-FAILFIX2-DONE`
