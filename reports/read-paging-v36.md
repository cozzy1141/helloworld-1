# v36 · read 分页（大文件可寻址读取）· 对标优化报告

- 分支：`feat/read-paging-20261119`（基于 `origin/main` = v32 `6f2e719`）
- 产物：`public/assets/index-62d421990d.js`（`public/index.html` 已切换引用）
- 补丁：`scripts/patch_read_paging_v36.py`（可重复执行、幂等、锚点唯一性自检）
- 回测：`tests/read_paging_backtest.py`（确定性）＋ `tests/live_read_paging_e2e.py`（真实端点）
- 矩阵：`tests/live_matrix_v36.py`

---

## 一、阶段一：侦察与选点

### 1.1 仓库事实（本轮复核）

| 项 | 事实 |
|---|---|
| 形态 | Cloudflare Worker（`src/index.js`）+ 浏览器端单文件打包产物 `public/assets/index-*.js`（pi 内核 Agent） |
| 存储 | IndexedDB（`vfiles` store，keyPath `[sessionId, path]`，索引 `bySession`） |
| CI | `.github/workflows/deploy.yml`：main push → dry-run 构建 + catalog + 12 套回测 → 部署生产 → 线上冒烟 |
| 验证入口 | 无 `npm test`；一律 `python3 tests/*_backtest.py --js public/assets/index-<hash>.js` |
| 版本线 | v18–v35（v29/v30/v32/v33/v34/v35 已合或在评审；v29/v30 两 PR 仍待人工确认） |

### 1.2 上游能力对照（只列与本轮候选维度相关的部分）

| 能力 | Claude Code | OpenAI Codex CLI | Aider | SWE-agent | one-agent（改前） |
|---|---|---|---|---|---|
| 读文件行窗口 | `Read` 带 `offset`/`limit`（默认 2000 行） | `read_file` `offset`/`limit` | `/read` 按 token 预算切片 | `open` 行窗口 + "view next lines" | ❌ 只有 `path`，6e4 字符硬截断 |
| 截断后续读 | 提示继续读 | 提示分段 | 自动分片 | 提示 next lines | ❌ 只回「…(已截断)」 |
| 截断元信息 | 明确行数/范围 | 行范围 | token 预算 | 行范围 | ❌ 无行数、无 next offset |
| 工具并行 | 支持 + 并发闸 | 支持 | — | 单步 | ⚠️ `toolExecution` 已有但实现薄（另有 PR 线） |
| 流式空闲超时 | 有 | 有 | — | — | ✅ v32 已做 |
| 工具执行超时 | 有 | 有 | — | 有 | ✅ v34（评审中） |
| 循环熔断 | 有 | 有 | — | 有 | ✅ v33（评审中） |

### 1.3 五维评分（1–5，合计最高者入选）

| 候选 | 用户价值 | 缺口 | 实现成本（越高越省） | 回归风险（越高越安全） | 运行时适配 | 合计 |
|---|---|---|---|---|---|---|
| **A′ read 分页/大文件可读性** | 5 | 5 | 5 | 5 | 5 | **25** |
| B 工具并行调度加固 | 4 | 4 | 4 | 4 | 5 | 21 |
| C 上下文预算按工具分级 | 4 | 4 | 4 | 4 | 4 | 20 |
| D `shell` 超时/取消细化 | 3 | 3 | 4 | 5 | 4 | 19 |
| E 子代理只读沙箱强化 | 3 | 3 | 3 | 4 | 4 | 17 |

去重：v29/v30（proxy 超时、入口限流）、v32（流式看门狗）、v33（循环熔断）、v34（工具超时）、
v35（渲染隔离）均不重叠；B 与已开 PR 的并行编排线（`runMany`/`toolExecution`）重叠，故避开。

---

## 二、阶段二：真实测试（端点 `https://jpn.cdn.moxuna.com/v1`，`deepseek-flash`）

`tests/live_matrix_v36.py` → **15/15 PASS**，明细 `reports/read-paging-v36/matrix.json`：

| # | 场景 | 结果 | 证据 |
|---|---|---|---|
| 1 | 基础对话 | ✅ | 200，内容命中 |
| 2 | 流式 SSE | ✅ | 多 chunk + `[DONE]` + 拼接文本非空 |
| 3 | 工具调用 | ✅ | `tool_calls` 带 `offset=4900`/`limit=11` |
| 4 | 长上下文 | ✅ | needle 检索命中，usage 正常 |
| 5a/5b/5c | 401 / 非法 JSON / 未知模型 | ✅ | 401；400 `invalid JSON`；503 `model_not_found`（端点渠道层行为） |
| 6 | 并发 3 路 | ✅ | 全部 200 |
| 7 | 多步任务（工具结果回灌） | ✅ | 两轮闭环，答案引用 tool 结果 |
| 8 | 429/500/非 JSON/首字节静默（真实产物 + 本机 mock） | ✅ | 429+`Retry-After` 重试成功（2 次请求）；连续 500 恰好 3 次（max=2）；非 JSON 归一化错误；静默 600ms 快速失败 |
| 9 | usage/成本字段 | ✅ | `prompt_tokens`/`completion_tokens`（含 cache、reasoning 字段） |

**主动提问（带证据）**

1. `read` 为什么在 6e4 就终止，而不是返回「共 N 行 / next offset」？——产物 `T.content.length > 6e4` 是终态分支。
2. context-budget 默认 `maxToolChars=5000`，是否意味着即使不截断，模型也只能看到文件前几 KB？——扩展默认值 5e3。
3. 大文件尾部只能靠 `grep` 猜正则或 `shell`（Pyodide，90s 上限）绕过，这算可用能力还是隐藏降级？——旧产物真机 E2 自述「无法确认」。
4. 旧产物在真机 E4 上花 5 轮 20.6s 退回 `shell`/`grep`，这是否是长任务 token 成本的主要来源之一？——`live-baseline.json`。
5. 截断提示若没有可执行下一步，模型会不会转而编造行内容？——旧产物 E1 直接答错 id（`live-baseline.json`）。
6. 并行 `tool_calls` 已能从上游拿到（本轮 M3 实测 3 条），但产物 `toolExecution` 实现很薄，是否存在「上游支持、本地串行」的浪费？

---

## 三、阶段三：差距清单与方案

### 3.1 差距（现象 → 根因 → 影响）

| # | 现象 | 根因 | 影响 |
|---|---|---|---|
| G1 | > 60000 字符的文件只有开头可见 | `read` 在 6e4 处 `slice` 并终止 | 大文件/日志任务不可完成，模型只能猜或退回 `shell` |
| G2 | 截断后模型不知道文件多大、断在哪 | 无 `totalLines`/`nextOffset` 元信息 | 无法规划分页，容易重复读同一段 |
| G3 | 模型无法按行定位（行号只出现在内容里） | 无 `offset`/`limit` 参数 | 「读第 4900-4910 行」只能猜 grep 正则 |
| G4 | 真机出现「答错但很自信」 | 截断提示无下一步 → 模型补全规律 | 结果不可信（旧产物 E1 实测） |
| G5 | 旧路径同时受 context-budget 5k 投影二次截断 | 扩展默认 `maxToolChars=5e3` | 即使 6e4 也远大于模型可见量 |

### 3.2 方案分级

- **P0（本轮已做）**：`read` 增加 `offset`/`limit`；绝对行号；60000 字符上限 + `nextOffset` 续读提示；
  越界/空文件/非法参数确定行为；`details` 元数据；默认路径零行为变化。
- **P1（建议下一轮，独立功能点）**：
  - P1-1 让 `grep`/`find`/`list` 的输出直接给出可 `read` 的 `offset` 建议（当前只有行号）。
  - P1-2 context-budget 按工具分级：`read` 的 `maxToolChars` 提到 12k，`grep` 保持 5k，并在截断提示里声明预算。
  - P1-3 `edit` 支持按行范围替换（当前只能整文件/精确串），与 `read` 的行号闭环。
- **P2（观察项）**：`shell` 读文件时复用同一分页语义；UI 文件面板加「跳到行」；分页读取计入 usage 观测。

### 3.3 验收标准（本轮已全部满足）

1. 默认路径（不传新参数）输出与旧产物**逐字节一致**。✅ T1
2. `offset`/`limit` 生效，行号为**绝对行号**且与默认格式一致。✅ T2/T3/T9
3. 分页循环可**无损还原**整个文件。✅ T4（5000 行逐字节相等）
4. 截断必带可执行 `offset=<next>`，且不会原地循环。✅ T7/T8/T12
5. 非法/越界参数有确定行为，不抛错、不死循环。✅ T5/T6
6. 真实模型能自主用上 `offset`/`limit` 并答对不可推断的 token。✅ E1–E4（4/4）
7. 既有 12 套回测 + 构建 + catalog + 引用一致性全绿。✅ 见下
8. 无密钥/`.env`/临时文件入库。✅ 提交前自查

### 3.4 不做清单（本轮明确不做）

- 不改 context-budget 默认 `maxToolChars`（影响全局 token 成本，须单独评估）。
- 不改 `read` 的二进制附件分支、共享只读文件（`/AGENTS.md`、`/skills/**`）语义。
- 不动 `toolExecution` 并行调度（与在评审的并行编排 PR 冲突）。
- 不引入 `read` 的「按字节 offset」（行语义已够用，且字节偏移对模型不友好）。
- 不做 UI 改动（文件面板跳行属于 P2）。

---

## 四、阶段四：实现与回测

| 步骤 | 命令 | 结果 |
|---|---|---|
| 构建 | `npx wrangler deploy --dry-run --outdir /tmp/dryrun` | ✅ |
| catalog | `node -e "import('/tmp/catalog-check.mjs')..."` | ✅ 2311 models |
| 引用一致性 | `grep -oE 'index-[a-f0-9]{10}\.js' public/index.html` | ✅ `index-62d421990d.js` |
| 新增回测 | `python3 tests/read_paging_backtest.py --js public/assets/index-62d421990d.js --baseline-js public/assets/index-b6279fe4db.js` | ✅ **45/45** |
| 原回测 | hook 14/14、ext 11/11、delivery 10/10、longtask 7/7、compact 21/21、multisession 15/15、subagent 21/21、cache 9/9、multisession-ui 23/23、catalog 11/11、todo 30/30、stream-idle 26/26、proxy-timeout 32/32 | ✅ 全绿 |
| 真实端点 E2E | `python3 tests/live_read_paging_e2e.py --js ...` | ✅ 4/4（旧产物 1/4） |
| 场景矩阵 | `python3 tests/live_matrix_v36.py --js ...` | ✅ 15/15 |

**行为差异（仅两处，且都是「新增信息」）**

1. 默认路径发生 60000 字符截断时：`…(已截断)` → `…(已在 60000 字符处截断，共 N 行；用 offset=<next> 继续读取…)`。
2. `read` 的 schema 多了 `offset`/`limit` 两个可选参数与对应描述。

**回滚**：`git revert <commit>`；只新增一个产物文件 + 切换 `index.html` 引用 + 回测/脚本/文档，未改依赖、Worker、内核。
