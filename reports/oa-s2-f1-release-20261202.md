# S2 F1 发布整合 — oa-s2-f1-release-20261202

开工自证: UTC 2026-12-01T20:34:10Z | main 实测头 928a819eac3550ab08e74af12910be301fb5eb6d | 被合分支 oa-session-history-f1fix3-20261202 @ e87951e3419905a5d06f47d0b17456a22dfcc9d3 | 独立复验 1747 @ c95b98f648b4c76faab931fab46b71d895201b73
开工自证提交: `5dc7f3b`（先推 `oa-s2-f1-release-20261202` 再干活）

整合结论: **DONE**（静态 + 单测级自证；真浏览器 smoke 不在本刀，见 G5）

- 合入提交（= 唯一一刀，merge commit，含重建与入口切换）: `f3b5246`
- 父: `5dc7f3b`（开工自证, main 928a819 之上） + `e87951e3`（f1fix3 第 3 轮修复）
- 新入口 bundle: `public/assets/wave3-app-CmBYqbyR.js`
  - sha256 `a9ef9a85a5e346cc4282edc5c8443c72d300b0d8f062984d74cbee7eb301deb2`
  - size 975355 bytes
- `public/index.html:42` → `<script type="module" crossorigin src="/assets/wave3-app-CmBYqbyR.js">`
- 旧入口 `wave3-app-DL4vdb2t.js`（R1/P1 泄漏源）已删除

本轮**未修改任何清洗逻辑**：`src/execution/secret-sink.ts`、`src/execution/secret-redaction.ts`、`src/app/sessionStore.ts`、`src/app/session-history.ts` 与 `e87951e3` 逐字节一致（`git diff --stat origin/f1fix3 HEAD -- <这 4 个文件>` 为空）。这是 1747 的放行路径（合入 + 重建入口），不是第 4 轮清洗修复。

---

## 1. 预检（实测原文）

取树方式（按纪律）: `git clone --depth 1 --filter=tree:0 --no-checkout --single-branch --branch main`
→ `git sparse-checkout init --cone` + `set src tests reports public scripts` → `git checkout main`
→ `git fetch --depth 1 --filter=tree:0 origin oa-session-history-f1fix3-20261202:refs/remotes/origin/f1fix3`
（merge-base 需要共同祖先，之后 `git fetch --deepen 200` 双侧加深；未做全量 clone，未用 `--filter=blob:none`）

### 1.1 `git ls-remote`（头对齐）

```
$ git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main refs/heads/oa-session-history-f1fix3-20261202 refs/heads/oa-f1fix3-verify-20261202
928a819eac3550ab08e74af12910be301fb5eb6d	refs/heads/main
c95b98f648b4c76faab931fab46b71d895201b73	refs/heads/oa-f1fix3-verify-20261202
e87951e3419905a5d06f47d0b17456a22dfcc9d3	refs/heads/oa-session-history-f1fix3-20261202
```

登记值 main `928a819` / f1fix3 `e87951e3` / verify `c95b98f` — **三者全部对齐**，未 PARTIAL。

### 1.2 merge-base 与 diff 面

```
$ git merge-base main origin/f1fix3
cec0078b0256d59985f2261d47767ed67e451db5

main    ahead of base: 17 commits (head 928a819)
f1fix3  ahead of base: 10 commits (head e87951e3)
```

被合侧改动文件（`git diff --name-only cec0078b origin/f1fix3`，44 个）**全部落在** `src/` `public/` `tests/` `reports/`：

- `src/`: `agent/taskStore.ts`、`app/session-history.ts`、`app/sessionStore.ts`、`app/wave3-app.tsx`、`cron/schedules.ts`、`execution/secret-redaction.ts`、`execution/secret-sink.ts`、`ui/Composer.tsx`（= sessionStore + 标题调用点相关面）
- `public/`: `index.html` + 9 个旧构建产物
- `tests/`: `f1fix3_truncation_rotation.test.ts`、`persistence_secret_sinks.test.ts`、`session_history.test.ts`、`run_oa_f1fix3.sh`
- `reports/`: f1fix2/f1fix3 报告与 evidence

越界检查（原文，均为空）：

```
$ git diff --name-only cec0078b origin/f1fix3 | grep -vE '^(src/|public/|tests/|reports/)'
（空）
$ git diff --name-only cec0078b origin/f1fix3 | grep -E '^(worker/|wrangler\.toml|package\.json|package-lock\.json)'
（空）
```

→ diff 面未越界。

### 1.3 `merge-tree` 干跑（预测冲突面）

```
$ git merge-tree --write-tree --name-only main origin/f1fix3   # rc=1
935842c2cb8cdbb79aea79c4678f9de672385d92
public/index.html

Auto-merging public/index.html
CONFLICT (content): Merge conflict in public/index.html
Auto-merging src/app/wave3-app.tsx
```

与预期一致：唯一冲突 = 入口行（`public/index.html`），`src/app/wave3-app.tsx`（main 侧 vault 改动 × f1fix3 侧 session-history 改动）可自动合并；`public/assets/` 双侧新增文件名不同，不产生冲突。

**处置**：不选边保留旧 bundle —— 冲突解决时先落一个显式占位（`<!-- S2-F1-RELEASE placeholder -->` + main 旧入口行），跑完 `build:wave3` 后整行替换为新哈希入口。

---

## 2. 构建

脚本名先读后跑（`package.json` scripts，本刀未改动该文件）：

```
"build:wave3": "vite build --config vite.config.ts"
"typecheck:app": "tsc -p tsconfig.app.json"
```

执行：

```
$ npm ci --no-audit --no-fund          # rc=0, 275 packages
$ npm run build:wave3                  # rc=0, ✓ built in 2m 25s
```

产物（入口 + 首层 chunks，`sha256sum public/assets/wave3-app-*.js`）：

```
a9ef9a85a5e346cc4282edc5c8443c72d300b0d8f062984d74cbee7eb301deb2  wave3-app-CmBYqbyR.js   (entry, 975355 B)
873783a93442d2ebff34857cf0ef460fe52dc968e6ab74cafbda5785f1b07f79  wave3-app-client-TztknZZ0.js
a148b717b809ec0ea47df6af6aef9c12f3417b75abcc80bcc0663c0d89f592ee  wave3-app-google-generative-ai-B2ESOUZm.js
515c23bcf50e4f31d005af9e1b10cd9e0ccac4370955d316a8d19d479704467e  wave3-app-anthropic-messages-1gjTSfW9.js
2f9b3ed5b6d8deec00a32ced8236ac9091b4df7833f8d786b4936d5473e92911  wave3-app-openai-completions-D_rNK9_y.js
008247a0629a57f017151309173f8ce01216c7b2a3196b547c1812d8cf3205c7  wave3-app-openai-responses-BGMhTyE_.js
c40ae34dcfe998e8345a59882b808d23c32e4da8e6e9afcedb05e06604d067da  wave3-app-transform-messages-D3-bYOvF.js
6e259176017aa4a6f206e4828bbff8279fd1974a206df786c85a53bb57aea5d6  wave3-app-github-copilot-headers-O2UCCgXK.js
ced93ae37171b7481445a08ea527d33b4f5535b4e7fe2a091b9896079511e0cd  wave3-app-provider-retry-JvubTwf-.js
b84acf3eecaa48358f673276c3e6e178363dd15f418967c472ade3c1c5327f89  wave3-app-typesafe-system-one-CcsLDEWX.js
b67f6dc9152a750f28058b439d21c82194fe7950a1f09647d8f71e4c7d6a791b  wave3-app-openrouter-images-C4OLl9xb.js
1ceda564377d6377af5632f583dc5282e075a1a163da1a3c12086a2ac3dd2862  wave3-app-openai-decisions-Dq1teBgz.js
14c644eb0a596adbec9a73e8e5d449b3ede01ee200baf8579d22279d4ff5f7f3  wave3-app-classifier-shared-C6n6_ifh.js
40bf927c0e39a2592b100bd948f1e5e4f5503a8dc3b229b3298315f8be6a5cf5  wave3-app-node.browser-B5FAT8SR.js
27af2aea740e3062f9f1c00632ce30039fc45a8b0f03414d6a6ec6550b9c2e39  wave3-app-node.browser-ynwJZZRw.js
7480ab4f5e1a03fe8a88e1dd13d782c836afe64f795fb2d15871d84b04922e7c  wave3-app-openrouter-cost-Dn0t07DV.js
8faa62192fa293413035507fcd99e641d311afc41e06b18b3024b0a8d5bc5607  wave3-app-openai-prompt-cache-h_V5PL7P.js
b5693701f50d13c5d22f352b3dca41c312f2aa36bbc0d24df19dfabd34149ccf  wave3-app-sanitize-unicode-cmozpu7l.js
```

## 3. 入口切换与旧 bundle 剪枝

1. `public/index.html` 入口行 → `/assets/wave3-app-CmBYqbyR.js`（单行改动，`<link rel=stylesheet>` / `favicon` / `pi-logger` 未动）。
2. 剪枝判定：从新入口做静态 import 闭包（解析 `"./(file)"` / `"/assets/(file)"` 说明符），保留可达集合；对每个候选逐个 `grep -rlF`（排除 `public/assets`、`node_modules`、`.git`）确认**代码/入口零引用**后删除。
3. 结果：`public/assets` 89 → 61 个文件；`wave3-app-*` 保留 18 个（全部可达），删除 28 个旧产物（含旧入口 `wave3-app-CBEuW9lN.js`、泄漏源 `wave3-app-DL4vdb2t.js` 及 f1fix1/2 各 chunk 旧哈希）。
4. 唯一 grep 命中说明：`wave3-app-CBEuW9lN.js` 命中 `reports/oa-s1-vault-merge-20261202*`（历史 evidence 文本）、`wave3-app-DL4vdb2t.js` 命中 `reports/oa-f1fix2-20261201.md`（历史报告文本）—— **历史报告不改写**，运行时/入口零引用。
5. 非 bundle 静态资源（`pi-logger-*`、`pi-tiktoken.js`、`catalog-data-v3.js`、`index-*.css`、legacy `index-*.js` 等 43 个）**未触碰**（`git diff --name-status main HEAD -- public/assets | grep -v wave3-app-` 为空），属既有面，不在剪枝范围。

---

## 4. 门禁 G1–G5

### G1 新 bundle 含 everSeen + 入口指向有效文件 — PASS

```
$ grep -o 'src="/assets/wave3-app-[^"]*"' public/index.html
src="/assets/wave3-app-CmBYqbyR.js"
$ test -f public/assets/wave3-app-CmBYqbyR.js && echo EXISTS
EXISTS
$ grep -oF everSeen public/assets/wave3-app-CmBYqbyR.js | wc -l
3            # everSeenValues( 方法定义 / typeof everSeenValues!="function" 守卫 / 读取调用
$ sha256sum public/assets/wave3-app-CmBYqbyR.js
a9ef9a85a5e346cc4282edc5c8443c72d300b0d8f062984d74cbee7eb301deb2
```

解析后的 everSeen 现场（原文片段）：

```js
...remember(t){if(!this.seen.has(t))for(this.seen.add(t);this.seen.size>vT;){...}}
everSeenValues(){return Array.from(this.seen)} ... kT(e=cm){if(typeof e.everSeenValues!="function")return[];try{return[...e.everSeenValues()]...}}
```

功能面旁证（同 bundle）：`oa.history.session.v1` × 1、`IndexedDB` × 1、`清空` × 1 → 会话历史持久化 + IDB 后端确实进了发布产物（不是仅有方法名残留）。

“与现场构建产物一致”的口径说明（不夸大）：本 bundle 与 1747 现场产物 `wave3-app-DL4vdb2t.js` **不做字节比对**——本树额外含 main 侧 `928a819` 的 vault/MCP-B 合并面，字节必然不同；一致性体现在**机制**上：verify lane 在 `DL4vdb2t` 上验过同一套 `everSeenValues`/截断残片/轮换重写路径，本刀从含该修复的合并树重新构建，产物内同名机制齐全，且清洗逻辑源码与 `e87951e3` 逐字节一致（§头部）。修正后的真机确认按 G5 交给下一独立复验。

### G2 全量测试新增失败 0 + typecheck rc=0 — PASS

同口径对照（同一脚本 `tests/run_oa_wave3_full_suite.sh`，tree-specific `OUT`，各自 `npm ci` 后的树）：

| 树 | tests | pass | fail | typecheck:app |
|---|---|---|---|---|
| 合入前 main `928a819`（worktree 基线） | 258 | 249 | 9 | rc=0 |
| 合入后 `f3b5246` | 294 | 285 | 9 | rc=0 |

- 新增测试 **36** 个（`session_history.test.ts`、`persistence_secret_sinks.test.ts`、`f1fix3_truncation_rotation.test.ts`），**36/36 全绿**。
- 新增失败 **0**；9 个失败在两侧**同名同文件**（`fetch_lint`、`mcp_proxy_entry`、`oa_mcp_auth_b_failopen_20261201`、`oa_wave2_p10_backtest`、`oa_wave2_p8_backtest`、`oa_wave3_app_backtest`、`worker_proxy` + 2 个 skills 目录用例），为 main 上既有环境性失败，`# fail 9` 基线持平（294−258=36 全为 pass：285−249=36）。
- 新增测试点名（36，全绿）含 F1-V2/V3 的 3 条核心回归：
  `F1-V2 (history backend/mirror/migration)`、`F1-V3 core: remove()/clear() keep the value redactable...`、`F1-V3 (history backend/mirror)`、`ever-seen memory is bounded: FIFO cap keeps the newest 128 values`、`fragment fallback: normal prose is untouched, only >=12-char secret runs are redacted`、`A1/A3 non-regression`、`structural credential shapes are scrubbed even without a whitelist entry` 等。

### G3 已删入口在新 bundle 中不存在 — PASS

`grep -oF <词> public/assets/wave3-app-CmBYqbyR.js | wc -l`：

| 词 | 命中 |
|---|---|
| 邀请 | 0 |
| 专家中心 | 0 |
| 技能 | 0 |
| 连接器 | 0 |
| 资料库 | 0 |
| 斐波那契 | 0 |
| search-overlay | 0 |

仓内 `PLAN.md` 不存在（`ls PLAN.md` → no such file）。

### G4 diff 面白名单 — PASS

```
$ git diff --name-only main HEAD | grep -vE '^(src/|public/|tests/|reports/)'
（空）
$ git diff --name-only main HEAD | grep -E '^(worker/|wrangler\.toml|package\.json|package-lock\.json)'
（空）
$ git diff --stat main HEAD | tail -1
45 files changed, 3030 insertions(+), 113 deletions(-)
```

`src/` 差异仅 f1fix3 既有面 + main 自身既有改动（`git diff --name-only origin/f1fix3 HEAD -- src public/index.html` = `public/index.html`、`src/app/wave3-app.tsx`、`src/mcp/client.ts`、`src/providers/settings.ts`，后两者是 main 侧 928a819 已合入的内容，本刀未改）。构建脚本未改（`package.json`/`wrangler.toml`/`worker/**` 零改动）。

### G5 真浏览器 smoke — 不在本刀（如实声明）

本刀只做**静态 + 单测级**自证：`vite build` 产物检查、静态 import 闭包 + grep 断言、全量单测、`tsc -p tsconfig.app.json`。
**未**启动浏览器、**未**采录 console/network、**未**做真机 as-shipped 复验。R1/P1（旧入口泄漏）在本刀被结构性地消除（入口行指向含 everSeen 的新 bundle、旧 bundle 从仓内删除），其**运行时确认**留给下一轮独立真机复验（建议直接复用 1747 的 5/5 误伤 + V2/V3/A1/A3 断言脚本对新入口 `CmBYqbyR` 重跑）。

---

## 5. 推送与自证

```
$ git push origin HEAD:main
To https://github.com/stickland1101/one-agent.git
   928a819..f3b5246  HEAD -> main
push_rc=0                      # 快进，无 --force

$ git ls-remote https://github.com/stickland1101/one-agent.git refs/heads/main
f3b52464a755fafd5cc2df95e47a33383e08e9d0	refs/heads/main
```

本报告提交（仅 `reports/` 文档变更）为该 main 头的快进后继；其推送后再次 `ls-remote` 复核 `main == 工作分支头 == git rev-parse HEAD`，输出记录于本轮收尾检查点（同一命令、同一 remote，无 force）。

收尾：自有克隆 `s2-f1-release-20261202`（及基线 worktree `s2-f1-release-base`）已 `rm -rf`。

---

## 6. 已知遗留 / 下一轮输入

1. **真机复验缺位（G5）**：新入口 `wave3-app-CmBYqbyR.js` 尚无关浏览器 as-shipped 证据；下一轮请以本 bundle 为唯一入口跑 1747 的 V2/V3/A1/A3 + 误伤 5/5 + console/network 计数。
2. **9 个既有失败**：与 main 928a819 同集同名，属环境性（backtest 需外部工具 / skills 目录用例），非本刀引入，未修。
3. `public/assets` 中 43 个非 wave3-app 静态资源（含 legacy `index-*.js`）为既有面，本刀按范围未剪；如需收敛，另开清理刀并单独 gate。

OA-S2-F1-RELEASE-DONE
