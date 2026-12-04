# one-agent Pi 1.6–1.8 缺口审计报告 (2026-12-04)

- 基线: **main @ fca91a7**（`fca91a717755eb48c870980c75a8048d8bc60c73`）
- 审计分支: `audit/oa-pi18-gap-20261204`（本报告唯一写入面）
- 状态: 进行中（段 0 检查点已推送；正文分块推送）
- 结论标记: **PENDING**

> 接力说明：本报告接力自 conv 3141 的未收口骨架（骨架误记基线 `b81e67f`，本版按任务口径更正为 `fca91a7`，并以 ls-remote 实测复核）。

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

(段 2 待填)

## 3. 缺口清单 (P0/P1/P2)

(段 3 待填)

## 4. 排除项

(段 4 待填)

## 5. 证据与来源 URL

(段 4 待填)
