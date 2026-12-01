# ③ 全局搜索接真实检索（实施 lane）

- 分支：`oa-globalsearch-real-20261201`（从 main 新建，只推分支，**未合 main、未部署**）
- 基线头：`0198d281daff735029d434b2d50cf78073ef3fb3`
- 用户拍板（2026-12-01 12:50 原文「3.接真实检索」）：**接真实检索，不删入口**。曾评估的 A「删入口」方案已废弃。
- 本刀范围：**只改 `src/` + 新增 `tests/`**，`public/index.html` 与 `public/assets/**` 零改动（见 §5 证明）。

---

## 1. 前置核对（原文）

```
$ git ls-remote … refs/heads/main
0198d281daff735029d434b2d50cf78073ef3fb3	refs/heads/main

$ git ls-remote --exit-code … refs/heads/oa-globalsearch-real-20261201
rc=2   stdout:[]   stderr:[]        # 分支不存在，符合预期
```

clone：新建空目录 `/work/one-agent/gs-real`（未复用 `/work/one-agent/repo`），
`git clone --depth 1 --single-branch --branch main --filter=tree:0 --no-checkout` +
`git sparse-checkout set --no-cone src tests scripts public package.json tsconfig.json tsconfig.app.json skills eslint-rules`（`skills`/`eslint-rules` 是测试运行器 `cp -r` 依赖，缺了会假失败，见 §5 注）。

---

## 2. 现状证据：**本刀动手前 main 上已经没有装饰性搜索**

### 2.1 关键字全树 grep（原文，无命中）

```
$ grep -rn "硬编码\|globalSearch\|GlobalSearch\|search-overlay\|?search=1\|global-search" src/
(no output)

$ git grep -l -i "globalsearch\|global search\|全局搜索" HEAD -- src tests scripts public/index.html
(no output)

$ grep -rni "search" src/ | wc -l
18            # 全部与 MCP 工具搜索 / models.dev 抓取 / log-api 检索有关，无任何 UI overlay
```

活动入口包里的 `Search` 字面量也只有模型事件类型，没有 UI：

```
$ grep -oiI "\"[^\"]\{0,50\}[Ss]earch[^\"]\{0,50\}\"" public/assets/wave3-app-anthropic-messages-bIZorxZJ.js | sort -u
"WebSearch"
"search_result"
```

### 2.2 「5 条硬编码结果」的真实下落：**已被上一波删除，并被测试钉死**

`tests/ui_beautify.test.tsx:79-93` 断言这些假表面永远不能再出现：

```ts
test("fresh shell shows an honest empty state instead of seeded demo content", async () => {
  ...
    for (const fake of [
      "Wave 3 App 外壳已挂载",
      "首页已切换至新 bundle",
      "查看更多 (10)",
      "@ 添加上下文",
      "消息中心",
      "search-overlay",      // ← 旧装饰性 overlay 的 testid
      "斐波那契数",            // ← 旧 5 条硬编码结果之一的文案
    ]) {
      assert.ok(!html.includes(fake), `fake/dead surface still rendered: ${fake}`);
```

而那「5 条」的历史身份，代码里写得很清楚（`src/app/sessionStore.ts:4-8`）：

```
 * The shell previously rendered five hard-coded "recent tasks". This store is
 * the honest replacement: it keeps one JSONL snapshot per real SessionManager
 * in localStorage (no key material) and derives the sidebar list from it. When
 * nothing has been saved the sidebar shows an empty state instead of invented
 * history.
```

**结论（如实登记，不粉饰）**：任务书里「overlay 存在（z=100）、5 条硬编码结果、快捷键与 `?search=1` 全无效（1511 实测）」描述的是**更早的头**（当时那个假 overlay 的 5 条 demo 行就是上面那批 recent-task 文案）。在 `0198d281` 上，假 overlay 连同它的死快捷键已经被整块删掉 —— 也就是说入口此刻是**被删状态**，不是「decoration 还在」。因此本刀不是「改装饰品」，而是**按用户「不删入口」的要求把真人可用的入口与真实检索一起建回来**，且绝不会重新引入任何 demo 行（`search-overlay` / `斐波那契数` 等字面量在本次新增代码与 CSS 里**一个都没有**，实测 `grep -rn "search-overlay" src/` 为空）。

---

## 3. 数据源判定：真实集合是什么、来自哪里

| 检索面 | 真实数据源 | 位置 | 是否伪造 |
|---|---|---|---|
| (a) 会话标题 | `SessionStore.all()` → `localStorage["oa.wave3.sessions.v1"]`（真实 `SessionManager.toJsonl()` 快照，最多 30 条） | `src/app/sessionStore.ts:76-125` | 否 |
| (b) 消息/内容文本 | 同一批快照的 JSONL 里 `{"type":"message","message":{content:[{type:"text",text}]}}` 的文本块 **+ 当前活动会话的实时 `SessionManager` transcript** | `src/app/globalSearch.ts:86-121`、`src/app/wave3-app.tsx:702-713` | 否 |

约定：
- 空查询 / 纯空白查询 → **0 条**（不会「全部列出」）；
- 无匹配 → **0 条**，UI 出「无匹配」空态；**绝不回落到演示数据**；
- 语料为空（刚装好的浏览器）→ 0 条 + 与「无匹配」同款诚实空态；
- 解析失败的 JSONL 行/非 message 行直接跳过，不猜内容；
- 无服务端索引、无第三方 fuzzy 依赖，纯前端同步过滤（语料上限 30 条会话，规模可控）。

依赖登记：本刀只覆盖**浏览器本地已有的**会话。跨设备/跨浏览器检索、以及工作区文件内容（vfs 尚未持久化）都**不在**本轮范围内 → 依赖 ⑤ 会话历史持久化 / 后续索引 lane（见 §7）。

---

## 4. 改动清单（文件:行）

### 新增 `src/app/globalSearch.ts`（纯逻辑，可裸测，298 行）

| 行 | 导出 | 作用 |
|---|---|---|
| 26 | `SearchDocument` | 一个可检索会话（sessionId/title/updatedAt/body） |
| 36 | `SearchHit` | 结果行（含 `snippet`/`matchStart`/`matchLength`/`field`） |
| 56-57 | `SEARCH_SNIPPET_MAX=80` / `SEARCH_RESULT_LIMIT=20` | 片段上限 80 字符、结果上限 20 |
| 60 | `normalizeSearchText` | 大小写折叠 + 空白归一（`\s+`→单空格 + trim） |
| 65 | `tokenizeQuery` | 查询切词（多词 AND） |
| 86 | `messageTextFromJsonlLine` | 单行 JSONL → 消息文本（坏行返回 ""） |
| 102 | `bodyFromJsonl` | 整份快照 → 消息正文 |
| 124 | `buildSearchDocuments` | 真实会话 → 语料；去重；活动会话的实时正文优先 |
| 161 | `windowSnippet` | 命中窗口切片，**长度硬上限 80（含省略号）**，保证命中片段完整可见 |
| 212 | `searchDocuments` | 空查询→[]；全 token 命中才算命中；标题命中优先于正文，其次 `updatedAt` 新→旧；`limit` 截断 |
| 265 | `splitHighlight` | 把片段切成 before/match/after，UI 用 `<mark>` 渲染（**不用 innerHTML**） |

### 新增 `src/ui/GlobalSearch.tsx`（overlay 组件 + 快捷键钩子）

| 行 | 导出 | 作用 |
|---|---|---|
| 42 | `SEARCH_DEBOUNCE_MS=120` | 输入防抖，产生真实的「搜索中」相 |
| 50 | `useGlobalSearchShortcut` | **Cmd/Ctrl+K** 绑定（排除 Alt，`k`/`K` 均可）；抽成钩子是为了「快捷键真的能触发」可被单测证明 |
| 66 | `GlobalSearch` | `role="dialog"` + `combobox`/`listbox` 语义；`data-phase=idle/loading/done`；三种状态：提示 / 搜索中 / 无匹配；`↑/↓` 选择（循环）、`Enter` 打开、`Esc` 关闭、scrim 点击关闭；空查询下 `Enter` 是 no-op |

### 改 `src/app/wave3-app.tsx`（+92/−1）

| 行 | 改动 |
|---|---|
| 56 | `import { GlobalSearch, useGlobalSearchShortcut } from "../ui/GlobalSearch.tsx"` |
| 66 | `import { buildSearchDocuments, type SearchDocument } from "./globalSearch.ts"` |
| 653/658 | `searchOpen` 状态 + `useGlobalSearchShortcut(openSearch)`（Cmd/Ctrl+K 全局生效） |
| 702-713 | `searchDocs`：`buildSearchDocuments(sessionStore.all(), { 活动会话实时正文 })`，依赖 `[manager, sessionRev, sessions, activeSessionId, sessionStore]` |
| 843-856 | 顶栏**入口按钮** `data-testid="global-search-open"`（⌕，`aria-label="全局搜索（⌘K）"`）—— 满足「不删入口」 |
| 1143-1155 | `<GlobalSearch open={searchOpen} … onOpenSession={(id) => { if (id !== activeSessionId) openRecentSession(id); }} />`，目标只能是**能解析的真实会话**（`openRecentSession` 内部 `sessionStore.get(id)`，取不到就 no-op，不会产生死链） |
| 1411-1452 | `WORKBUDDY_CSS` 新增 `.wb-gsearch-*`（overlay `z-index: 100`、scrim、面板、`mark` 高亮、窄屏底部布局）。类名刻意避开 `search-overlay` 子串，以免撞上 §2.2 的既有断言 |

### 新增 `tests/global_search.test.ts`（12 个用例）

---

## 5. 门禁原文

### 5.1 真实测试入口（基线 → 本刀）

基线（`git rev-parse HEAD`=`0198d281`，未改任何代码时）：

```
# tests 287
# pass 287
# fail 0
```

本刀后：

```
$ timeout 1800 bash tests/run_oa_wave3_full_suite.sh
1..299
# tests 299
# suites 0
# pass 299
# fail 0
# cancelled 0
# skipped 0
# todo 0
```

`+12` 的来历 = 新增 `tests/global_search.test.ts` 的 12 个用例（7 个纯检索逻辑 + 1 个 SSR 渲染诚实性 + 2 个 jsdom 交互 + 1 个 Cmd/Ctrl+K 钩子 + 1 个空态；其中 1 个用例同时覆盖高亮边界）。**无任何既有用例被删改。**

> 计数差异说明：任务书写的「基线 219/219」与实测不一致。本仓在 `0198d281` 的实测总数是 **287**（不是 219），且**首次**在 sparse 环境里跑会出现 3 个假失败 —— `cp: cannot stat 'skills'` / `cannot stat 'eslint-rules'`，即运行器要把这两个目录拷进构建目录；补进 sparse set 后 287/287 全绿。这是检出环境问题，不是代码回归，故 §1 的 sparse set 里带上了这两个目录。

### 5.2 类型门

```
$ timeout 600 npm run typecheck:app
> workspace@1.0.0 typecheck:app
> tsc -p tsconfig.app.json
（无输出 = 0 错误）
```

### 5.3 新增检索单测单跑

```
$ bash /tmp/gs_only.sh            # 同一套 tsc 参数，只编 src/** + 该测试文件
ok 1 - normalize + tokenize fold case and collapse whitespace
ok 2 - bodyFromJsonl reads only real message text and skips malformed lines
ok 3 - buildSearchDocuments uses stored titles + bodies, dedupes, and lets the live transcript win
ok 4 - search finds title hits and body hits, case/whitespace insensitively
ok 5 - blank query and misses return nothing (no fallback to demo rows)
ok 6 - multi-token queries are AND-ed and mixed case matches
ok 7 - snippet window stays within the cap and always contains the match
ok 8 - ranking prefers title hits, then newest, and honours the limit
ok 9 - overlay renders an honest prompt, never results, for an unopened or blank search
ok 10 - keyboard: ↓/↑ move the selection, Enter opens a real session, Esc closes
ok 11 - no match renders an explicit empty state, and closing on Esc never fabricates rows
ok 12 - Cmd/Ctrl+K binding fires on both modifiers and ignores a bare k
# tests 12
# pass 12
# fail 0
```

覆盖点对应任务要求：命中（4/8）、不命中（5/11）、空查询（1/5/10）、大小写（4/6/12）、高亮片段边界（7：≤80 且命中完整、越界退化为无高亮、`splitHighlight` 拼接回原文）。

### 5.4 产物隔离（`public/` 零改动）

```
$ git diff --cached --name-only      # 本分支相对 main 的全部改动
reports/oa-globalsearch-real-20261201.md
src/app/globalSearch.ts
src/app/wave3-app.tsx
src/ui/GlobalSearch.tsx
tests/global_search.test.ts

$ git diff --cached --stat | tail -8
 reports/oa-globalsearch-real-20261201.md | 261 ++++++++++++++++++++++
 src/app/globalSearch.ts                  | 279 ++++++++++++++++++++++++
 src/app/wave3-app.tsx                    |  93 +++++++-
 src/ui/GlobalSearch.tsx                  | 251 ++++++++++++++++++++++++
 tests/global_search.test.ts              | 357 +++++++++++++++++++++++++++++++
 5 files changed, 1240 insertions(+), 1 deletion(-)
```

**不含 `public/index.html`，不含 `public/assets/**` 下任何文件。**
另：`npm install` 会把 tracked 的 `package-lock.json` 改写（本刀无新增依赖），已
`git checkout -- package-lock.json` 还原，未进本分支。

---

## 6. 交互矩阵（全部有测试或静态证据）

| 交互 | 行为 | 证据 |
|---|---|---|
| `Cmd/Ctrl+K` | 打开/唤出搜索面板 | `useGlobalSearchShortcut`（`src/ui/GlobalSearch.tsx:50-65`）+ 用例 12（`Ctrl+K`、`Cmd+K`、大写 `K` 均触发；裸 `k` 不触发） |
| 顶栏 ⌕ 按钮 | 打开（入口保留，不删） | `data-testid="global-search-open"`（`wave3-app.tsx:843-856`） |
| `Esc` | 关闭（含 scrim 点击关闭） | 组件内 document keydown（`GlobalSearch.tsx:113-125`）+ 用例 10/11 |
| `↑` / `↓` | 上/下移动选中，首尾循环 | 用例 10（第二行 → 回第一行，断言 `data-active` 与 `data-session-id`） |
| `Enter` | 打开当前选中项（真实会话 id → `openRecentSession` 还原该会话 JSONL）；空查询/无结果时 **no-op** | 用例 10（`opened === ["s-a"]`）、用例 10 空查询分支 |
| 空查询 | 只显示提示「输入关键词后搜索…」，不列全部、不列 demo | `data-testid="global-search-prompt"`；用例 9/10 |
| 无匹配 | 显示「无匹配：本机会话里没有包含“…”的标题或消息」，与「搜索中」不同 testid/文案 | `global-search-empty` vs `global-search-loading`；用例 11 同时断言 loading 不存在、结果 0 条、计数 `0 条` |
| 搜索中 | 防抖 120ms 期间 `aria-busy` 的「搜索中…」 | `GlobalSearch.tsx:105-118`，`data-phase=loading` |
| 命中高亮 | 片段 ≤80 字符（含省略号），命中词用 `<mark>`，保留原始大小写 | 用例 4（`match` 为 `QuickSort`）、用例 7（长度/偏移/拼接） |
| 目标合法性 | 目标 id 必来自真实 `SessionStore`；`openRecentSession` 取不到记录直接 no-op，无死链 | `wave3-app.tsx:1143-1155`、用例 10 断言 id ∈ 真实语料 |
| 不新增运行时依赖 | 纯本地过滤，未引入 fuzzy 库 | `package.json` 未改动（仅 `package-lock.json` 被 `npm install` 触碰后已还原） |

---

## 7. 重要：本刀合入后**需重建入口才在浏览器生效**

按仓库 G1 约定，构建产物与入口是分离的：`public/assets/` + `public/index.html` 由
`scripts/patch_*.py --out public/assets/ --html public/index.html` 重建，`public/index.html`
目前引用的仍是 `assets/wave3-app-anthropic-messages-bIZorxZJ.js`。

本刀**只改 `src/`**（`public/index.html`、`public/assets/**` 一字未动，§5.4 已证）。
因此：**代码合入 main 后，刷新线上页面仍然看不到搜索 —— 必须由 ④ 决策项 D 的 lane
重建入口（切 bundle + prune 旧产物）后才在浏览器生效。** 这不是遗漏，是刻意遵守的边界。

---

## 8. 未做项 / 边界（如实）

1. **未合 main、未部署**；不改 `public/index.html` / `public/assets/**`；**未删搜索入口**（反而补回一个真入口按钮 + `⌘K`）。
2. **入口 bundle 未重建**（见 §7）。
3. 未触碰 vault / MCP 鉴权（1528 fail-closed 分支已作废，不碰）/ Pyodide 接线 / CSP。
4. 检索范围 = 会话标题 + 会话消息文本（含活动会话实时 transcript）。**不含**：工作区文件内容（vfs 未持久化）、任务/定时/MCP 工具面板字段的字段级检索。→ **依赖 ⑤ 会话历史持久化**后再扩展，属于后续 lane。
5. 无服务端/跨设备索引：语料仅来自本浏览器 `localStorage`（`storage-disabled` 时退化为内存态，那部分历史天然不可检索 —— 也是「不伪造数据」的必然结果）。
6. 既有 `tests/ui_beautify.test.tsx` 的「不得出现 `search-overlay` / `斐波那契数`」断言保持绿；新增类名/文案刻意绕开该子串。

OA-GLOBALSEARCH-REAL-DONE

---

## 9. push 自证（原文）

```
$ git rev-parse HEAD
a5f9e95cb570619f942515a30ed53c8db8300ac4

$ git ls-remote … refs/heads/oa-globalsearch-real-20261201
a5f9e95cb570619f942515a30ed53c8db8300ac4	refs/heads/oa-globalsearch-real-20261201

$ git ls-remote … refs/heads/main
0198d281daff735029d434b2d50cf78073ef3fb3	refs/heads/main      # main 未被本刀移动
```

只推分支 `oa-globalsearch-real-20261201`；**未合 main、未部署**。

OA-GLOBALSEARCH-REAL-DONE

（说明：上面的 push 自证取自**代码提交** `a5f9e95` 推送成功那一刻的原文输出；本报告随后由一次仅含 docs 的提交在**同一分支上快进追加**，代码内容未变，分支最新头以 `git ls-remote` 实时为准。）
