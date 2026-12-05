# one-agent Pi 1.6–1.8 缺口审计报告 (2026-12-04)

- 基线: **main @ fca91a7**（`fca91a717755eb48c870980c75a8048d8bc60c73`，任务冻结口径）
- 基线漂移: main 已前进到 `e47c6e3`；本轮复验 **`src`/`worker` 面仅差 `src/config/prompts.ts`**，结论同样成立（见 §0.3b）
- 审计分支: `audit/oa-pi18-gap-20261204`（本报告唯一写入面）
- 状态: **已完成（终稿）** — 段 0 / 0b / 1 / 2 / 3 / 4+5 均已分块推送
- 结论标记: **OA-PI18-AUDIT-DONE**

> 接力说明：本报告接力自 conv 3141 的未收口骨架（骨架误记基线 `b81e67f`，本版按任务口径更正为 `fca91a7`，并以 ls-remote 实测复核）。第二接力轮因工作区被清理而全程重做门禁、重克隆、重验证（见 §0.3b）。

### 结论速览（TL;DR）

| 项 | 值 |
|---|---|
| 上游变更面 | Pi **1.6.0 / 1.6.1 / 1.7.0 / 1.8.0**（npm `latest=1.8.0`，2026-12-03） |
| one-agent 锁版本 | `pi-agent-core` / `pi-ai` / `pi-codemode` **均 1.6.1**（无 `pi-coding-agent`） |
| 真实缺口 | **P0 × 2**、**P1 × 3**、**P2 × 8** |
| P0 主干 | MCP 协议层：字符串 id 匹配（P0-1）、2026-07-28 无状态修订缺失（P0-2） |
| P1 主干 | 重试分类法停在 1.6.1（P1-1）、子代理用量未入账（P1-2）、1.6.1→1.8.0 升级漂移未评估（P1-3） |
| 已对齐/领先 | 压缩与上下文重建、skill 渐进披露、MCP 网关安全面、全局搜索 |
| 排除项 | 邀请 / 专家中心 / 技能市场 / 连接器目录 / 资料库（用户裁定非功能，grep 零命中） |
| 不得排除 | **全局搜索**、**MCP 注册表**（真实功能，已入场评级） |
| 收口标记 | **OA-PI18-AUDIT-DONE** |

---

## 0. 方法与基线校验（段 0 · 检查点）

### 0.1 凭据与远端（实测，非推断）

| 步骤 | 命令 | 结果 |
|---|---|---|
| 凭据就位 | `cp /work/credstage/.config/git/credentials ~/.config/git/credentials` + `chmod 600` | 文件存在（397 B，0600） |
| 助手 | `git config --global credential.helper store` | 生效 |
| 连通性门禁 | `git ls-remote https://github.com/stickland1101/one-agent.git` | **rc=0**（通过；返回 refs 列表） |
| 远端口径 | 显式 HTTPS URL，**不从租约文件推断** | `https://github.com/stickland1101/one-agent.git` |

ls-remote 实测关键 ref（2026-12-04）：

```
fca91a717755eb48c870980c75a8048d8bc60c73  HEAD (main)
559c56d40da83be12066621602e61626c007168c  refs/heads/audit/oa-pi18-gap-20261204
```

### 0.2 克隆与工作区

```bash
git clone --filter=tree:0 --depth 1 --branch audit/oa-pi18-gap-20261204 \
  https://github.com/stickland1101/one-agent.git repo          # rc=0，HEAD=559c56d
cd repo && git sparse-checkout init --cone \
  && git sparse-checkout set src worker scripts reports skills prompts public eval tests original .
```

### 0.3 基线等价性校验

审计分支头 `559c56d` 与基线 `main @ fca91a7` 的差异（`git fetch --depth 1 origin main:refs/remotes/origin/main` 后实测）：

- `git diff --stat origin/main HEAD -- src worker schema.sql package.json` → **仅 `src/config/prompts.ts`（+4/−3，提示词来源注释/BUNDLE 溯源字段）**；
- 其余差异全部落在构建产物（`public/assets/index-*.js`）与测试/脚本的样板行、`reports/oa-obs-a-fix-20261204.md`（分支未含）。
- **结论**：审计对象（agent 运行时、工具、MCP、provider、会话、压缩、执行后端）在两棵树上等价，故「one-agent 已实现面」的取证在本分支进行即等价于对 `main @ fca91a7` 取证。

### 0.3b 二次接力复验（2026-12-05，工作区重建后）

上一轮的工作区被清理（`/work/one-agent/repo` 不存在），本轮全程重做门禁并重克隆，**不复用任何旧产物**：

| 步骤 | 结果 |
|---|---|
| 凭据 | `cp /work/credstage/.config/git/credentials` → 0600（397 B） |
| `git ls-remote` | **rc=0** |
| 重克隆 | `--filter=tree:0 --depth 1 --branch audit/oa-pi18-gap-20261204` rc=0，HEAD=`e196b0c`（段 2 已包含） |
| sparse-checkout | cone 模式，`src worker scripts reports skills prompts public eval tests original .` |

**基线漂移复验**：本轮 `ls-remote` 实测 `main` 已由冻结基线 `fca91a7` 前进到 **`e47c6e3`**。复验结论——审计面**未受漂移影响**：

```
git diff --stat refs/remotes/origin/main HEAD -- src worker schema.sql package.json
  → src/config/prompts.ts | 7 ++++---   (仅此一个文件)
```

即本报告对 `fca91a7` 的取证结论**同样成立于 main 当前 HEAD `e47c6e3`**。下游 `src`/`worker` 面在两次实测中均未变化。

**关键取证行复核（本轮逐行重读，非沿用上轮记忆）**：

```
src/mcp/client.ts:159      const DEFAULT_PROTOCOL = "2025-06-18";
src/mcp/client.ts:215        private nextId = 1;
src/mcp/client.ts:350          const id = this.nextId++;
src/mcp/client.ts:422          const match = messages.find((message) => message.id === requestId) ??
src/execution/backends.ts:152    exitCode: timedOut || cancelled ? null : exitCode,
src/execution/backends.ts:155-160  truncated: { stdout, stderr, *DroppedBytes }
src/compaction/entries.ts:255     export function getBranchEntries(...)   // 迭代 while，无递归
```

全树计数复核：`2026-07-28` / `subscriptions/listen` / `server/discover` → **0 命中**；`notices.` / `generateImages` / `appendUsage` → **0 命中**。

### 0.4 分段与推送计划

| 段 | 内容 | marker 前置条件 |
|---|---|---|
| 0 | 本检查点（方法/基线/远端） | — |
| 1 | 上游 Pi 1.6/1.7/1.8 变更面（pi.dev changelog + npm 元数据，留 URL） | 段 0 已推 |
| 2 | one-agent 已实现面（证据：文件:行） | 段 1 已推 |
| 3 | 缺口分级 P0/P1/P2 + 排除项裁定 | 段 2 已推 |
| 4 | 来源 URL 总表 + 收口 marker | 全部推完 |

---

## 1. 上游 Pi 1.6/1.7/1.8 变更面

### 1.1 版本时间线（npm registry 实测元数据）

来源：`https://registry.npmjs.org/@earendil-works/pi-coding-agent`、`/pi-agent-core`、`/pi-ai`、`/pi-codemode`（均为**实时抓取**，非记忆）。

| 包 | 1.6.0 | 1.6.1 | 1.7.0 | 1.8.0 | dist-tags |
|---|---|---|---|---|---|
| `@earendil-works/pi-coding-agent` | 2026-11-20T11:09:15Z | 2026-11-25T13:41:09Z | 2026-11-27T16:58:41Z | 2026-12-03T12:40:45Z | `latest=1.8.0`，`legacy-node20=0.74.2` |
| `@earendil-works/pi-agent-core` | 2026-11-20T11:03:02Z | 2026-11-25T13:34:45Z | 2026-11-27T16:53:50Z | 2026-12-03T12:36:23Z | `latest=1.8.0` |
| `@earendil-works/pi-ai` | 2026-11-20T11:05:00Z | 2026-11-25T13:35:52Z | 2026-11-27T16:53:24Z | 2026-12-03T12:35:28Z | `latest=1.8.0` |
| `@earendil-works/pi-codemode` | 2026-11-20T11:04:03Z | 2026-11-25T13:34:27Z | 2026-11-27T16:53:29Z | 2026-12-03T12:34:42Z | `latest=1.8.0` |

其他元数据事实：`pi-coding-agent@1.8.0` 的 `engines.node = ">=22.19.0"`，`bin = { pi }`；直接依赖含 `undici`、`minimatch`、`cross-spawn`、`quickjs-wasi`、`diff`、`jiti`、`yaml`、`highlight.js`（与 1.8.0 「Updated cross-spawn / minimatch」条目互证）。

> **对 one-agent 的直接含义**：one-agent `package.json` 锁的是 `pi-agent-core / pi-ai / pi-codemode @ 1.6.1`（`package.json:19-21`，`package-lock.json:15` 同步）。即：**1.6.1 → 1.8.0 的全部上游 API 面变更尚未进入 one-agent**，`1.6.1` 之上还有两个 minor（1.7.0、1.8.0）。这本身不是缺口（锁版本是合法策略），但意味着下面列出的**上游 breaking changes 在升级时会一次性全部落到 one-agent 头上**，因此必须逐条登记「本仓库是否有对应实现面」。

### 1.2 Pi 1.8.0（2026-12-03）变更面

来源：`https://pi.dev/changelog/releases/1.8.0`（GitHub `https://github.com/earendil-works/pi/releases/tag/v1.8.0`）。

**New Features**

| # | 变更 | 说明 |
|---|---|---|
| 1.8-N1 | **MCP 2026-07-28（无状态修订版）** | 对拒绝 `initialize` 的服务端以 2026-07-28 通信；工具列表变化用 `subscriptions/listen` 跟踪；`mcp.json` 可写 `"protocol": "2026-07-28"` 强制使用。基于 #12479 / #10416 |
| 1.8-N2 | **`mcp.json` JSON Schema** | `"$schema": "https://pi.dev/schemas/mcp.schema.json"` 供编辑器校验/补全（#12563） |
| 1.8-N3 | **`/model` 列出未加载的 llama.cpp 模型** | 从 Hugging Face 缓存与 `--models-dir` 列出，不只预设（#12730） |
| 1.8-N4 | **OpenRouter `POST /images` 图像模型** | codemode 图像生成支持只走 `/images` 的 OpenRouter 图像模型（新 API 名 `openrouter-images`） |
| 1.8-N5 | **`pi.appendUsage()`** | 扩展可登记会话消息未承载的模型用量（如子代理的）；footer 成本与会话统计计入（#12654） |

**Breaking Changes**

| # | 变更 | 影响面 |
|---|---|---|
| 1.8-B1 | `getShellConfig()` 对 Windows Git Bash 返回 `commandTransport: "env"`；命令走新导出 `SHELL_COMMAND_ENV_VAR` 指定的环境变量，追加到 `args` 会报错（#12340） | 仅 spawn shell 的扩展 |
| 1.8-B2 | `SessionManager.open(path)` 不带 `sessionDir` 时，`/new` `/fork` `/clone` 建在会话 cwd 的默认目录而非打开文件所在目录；`usesDefaultSessionDir()` 语义改为「是否给了自定义目录」 | 会话/`--session-dir` 语义 |
| 1.8-B3 | OpenRouter chat-completions 图像 API 由 `openrouter-images` 改名 `openrouter-chat-images`；`openrouter-images` 现指 `POST /images`；1.7.0 存进 model store 的图像模型加载时迁移 | 自定义 `models.json` 的 `"api"` 字段 |

**Added / Changed（与运行时相关）**

| # | 变更 |
|---|---|
| 1.8-A1 | `SessionManager.getCustomSessionDir()`（`--session-dir` / `PI_CODING_AGENT_SESSION_DIR` / `sessionDir` 设置），默认存储返回 `undefined` |
| 1.8-A2 | `models.classify()` / `ctx.modelRegistry.classify()` 新增决策模型：`jev-1.14`、`gemini-decision-1`、`gpt-6-luna-decision`（OpenCode Go/Zen，#12484）、Baseten 的 `bison-1/groundhog-1/elephant-1/mammoth-1/joey-1`（#12712）；Zen 的 `jev-1.13`/`jev-1.13-free` 支持图像 |
| 1.8-C1 | `opencode` 默认模型 `kimi-k2.7-code`（已下线）→ `kimi-k3.1-pro` |
| 1.8-C2 | `cross-spawn` 升 7.1.2（GHSA-ghv9-86vm-4v8m：Windows 经 `cmd.exe` spawn 批处理命令注入）；Windows 上 `command` 内嵌参数的 MCP 配置现在按单条命令转义并失败，参数要放 `args`（#12729） |
| 1.8-C3 | `minimatch` 升 11.0.9（GHSA-cf2h-pxjq-68xw / GHSA-hqmv-qgp3-jx75 / GHSA-c859-jr93-m5j4）；glob 展开超 10 万模式现在报错而非挂死 |

**Fixed（与 one-agent 实现面直接相关的）**

| # | 修复 | 对应机制 |
|---|---|---|
| 1.8-F1 | **MCP 请求 ID 以字符串回显的服务端不再超时**；大型 Streamable HTTP 事件不再阻塞数秒（#12205、#12224） | JSON-RPC id 匹配 |
| 1.8-F2 | 用另一工作目录恢复的会话不再被误判为自定义 `--session-dir`；打开会话不再创建会话目录，首个会话文件写入时才创建 | 会话目录语义 |
| 1.8-F3 | 同一 tick 内两个 `prompt()` 打到空闲会话时第二个不再报 `Agent is already processing a prompt`，改为按 `streamingBehavior` 入队（#12186) | prompt 队列 |
| 1.8-F4 | codemode `models.classify()` / `models.generateImages()` 未传当前 session id | 用量/会话归属 |
| 1.8-F5 | 每个已加载 skill 曾把整份 `SKILL.md` 常驻内存（每个活跃会话一份）（#12649） | skill 加载器 |
| 1.8-F6 | 重试分类补齐：Google `MALFORMED_RESPONSE`、OpenCode Go 请求体超限（应触发压缩而非重试）、Bedrock `Too many tokens` 节流、`upstream_error: upstream SSE stream failed`、`Connection closed.`、Node socket 码 `read ECONNRESET` / `write EPIPE` / `connect ETIMEDOUT` | 重试 taxonomy |
| 1.8-F7 | 会话最后压缩后条目极多（约 12 万+）时构建上下文 `RangeError: Maximum call stack size exceeded`（#12154） | 上下文重建 |
| 1.8-F8 | `bash` 工具截断时新增 `full_output_error` / `fullOutputError`，说明为何未能保存全文；`/tmp` 满、超配额、不可写不再崩溃（#10585） | 工具结构化输出 |
| 1.8-F9 | Esc 中断未开始的批量工具调用时补 `Operation aborted` 结果（#9986） | 工具调用配对 |
| 1.8-F10 | `pi.exec` 对被信号终止的命令报 `128+signal`（如 143/137），不再报 0（#12088） | 执行后端退出码 |
| 1.8-F11 | `/export` HTML 丢失成本值的 `$`；自定义工具输出的链接不再是裸转义码 | 导出/渲染 |

### 1.3 Pi 1.7.0（2026-11-27）变更面

来源：`https://pi.dev/changelog/releases/1.7.0`（`https://github.com/earendil-works/pi/releases/tag/v1.7.0`）。

**New Features**

| # | 变更 | 说明 |
|---|---|---|
| 1.7-N1 | **终端会话恢复（Program Resume Protocol，OSC 7577）** | 兼容终端重启后可原样重开当前 pi 会话（含 profile、工具限制、指令） |
| 1.7-N2 | **codemode 图像生成** | Radius 出图；OpenRouter 图像模型可选宽高比与尺寸 |
| 1.7-N3 | **GitHub Copilot 提示词缓存** | 改变思考等级时在受支持的 Claude 5.x / GPT-6 上保留缓存；Claude 5.x 在工具变更时也保留；支持缓存预热 |

**Breaking Changes**

| # | 变更 |
|---|---|
| 1.7-B1 | **移除安装遥测**：`/api/report-install`、`enableInstallTelemetry` 设置（`SettingsManager.getEnableInstallTelemetry()` / `setEnableInstallTelemetry()`）、`PI_TELEMETRY` 全部删除 |

**Added（关键项）**

| # | 变更 |
|---|---|
| 1.7-A1 | `OSC7577_TOKEN` 存在时，交互模式报告 `pi --session <id>`；pi 从它启动的每个进程环境里移除该 token |
| 1.7-A2 | `codemode models.generateImages()` 第三参数可选 `{ aspectRatio, size }` |
| 1.7-A3 | `--agent-dir <dir>`（`PI_CODING_AGENT_DIR` 的命令行形式）；退出时的 resume 命令与 OSC 7577 上报带上它 |
| 1.7-A4 | OSC 7577 的 resume 命令**重复启动时的限制/资源旗标**（`--tools`、`--no-extensions`、`-e`、`--skill`、`--system-prompt` 等），防止终端以更大权限恢复 |
| 1.7-A5 | Radius 图像生成进入 codemode；Radius 图像与分类器模型进入内置目录与 provider discovery |

**Changed / Fixed（与 one-agent 相关）**

| # | 变更 |
|---|---|
| 1.7-C1 | `cloudflare-workers-ai` / `cloudflare-ai-gateway` 默认模型改 `@cf/zai-org/glm-5.3`（Workers AI 下线 Kimi K2.6/K2.7 Code） |
| 1.7-C2 | `ant-ling` 默认模型 Ring-2.6-1T → `Ling-3.1-flash`；`thinkingFormat: "ant-ling"` 可作 `"deepseek"` 的废弃别名（#11800） |
| 1.7-F1 | `print` / `JSON` / `RPC` 模式不报非法 `models.json`（如 `"contextWindow": "32000"`），只表现为 `Model "..." not found`；`createAgentSessionServices()` 现把它作为 diagnostics 警告返回（#12523） |
| 1.7-F2 | `!!` 命令计入上下文估算（模型看不到），大输出会提前触发压缩（#12513） |
| 1.7-F3 | codemode 图像生成对失败的 OpenRouter 响应报成功；图像与分类器用量现计入 reasoning tokens（#12418 相邻条目） |
| 1.7-F4 | GitHub Copilot openai-completions 模型跨轮丢失 reasoning state（#12418） |

### 1.4 Pi 1.6.1（2026-11-25）变更面

来源：`https://pi.dev/changelog/releases/1.6.1`。

| # | 类别 | 变更 |
|---|---|---|
| 1.6.1-N1 | New | codemode 决策模型：GitHub Copilot `gpt-6-luna-decisions`、Radius 决策模型；`models.classify()` 结果含 `responseId` |
| 1.6.1-B1 | **Breaking** | `showCacheMissNotices` 拆成四个设置：`notices.cacheMisses` / `notices.cacheWarming` / `notices.compactionCosts` / `notices.reasoningDrops`；`SettingsManager.getShowCacheMissNotices()` / `setShowCacheMissNotices()` 删除，改 `getNotices()` / `setNotice()` |
| 1.6.1-A1 | Added | `ctx.ui.select()/confirm()/input()` 新增 `blockedKind`（OSC 7501 程序状态种类：permission / question / login） |
| 1.6.1-A2 | Added | `bash` 工具结构化输出新增 `full_error`/`fullOutputError`（后由 1.8-F8 扩展为 `full_output_error`） |
| 1.6.1-A3 | Added | `responseId` 进入 `models.classify()` 结果 |
| 1.6.1-C1 | Changed | `after_provider_response` 现也在 4xx/5xx 与每次重试时触发（OpenAI/Azure/Anthropic/Google） |
| 1.6.1-F1 | Fixed | 压缩后条目极多（约 12 万+）加载时 `Maximum call stack size exceeded`（#12154） |
| 1.6.1-F2 | Fixed | 多处「临时性 provider 失败未自动重试」：Cloudflare 525、gateway temporarily unavailable、Anthropic `api_error`、OpenRouter 空响应/无输出停止、`finish_reason: "error"`、限速措辞（#12206 等） |
| 1.6.1-F3 | Fixed | 错误码**包含** `request_too_large` 子串（如 `plugin_request_too_large`）被误判为上下文溢出而 compact-and-retry（#12343） |
| 1.6.1-F4 | Fixed | MCP 以字符串回显请求 ID 的服务端超时；大 Streamable HTTP 事件阻塞（#12205） |

### 1.5 Pi 1.6.0（2026-11-20）变更面（1.6.1 的基线，供版本对照）

来源：`https://pi.dev/changelog/releases/1.6.0`。

| # | 类别 | 变更 |
|---|---|---|
| 1.6.0-N1 | New | GPT-6.2 Astra / Sol 进入 `openai`、`azure`、`openai-codex`；Sol 为三者默认 |
| 1.6.0-B1 | **Breaking** | 扩展组件 `render()` 改返回 `readonly string[]`；`Container` 在子节点不变时返回同一缓存数组。原地修改渲染输出（含 `super.render()`）的扩展必须自行复制（#9549） |
| 1.6.0-C1 | Changed | `find` 工具的 path 模式改为**相对搜索目录**（`src/*.ts` 不再匹配 `pkg/src/a.ts`），`**/src/*.ts` 才任意深度；不含 `/` 的模式仍按文件名任意深度匹配（#12066） |
| 1.6.0-C2 | Changed | Qwen Token Plan 改用新网关（`token-plan.maas.qwencloudapi.com` / `token-plan.maas.qianwenaiapi.com`） |
| 1.6.0-F1 | Fixed | 会话替换（`/new`、`/resume`、`/fork`、RPC `switch_session`）时的问题从不显示；新增 `AgentSessionRuntime.takeUnreportedDiagnostics()`（#11264） |
| 1.6.0-F2 | Fixed | Esc 中断批量工具调用后未开始的调用在会话里没有结果（#9986） |
| 1.6.0-F3 | Fixed | `pi.exec` 对被信号终止的命令报 0（#12088） |
| 1.6.0-F4 | Fixed | 工具 schema 含无 `type` 的节点时 OpenAI 400（#12049）；Mistral Large 4 严格工具卡数分钟（#12148） |

---

### 1.6 变更面按能力域归并（供第 2、3 节对照）

把上表按 one-agent 实际拥有的能力域重新分组，得到 10 个可审计的对照轴：

| 轴 | 归并的上游条目 | 上游语义 |
|---|---|---|
| **A. MCP 协议层** | 1.8-N1, 1.8-N2, 1.8-F1, 1.6.1-F4 | 无状态 2026-07-28 修订版、`subscriptions/listen`、`mcp.json` schema、字符串请求 ID、大事件流 |
| **B. 会话与目录** | 1.8-B2, 1.8-A1, 1.8-F2 | `sessionDir` 语义、`getCustomSessionDir()`、懒创建目录 |
| **C. 用量与成本** | 1.8-N5, 1.7-F3, 1.6.1-N1, 1.6.1-A3 | `pi.appendUsage()`、reasoning tokens、`responseId` |
| **D. 提示词/上下文通知** | 1.6.1-B1, 1.6.0 相邻条目 | `notices.*` 四设置、cache miss / warming / compaction cost / reasoning drop |
| **E. 重试与失败分类** | 1.6.1-F2, 1.6.1-F3, 1.8-F6 | 重试 taxonomy、`request_too_large` 误判、overflow vs retry |
| **F. 压缩与上下文重建** | 1.6.1-F1, 1.8-F7, 1.7-F2 | 12 万条目栈溢出、`!!` 不计入估算 |
| **G. 工具与执行** | 1.6.0-C1, 1.8-F8, 1.8-F9, 1.8-F10, 1.6.0-F2/F3, 1.6.0-B1 | `find` 相对模式、`full_output_error`、Esc 配对、`128+signal`、扩展组件 render |
| **H. Skill 加载** | 1.8-F5 | `SKILL.md` 常驻内存 |
| **I. 图像生成 / classify** | 1.8-N4, 1.8-A2, 1.7-N2, 1.7-A2, 1.7-A5 | codemode 出图、`generateImages({aspectRatio,size})`、决策模型 |
| **J. 终端恢复 / 遥测** | 1.7-N1, 1.7-A1/A3/A4, 1.7-B1 | OSC 7577、`--agent-dir`、移除遥测 |

## 2. one-agent 已实现面

### 2.0 取证对象与依赖口径（关键前提）

**one-agent 用的是哪些 Pi 包？**（`package.json:19-21`，`package-lock.json:15` 同步）

```
@earendil-works/pi-agent-core   1.6.1   ← agentLoop / Agent / 工具执行 / abort
@earendil-works/pi-ai           1.6.1   ← provider / retry+overflow 分类器 / Usage / compat
@earendil-works/pi-codemode     1.6.1   ← QuickJS 受限 JS
```

**没有** `@earendil-works/pi-coding-agent`（CLI 主机）。这一条决定了整份审计的分流口径：

> 凡属 `pi-coding-agent` 的**终端/TUI 专属**变更（OSC 7577 终端恢复、`--agent-dir`、`/tree`、`/model`、`/login`、`/export` HTML、keybinding、`getShellConfig()`、Windows 控制台、`--session-dir` 旗标、`/scrape`…）对 one-agent **不适用**（浏览器 SPA + Cloudflare Worker，没有终端）。
> 只有落到 **pi-ai / pi-agent-core / pi-codemode** 的变更，或 one-agent **自己重实现了同等行为**的变更，才是真实缺口。

**版本继承关系**：1.6.0 与 1.6.1 的修复（含 #9986 Esc 配对、#12088 `128+signal`、#12154 栈溢出、#12205 字符串 id）**已在 pinned 1.6.1 里的 pi-agent-core/pi-ai 中**，属“继承已修”；1.7.0 与 1.8.0 的变更**全部不在 1.6.1 里**，属“尚未进入”。这是本报告分级的主轴。

### 2.1 能力域 A — MCP 协议层（**真实功能**，非排除项）

| 已实现 | 证据（file:line） |
|---|---|
| 浏览器侧 Streamable HTTP JSON-RPC 客户端，全程经 Worker 网关（`/api/mcp/<serverId>`），浏览器不知道上游 URL | `src/mcp/client.ts:1-20`；`worker/src/mcp.ts:1-30` |
| `initialize` + `notifications/initialized` 握手，捕获 `Mcp-Session-Id`，协商 `protocolVersion` | `src/mcp/client.ts:256-285`（`initialize()`） |
| 默认协议版本 **`2025-06-18`**，可被构造参数覆盖 | `src/mcp/client.ts:159`（`DEFAULT_PROTOCOL`）；`:81-82` |
| `tools/list` 跟随 `nextCursor`（有界，`MAX_LIST_PAGES`） | `src/mcp/client.ts:288-303` |
| `tools/call`；JSON 或 SSE（`text/event-stream`）两种响应均接受 | `src/mcp/client.ts:420-431` |
| 握手后回写 `Mcp-Session-Id` 与 `mcp-protocol-version` 头 | `src/mcp/client.ts:323`、`:371` |
| Worker 网关：allowlist（数据非代码）、SSRF 拦截（RFC1918/loopback/link-local/metadata）、按会话限流、D1 best-effort 日志、重定向不跟随 | `worker/src/mcp.ts:1-25`；`worker/src/allowlist.ts:1-20` |
| 凭据注入门禁（S5=A）：带上游 `headers` 的条目需网关 token，否则 `401 MCP_AUTH_REQUIRED` 且零上游字节；其余 fail-open | `worker/src/mcp.ts:25-30` |
| 跨域策略：无同源/白名单不输出 `access-control-allow-origin`，异源在配置加载前 `403 CROSS_ORIGIN_DENIED` | `worker/src/mcp.ts:31-39` |
| 客户端注册表：`McpToolRegistry`、只读硬门禁（写工具默认不进模型工具面）、UI 写工具需人工批准 | `src/app/mcp-registry.ts:1-25`、`:440-524` |
| MCP 面板 UI（工具列表/失败状态/服务器配置） | `src/ui/McpToolsPanel.tsx`、`src/ui/McpServerConfig.tsx`；挂载于 `src/app/wave3-app.tsx:1463` |
| 真实 MCP 服务器集成测试夹具（官方 SDK 起服务端） | `tests/fixtures/i4-mcp-server/server.mjs:16-18`；`tests/api-collection/s5-verify-mcp-driver.mjs:20-21` |

**结论**：MCP 注册表/网关/面板是**完整落地的真实功能**（与用户裁定一致）。缺口不在“有没有”，而在**协议修订版与传输健壮性**（见 §3 P0）。

### 2.2 能力域 B — 会话与目录

| 已实现 | 证据 |
|---|---|
| JSONL 会话树：append-only 条目、`parentId` 链、可移动 `leafId`、树导航（revert）、fork 生成 `BranchSummaryEntry` | `src/session/manager.ts:1-25` |
| `SessionManager.inMemory()` 供测试/UI 使用 | `src/session/manager.ts`（同名导出） |
| 浏览器侧会话持久化：localStorage 每会话一份 JSONL 快照，无密钥材料；SSR/禁存储降级为内存 | `src/app/sessionStore.ts:1-12` |
| 分支遍历**用迭代 while 循环**（非递归），并以 `seen` 集防环 | `src/compaction/entries.ts:255-267` |

**差异**：无 `SessionManager.open(path)` / `getCustomSessionDir()` / `usesDefaultSessionDir()` 的磁盘目录语义——one-agent 的会话存储是 localStorage + IDB，不是文件系统目录。1.8-B2/1.8-A1 的**目录语义**在浏览器语境下不存在，但其**可观测结果**（新建/派生会话不串目录）在 one-agent 已由“单会话单 key”天然满足。

### 2.3 能力域 C — 用量与成本

| 已实现 | 证据 |
|---|---|
| 双账本：turn ledger（每次 provider 尝试一条 `turn:<id>:attempt:<n>`）与 condenser ledger（压缩/摘要按 `usage_id` 独立） | `src/providers/metering.ts:1-18` |
| provider 上报的**已计费成本**（`cost.totalFromProvider === true`）覆盖目录估算价 | `src/providers/metering.ts:11-18` |
| Usage 契约：`EMPTY_USAGE` / `addUsage` / `totalFromProvider` | `src/contracts/usage.ts` |

**差异**：无 `pi.appendUsage()` 等价物（one-agent 不宿主 Pi 扩展），因此**子代理用量**是否折入成本页需要单独核实（见 §3 P1）。

### 2.4 能力域 D — 提示词/上下文通知

**未实现**：`src` 全树无 `notices.cacheMisses` / `notices.cacheWarming` / `notices.compactionCosts` / `notices.reasoningDrops` / `showCacheMissNotices`（grep 零命中）。one-agent 的压缩成本/缓存可视化走自己的 UI 层，而非 Pi 的 transcript notice 设置体系。

### 2.5 能力域 E — 重试与失败分类

| 已实现 | 证据 |
|---|---|
| 分类委派给 pi-ai 1.6.1 的官方分类器：`isRetryableAssistantError`（传输/5xx/429 措辞）、`isContextOverflow`（上下文溢出） | `src/providers/fallback.ts:1-25`（import 行 `:22-24`） |
| 失败类：`none \| overflow \| retryable \| fatal \| aborted`；**overflow 不重试**，交给压缩（避免静默换模型改预算） | `src/providers/fallback.ts:26-42` |
| 有序 provider/model fallback，流式事件先缓冲后回放，保证失败尝试的事件不会漏进 agent loop | `src/providers/fallback.ts:14-20` |
| Pi 1.6.1 已把 520/524/525、gateway “temporarily unavailable”、限速措辞视为可重试；配额/计费耗尽视为致命 | `src/providers/fallback.ts:8-13`（注释即口径） |

**差异**：分类器本体在 pi-ai 1.6.1，因此 1.8-F6 新增的可重试项（Google `MALFORMED_RESPONSE`、`upstream_error: upstream SSE stream failed`、Node socket 码 `read ECONNRESET`/`write EPIPE`/`connect ETIMEDOUT`、Bedrock `Too many tokens`）与 1.8“OpenCode Go 请求体超限应触发压缩而非重试”均不在其中（见 §3 P1）。

### 2.6 能力域 F — 压缩与上下文重建

| 已实现 | 证据 |
|---|---|
| 确定性观测掩码（零 LLM 调用，保留 tool-call/tool-result 配对），作为第一层 | `src/compaction/mask.ts:1-15` |
| LLM 摘要压缩（独立开关） | `src/compaction/summarize.ts`（761 行） |
| 触发条件严格对齐 Pi：`contextTokens > contextWindow - reserveTokens`；估算升级为 js-tiktoken `o200k_base` 并与上次 provider 真实 usage 对账 | `src/compaction/shouldCompact.ts:1-16` |
| 摘要替换 `firstKeptEntryId` 之前的历史，保留尾部逐字回放；找不到锚点时回退到上一次压缩之后 | `src/compaction/entries.ts:381-430` |
| 分支/转录重建全部**迭代**实现（无递归） | `src/compaction/entries.ts:255-267`、`:395-425` |

**结论**：1.6.1-F1 / 1.8-F7 的“约 12 万条目 `Maximum call stack size exceeded`”在 one-agent 的实现路径上**结构性不存在**（迭代遍历 + Map 索引），属“已由设计规避”。

### 2.7 能力域 G — 工具与执行

| 已实现 | 证据 |
|---|---|
| 工具→执行后端显式全路由：`shell/bash/node/npm`→WebContainer，`python/py`→Pyodide，`codemode/quickjs`→QuickJS；未知工具/语言返回结构化 `isError` 而非静默成功 | `src/agent/toolRouter.ts:1-20`、`:50-75` |
| 执行结果带 `truncated: { stdout, stderr, stdoutDroppedBytes, stderrDroppedBytes }`（尾部保留 `keepTailUtf8`） | `src/execution/backends.ts:149-166` |
| 超时/取消时 `exitCode: null`（信号语义） | `src/execution/backends.ts:149` |
| 工具失败回灌 `isError` | `src/agent/toolLoop.ts:178-184`、`:347` |
| lint/test 修复闭环（预算内、maxRounds 上限、可分轮恢复） | `src/agent/loop.ts:1-25` |
| 任务族工具（`list_tasks` 等）+ 任务树 UI | `src/tools/taskTools.ts`；`src/agent/task.ts:1-20` |
| 文件工具（read/write/edit/list/grep/find）**不在 `src/`**，属已部署 bundle 谱系（见 `DESIGN_SUBAGENT.md:8-12` 对 bundle 内 `read/list/grep/find/extract` 的逐行取证） | `DESIGN_SUBAGENT.md:8-12` |

**差异**：无 `full_output_error` 原因字段（1.6.1-A2/1.8-F8）；信号退出码用 `null` 而非 `128+signal`（1.8-F10）。

### 2.8 能力域 H — Skill 加载

| 已实现 | 证据 |
|---|---|
| **渐进披露**：工具列表只带 frontmatter 的短描述，完整 `SKILL.md` 正文仅在工具被调用时披露 | `src/skills/loader.ts:1-14` |
| 无 YAML 依赖的自带 frontmatter 解析器；adapter 无关（Node fs / 浏览器 VFS 同源） | `src/skills/loader.ts:1-20` |

**结论**：1.8-F5“每个活跃会话常驻整份 SKILL.md”**已由设计规避**（按需披露，不常驻）。

### 2.9 能力域 I — 图像生成 / classify

**未实现**：`src` 全树无 `models.classify`、`generateImages`、`/images`、决策模型、`responseId` 的任何消费（grep 命中的 `classify` 均为 MCP 错误分类 `classifyMcpError` 或失败分类 `classifyAssistantFailure`，与本域无关）。

### 2.10 能力域 J — 终端恢复 / 遥测 / 补丁类

| 项 | 结论 | 证据 |
|---|---|---|
| OSC 7577 终端恢复（1.7-N1/A1/A3/A4） | **不适用**：无终端 | 浏览器 SPA + Worker |
| 安装遥测移除（1.7-B1） | **不适用**：one-agent 无 `/api/report-install`、无 `PI_TELEMETRY`（grep 零命中） | `src`、`worker` grep |
| `getShellConfig()` / `SHELL_COMMAND_ENV_VAR`（1.8-B1） | **不适用**：不 spawn shell 的扩展宿主 | — |
| `cross-spawn` / `minimatch` CVE（1.8-C2/C3） | **部分适用**：lock 里 `cross-spawn@7.0.6`（由 `@modelcontextprotocol/sdk` 拉入，仅测试夹具用）、`undici@7.30.1`（由 `miniflare` 拉入，仅本地 dev） | `package-lock.json` 实测 |
| 全局搜索（用户裁定真实功能） | **已实现且为真实检索**：仅搜真实存在的会话标题 + JSONL 消息正文 + 活跃会话转录；空查询不返回“全部”，无匹配不回退演示行 | `src/app/globalSearch.ts:1-25`；`tests/global_search.test.ts` |
| 扩展组件 `render()` readonly（1.6.0-B1） | **不适用**：one-agent 不宿主 Pi TUI 扩展 | — |

## 3. 缺口清单 (P0/P1/P2)

分级口径：

- **P0** = 使真实功能对**合规服务端/用户**产生静默失败或挂起，须先修；
- **P1** = 上游 1.7/1.8 的新增能力或修复落在 one-agent **实际使用的路径**上，用户可感知；
- **P2** = 语义/可见性/供应链卫生，或当前产品形态未启用。

每条均标「上游来源」+「one-agent 证据」。

### 3.1 P0

#### P0-1 · MCP JSON-RPC 请求 ID 严格 `===` 匹配，字符串回显服务端不匹配

- **上游来源**：1.6.1-F4 / 1.8-F1「MCP requests to servers that echo request IDs as strings timing out」（#12205、#12224）。
- **证据**：`src/mcp/client.ts:215` `private nextId = 1`（发出的是 **number**）；`:350` `const id = this.nextId++;`；`:422` SSE 匹配用**严格相等** `message.id === requestId`，仅在 `messages.length === 1` 时回退 `messages[0]`。
- **影响**：服务端按 JSON-RPC 规范允许的「字符串回显 id」返回、且该 SSE 响应含多条消息（如进度通知 + 结果）时，匹配失败 → 返回 `undefined` 或挂到超时，工具调用静默失败。这正是上游在 1.6.1 修掉的 bug，而 one-agent 的**自研客户端**仍带着它。
- **建议**：匹配前归一化 `String(message.id) === String(requestId)`；保留单消息回退但只作最后手段。改动约 1 行。
- **验证方式**：起一个 echo-string-id 且回 2 条 SSE 消息的 mock 服务器，断言 `callTool` 拿到结果而非 `undefined`。

#### P0-2 · MCP 仅支持有状态 `initialize` + 2025-06-18，无 2026-07-28 无状态修订

- **上游来源**：1.8-N1 / 1.8-A2「MCP 2026-07-28，无状态修订；拒绝 `initialize` 的服务端以 2026-07-28 通信；工具列表变化用 `subscriptions/listen` 跟踪」。
- **证据**：`src/mcp/client.ts:159` `DEFAULT_PROTOCOL = "2025-06-18"`；`:256-285` `initialize()` 是硬前置；`:288` `listTools()` 首行 `await this.ensureInitialized()` → **无条件先握手**；全树 `2026-07-28` / `subscriptions/listen` / `server/discover` 均 **0 命中**（本轮实测）。
- **影响**：**拒绝 `initialize` 的无状态 MCP 服务器完全无法接入**，MCP 注册表（用户裁定的真实功能）对新一代服务器失效。对仍支持 2025-06-18 的服务器无影响。
- **升级触发条件**：白名单出现任一「仅支持 2026-07-28」的服务器时，立即升为阻断级。
- **建议**：按上游策略——先 `initialize`，被拒则回退 `2026-07-28` + `server/discover`；配置支持 `protocol: "2026-07-28"`；用 `subscriptions/listen` 跟踪工具变更。可与 P0-1 同批实现。

### 3.2 P1

#### P1-1 · 重试/溢出分类法冻结在 pi-ai 1.6.1，缺 1.7/1.8 新增项

- **上游来源**：1.8-F6（Google `MALFORMED_RESPONSE`；OpenCode Go 请求体超限应触发压缩而非重试；Bedrock `Too many tokens` 节流；`upstream_error: upstream SSE stream failed`；`Connection closed.`；Node socket 码 `read ECONNRESET` / `write EPIPE` / `connect ETIMEDOUT`）。
- **证据**：`src/providers/fallback.ts:22-24` 直接 import pi-ai 的 `isRetryableAssistantError` / `isContextOverflow`；依赖锁定 `pi-ai@1.6.1`（`package.json:20`）。
- **影响**：上述临时性失败在 one-agent 里会被判为 `fatal` 直接抛给用户；OpenCode Go 请求体超限会被重试而不是触发压缩，形成用户可见的报错循环。
- **建议**：升级 `pi-ai` 至 1.8.0（注意 BREAKING：`openrouter-images`→`openrouter-chat-images`，对未接入出图的 one-agent 无影响）；或在 `fallback.ts` 补一层本地分类兜底。

#### P1-2 · 子代理用量未折入成本/会话统计（`pi.appendUsage()` 等价能力缺失）

- **上游来源**：1.8-N5「`pi.appendUsage()` 让扩展登记会话消息未承载的模型用量（如子代理的），footer 成本与会话统计计入」（#12654）。
- **证据**：`src/providers/metering.ts:1-18` 只有 turn ledger 与 condenser ledger，**无子代理账本/聚合**；`src` 全树 `appendUsage` **0 命中**；子代理在已部署 bundle 谱系里以**独立内核 + 独立 messages** 运行（`DESIGN_SUBAGENT.md:8-12`：`__piSubRun`「在独立 Um 内核 + 独立 messages 里跑子任务」）。
- **影响**：每次委派子代理的真实 token/成本**大概率不计入**用户看到的成本页（子代理上下文与主会话隔离）。
- **不确定性（诚实标注）**：bundle 是否另有汇总路径未在 `src` 取证；需在 bundle 侧以一次带子代理的会话核对成本增量后再定级。若确认漏计则维持 P1，若已汇总则关闭。
- **建议**：为子代理执行加 usage 回调，把其 `Usage` 以 `subagent:<id>` 键并入同一账本，主会话 footer 汇总时计入。

#### P1-3 · 升级路径本身：1.6.1 → 1.8.0 的 pi-ai / pi-agent-core API 漂移未评估

- **上游来源**：1.8-B1/B2/B3、1.6.0-B1（均为 BREAKING）。
- **证据**：`package.json:19-21` 三点锁定 1.6.1；`src/agent/agent.ts:1-5` 明确「deliberately does NOT use `AgentHarness`（1.6.1 不存在）」——代码是按 1.6.1 的具体 API 面写的。
- **影响**：直接升 1.8.0 时 `agent.ts` / `turn.ts` / `fallback.ts` 的 import 面与类型可能断裂；这是 P0-1/P0-2/P1-1 修复的**前置成本**。
- **建议**：先在分支跑「仅升 pi-* 到 1.8.0」的 `npm run typecheck:app` + 现有 TS 测试，产出断裂清单，再决定逐项迁移或本地兜底。

### 3.3 P2

| ID | 缺口 | 上游来源 | one-agent 证据 | 影响 / 建议 |
|---|---|---|---|---|
| P2-1 | 工具输出截断无 `full_output_error` 原因字段 | 1.6.1-A2 / 1.8-F8 | `src/execution/backends.ts:155-160` 仅有 `stdout/stderr` 布尔与 `*DroppedBytes` | 浏览器后端不落临时文件，「无法保存全文的原因」语义不同；建议补 `truncated.reason`（`cap`/`backend`/`quota`），模型可据此判断 |
| P2-2 | 被信号终止的命令退出码为 `null` 而非 `128+signal` | 1.8-F10 / 1.6.0-F3 | `src/execution/backends.ts:152` `exitCode: timedOut \|\| cancelled ? null : exitCode` | 模型无法区分 SIGTERM(143)/SIGKILL(137)/超时；建议超时→`124`、取消→`130`、信号→`128+n` |
| P2-3 | `find` 路径模式是否已改为相对搜索目录 | 1.6.0-C1（#12066） | 文件工具不在 `src/`，在 bundle 谱系（`DESIGN_SUBAGENT.md:8-12` 列 `find`） | 需在 bundle 侧验证 `src/*.ts` 是否不再匹配 `pkg/src/a.ts`；未对齐则补回归用例 |
| P2-4 | MCP 配置无 `$schema` 校验 | 1.8-N2（#12563） | one-agent 用 localStorage `McpServerConfigStore`（`src/mcp/serverConfig.ts`），非 `mcp.json` 文件 | 配置 UI 易写错协议字段；建议在 `McpServerConfig.tsx` 加字段级校验（等价于 schema 作用），无需引入 mcp.json |
| P2-5 | codemode 图像生成 / 决策模型 `classify()` / `responseId` 未接入 | 1.8-N4、1.8-A2、1.7-N2、1.7-A2、1.7-A5、1.6.1-N1/N3 | `src` 全树 `generateImages` / `models.classify` / `responseId` **0 命中**（`classify` 命中项均为 MCP/失败分类，无关） | 当前产品未用出图/分类，不影响现有功能；若路线图要「出图/低成本分类」则升 P1 |
| P2-6 | 无 `notices.cacheMisses/cacheWarming/compactionCosts/reasoningDrops` 可见性 | 1.6.1-B1 | `src` 全树 grep **0 命中** | 用户看不到缓存未命中/推理被丢弃/压缩花费；建议在成本或诊断面板加同义提示（不必照搬 Pi 的四设置拆分） |
| P2-7 | `cross-spawn@7.0.6`（<7.1.2）、`undici@7.30.1` 命中上游披露的 CVE | 1.8-C2（GHSA-ghv9-86vm-4v8m）、1.8-C3、1.6.0 undici 六条 | `package-lock.json` 实测：`node_modules/cross-spawn 7.0.6`（由 `@modelcontextprotocol/sdk` 拉入）、`node_modules/undici 7.30.1`（由 `miniflare` 拉入） | **均为 dev/test 依赖**（MCP 夹具、wrangler dev），不进入浏览器产物与 Worker 运行时；仍建议抬到 7.1.2 / 8.12.4+ 以清供应链告警 |
| P2-8 | MCP 工具列表变更无 `subscriptions/listen` 订阅 | 1.8-N1（子项） | `src/mcp/client.ts:288-303` 仅在 `listTools()` 时拉取 | 已由 P0-2 协议层覆盖；单列以免遗漏「服务器热更新工具后客户端不刷新」 |

### 3.4 明确**不构成缺口**的项（已由设计规避 / 已由 1.6.1 继承修复 / 架构不适用）

| 项 | 上游来源 | 理由（证据） |
|---|---|---|
| 12 万条目栈溢出 `Maximum call stack size exceeded` | 1.6.1-F1 / 1.8-F7 | one-agent 分支遍历与转录重建均**迭代**（`src/compaction/entries.ts:255-267`、`:395-425`），结构性无递归深栈 |
| 每个会话常驻整份 `SKILL.md` | 1.8-F5 | 渐进披露：正文仅在工具调用时披露（`src/skills/loader.ts:1-14`） |
| Esc 中断批量工具调用缺结果 | 1.6.0-F2 / 1.8-F9 | 由 pi-agent-core 1.6.1 继承（1.6.0 已修）；one-agent 走 `agentLoop` + `AbortController`（`src/agent/queues.ts:272-294`、`src/agent/toolLoop.ts:206`） |
| 1.6.0 / 1.6.1 的重试与 overflow 修复 | 1.6.1-F2/F3 | 已含于 pinned `pi-ai@1.6.1` |
| 会话串目录 / `--session-dir` 误判 | 1.8-B2 / 1.8-F2 / 1.8-A1 | 浏览器端为单会话单 key（`src/app/sessionStore.ts`），无文件系统目录语义 |
| `!!` 命令计入上下文估算 | 1.7-F2 | one-agent 无 Pi 的 `!`/`!!` 终端命令面 |
| 扩展组件 `render()` readonly | 1.6.0-B1 | 不宿主 Pi TUI 扩展 |
| 安装遥测移除 | 1.7-B1 | one-agent 无 `/api/report-install`、无 `PI_TELEMETRY`（grep 0 命中），已与上游同向 |

### 3.5 缺口计数与总体判断

| 级别 | 数量 | 条目 |
|---|---|---|
| **P0** | 2 | P0-1（MCP 字符串 id 匹配）、P0-2（MCP 2026-07-28 无状态修订） |
| **P1** | 3 | P1-1（重试分类法）、P1-2（子代理用量）、P1-3（升级漂移评估） |
| **P2** | 8 | P2-1 … P2-8 |

**总体判断**：one-agent 在**压缩/上下文重建、skill 加载、MCP 网关安全面（allowlist/SSRF/鉴权门禁/限流/跨域）、全局搜索**上已对齐或领先于 Pi 同期能力；真实缺口高度集中在 **MCP 协议修订版与传输健壮性（2 项 P0）**，其次是 **依赖版本落后带来的重试语义与用量统计（P1）**。P2 多为可见性与语义细节，不阻塞。

**建议执行顺序**：P0-1（1 行）→ P0-2（协议回退）→ P1-3（升级可行性）→ P1-1（随升级或本地兜底）→ P1-2（子代理记账，先核实）→ P2 批量清理。

## 4. 排除项

### 4.1 用户已裁定「非功能」的入口（不纳入缺口）

用户裁定：**邀请 / 专家中心 / 技能市场 / 连接器目录 / 资料库** 为非功能入口，审计中一律排除。

**本轮实测排除证据**（`src` + `worker` 全树 grep，工作区重建后重跑）：

```
邀请      → hits=0
专家中心  → hits=0
技能市场  → hits=0
连接器    → hits=0
资料库    → hits=0
```

与仓库既有审计一致：`reports/oa-57a-relink-s1s2-20261202.md:118`「已删入口零命中：邀请 / 专家中心 / 技能 / 连接器 / 资料库在 `src/**` 各 0」；`:198` 的 R8 判定「邀请/专家中心/技能/连接器/资料库不存在；MCP 注册表/面板在场；全局搜索为真功能（⌘K）」。

> **注（口径边界）**：`技能` 作为**技能市场入口**排除；但 `skills/` 的**加载器运行时能力**（`src/skills/loader.ts`）是真实能力，已在 §2.8 取证，**不在排除之列**。同理 `连接器` 作为目录入口排除，但 MCP 服务器接入能力（`src/mcp/*`、`worker/src/mcp.ts`）是真实功能，见 §2.1。

### 4.2 用户已明示「是真实功能」的两项（**不得**计入排除）

| 功能 | 状态 | 证据（本轮实测） |
|---|---|---|
| **全局搜索** | 真实本地检索，非占位 | `src/app/globalSearch.ts`（10,140 B）、`tests/global_search.test.ts`（15,268 B）、`reports/oa-globalsearch-real-20261201.md` |
| **MCP 注册表** | 真实功能（Worker 网关 + 客户端注册表 + 面板 UI） | `src/app/mcp-registry.ts`（19,295 B）、`worker/src/mcp.ts`、`src/ui/McpToolsPanel.tsx`、`src/app/wave3-app.tsx:1463` |

这两项在 §3 中**按真实功能参与缺口评级**（MCP 注册表直接对应 2 项 P0，见 P0-1/P0-2）。

### 4.3 架构性不适用（不是缺口，是宿主形态不同）

one-agent = 浏览器 SPA + Cloudflare Worker，**不是终端 CLI**（`package.json` 中无 `pi-coding-agent`，仅用 `pi-agent-core` / `pi-ai` / `pi-codemode`）。因此以下 `pi-coding-agent` 终端专属面不适用：OSC 7577 终端恢复、`--agent-dir`、`getShellConfig()` / `SHELL_COMMAND_ENV_VAR`、Windows 控制台与 keybinding、`/tree` `/model` `/login` `/export` HTML、`--session-dir` 旗标、安装遥测。逐条理由见 §2.10 与 §3.4。

## 5. 证据与来源 URL

### 5.1 上游来源（本轮实时抓取，非记忆）

| 内容 | URL | 本轮实测 |
|---|---|---|
| Pi Changelog 总页 | `https://pi.dev/changelog` | HTTP 200，149,299 B |
| Pi 1.8.0 发布说明 | `https://pi.dev/changelog/releases/1.8.0` | HTTP 200，44,682 B |
| Pi 1.7.0 发布说明 | `https://pi.dev/changelog/releases/1.7.0` | HTTP 200，33,727 B |
| Pi 1.6.1 发布说明 | `https://pi.dev/changelog/releases/1.6.1` | HTTP 200，42,234 B |
| Pi 1.6.0 发布说明 | `https://pi.dev/changelog/releases/1.6.0` | HTTP 200，47,209 B |
| npm `@earendil-works/pi-coding-agent` | `https://registry.npmjs.org/@earendil-works/pi-coding-agent` | HTTP 200，`latest=1.8.0`，`1.8.0` 发布 2026-12-03 |
| npm `@earendil-works/pi-agent-core` | `https://registry.npmjs.org/@earendil-works/pi-agent-core` | HTTP 200，`latest=1.8.0` |
| npm `@earendil-works/pi-ai` | `https://registry.npmjs.org/@earendil-works/pi-ai` | HTTP 200，`latest=1.8.0` |
| npm `@earendil-works/pi-codemode` | `https://registry.npmjs.org/@earendil-works/pi-codemode` | HTTP 200，`latest=1.8.0` |
| GitHub Release 1.8.0 | `https://github.com/earendil-works/pi/releases/tag/v1.8.0` | changelog 页面引用 |
| MCP 协议版本文档 | `https://docs.pi.dev/latest/mcp#protocol-versions` | changelog 引用（1.8-N1） |
| `pi.appendUsage()` 文档 | `https://docs.pi.dev/latest/extensions#piappendusagerecord` | changelog 引用（1.8-N5） |
| codemode 出图文档 | `https://docs.pi.dev/latest/codemode#generate-images` | changelog 引用（1.7-N2 / 1.8-N4） |
| Terminal 会话恢复 | `https://docs.pi.dev/latest/terminal-setup#program-resume` | changelog 引用（1.7-N1，本仓库不适用） |

### 5.2 one-agent 侧取证索引（file:line）

均在本分支 `audit/oa-pi18-gap-20261204`，且已验与 `main @ fca91a7`（及当前 `main @ e47c6e3`）的 `src`/`worker` 面等价。

| 能力域 | 证据 |
|---|---|
| 依赖锁版本 | `package.json:19-21`、`package-lock.json:15` |
| MCP 客户端 | `src/mcp/client.ts:159`、`:215`、`:256-285`、`:288-303`、`:350`、`:420-431`；跨域/会话头 `:323`、`:371` |
| MCP 网关 | `worker/src/mcp.ts:1-39`、`worker/src/allowlist.ts:1-20` |
| MCP 注册表/面板 | `src/app/mcp-registry.ts`、`src/ui/McpToolsPanel.tsx`、`src/ui/McpServerConfig.tsx`、`src/app/wave3-app.tsx:1463` |
| 会话管理 | `src/session/manager.ts:1-25`、`src/app/sessionStore.ts:1-12` |
| 压缩/转录 | `src/compaction/entries.ts:255-267`、`:381-430`、`src/compaction/shouldCompact.ts:1-16`、`src/compaction/mask.ts:1-15` |
| 用量计量 | `src/providers/metering.ts:1-18`、`src/contracts/usage.ts` |
| 重试/失败分类 | `src/providers/fallback.ts:1-42`（import 行 `:22-24`） |
| 工具路由/执行 | `src/agent/toolRouter.ts:1-20`、`:50-75`、`src/execution/backends.ts:152`、`:155-160`、`src/agent/toolLoop.ts:178-184`、`:347` |
| Skill 加载 | `src/skills/loader.ts:1-20` |
| 全局搜索 | `src/app/globalSearch.ts:1-25`、`tests/global_search.test.ts` |
| agent 内核集成 | `src/agent/agent.ts:1-5`、`src/agent/turn.ts:1-16`、`src/agent/queues.ts:272-294` |
| 子代理（bundle 谱系） | `DESIGN_SUBAGENT.md:8-12` |
| 排除项零命中佐证 | §4.1 本轮 grep；`reports/oa-57a-relink-s1s2-20261202.md:118`、`:198` |

### 5.3 可复现命令

```bash
# 凭据与连通性（rc=0 即过）
mkdir -p ~/.config/git
cp /work/credstage/.config/git/credentials ~/.config/git/credentials && chmod 600 ~/.config/git/credentials
git config --global credential.helper store
git ls-remote https://github.com/stickland1101/one-agent.git    # rc=0

# 克隆（tree:0 + depth 1）后 sparse-checkout
git clone --filter=tree:0 --depth 1 --branch audit/oa-pi18-gap-20261204 \
  https://github.com/stickland1101/one-agent.git repo
cd repo && git sparse-checkout init --cone \
  && git sparse-checkout set src worker scripts reports skills prompts public eval tests original .

# 基线漂移复验（本轮实测：main 已 fca91a7 → e47c6e3，审计面仍仅差 prompts.ts）
git fetch --depth 1 origin main:refs/remotes/origin/main
git diff --stat origin/main HEAD -- src worker schema.sql package.json

# 关键缺口取证
grep -n "DEFAULT_PROTOCOL\|nextId\|message.id === requestId" src/mcp/client.ts
grep -rn "2026-07-28\|subscriptions/listen\|server/discover" src worker   # 0
```
