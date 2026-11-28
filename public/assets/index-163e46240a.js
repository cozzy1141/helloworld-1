/* === one agent skills v2 · progressive disclosure (L1/L2/L3) === */
var __PI_SKILL_REGISTRY = {"version":6,"generated_at":"2026-11-15T06:17:28.198196+00:00","source":"skills/ (SKILL.md + scripts/ references/ assets/ examples/ evals/) + v10 long-task + v11 fetches-contract + v14 crawl tool / web-crawler skill + v14.1 tool allowlist / prompt fix + v14.5 extension tool (create/enable by agent)","layers":{"L1":"frontmatter","L2":"SKILL.md 正文","L3":"按需资源"},"policy":["L1 常驻系统提示，只含 name + description + location","L2 命中后由 skill 工具加载，正文精简并附资源清单（不含资源内容）","L3 展开到 VFS /skills/<name>/...，由 read / grep / list / shell 按需取用"],"skills":[{"id":"browser-runtime","name":"browser-runtime","enabled":true,"location":"/skills/browser-runtime/SKILL.md","frontmatter":{"name":"browser-runtime","description":"把 shell / bash / CLI 形式的命令意图转译成浏览器沙箱里可执行的 shell 工具调用。当用户描述里出现命令行、跑脚本、装包、批量文件处理或格式转换指令，或模型准备输出一条无法在本环境执行的命令时使用。","when_to_use":"bash、命令行、终端、跑一下、执行脚本、pip install、npm install、python x.py、unzip、grep、sed、curl","paths":["**/*.sh","**/*.bash","**/Makefile","**/*.py"],"allowed-tools":"read, write, edit, list, grep, find, shell, extract","user-invocable":"true"},"body":"# browser-runtime · 命令意图转译（Pyodide / JS Worker）\n\n## 何时加载\n\n任务描述里出现下列任一情况时，先按 <available_skills> 里的确切名称加载本技能，再决定调用哪个工具：\n\n- 出现 shell、bash、sh、命令行、终端、command、执行脚本、跑一下；\n- 文档或用户给出 `python script.py`、`pip install`、`npm install`、`unzip`、`grep`、`curl` 等命令；\n- 需要批量读写、正则替换、压缩解压、格式转换；\n- shell 静态预检把代码拦下（require、import、process、DOM、npm 包）。\n\n## 能力对照\n\n| 用户 / 文档写的 | 本环境实际该用 |\n| --- | --- |\n| `shell({language:'python', code})` | Pyodide，真实 Python，`open('/workspace/x','w')` 落盘 |\n| `shell({language:'javascript', code})` | 浏览器 Web Worker，标准 JS + 受限全局 `fs` |\n| `read / write / edit / list / grep / find` | 虚拟工作区文件工具，零执行成本，最优先 |\n| `extract` | 解析用户上传的 docx / xlsx / pptx / 图像 / 文本附件 |\n| `/container` 页面 | 供用户手动打开的 Node 运行时，模型无对应工具（见 `webcontainer-runtime`） |\n\n## 标准转译\n\n1. `python3 analyze.py > out.txt` → `shell({language:'python', code})` 里用 `open('/workspace/out.txt','w')` 直接写结果，不写重定向符号。\n2. `pip install openpyxl && python build.py` → Python 代码里 `import micropip; await micropip.install('openpyxl')`，随后继续处理。\n3. `cat a.csv | head -20 / grep ERR / sed s/x/y/` → `read` 读全文，或 Python 的 `csv` / `re` / `pathlib`；`grep` 工具支持正则并输出 `路径:行号`。\n4. `unzip data.zip -d out/` → Python 的 `zipfile.ZipFile(...).extractall('/workspace/out')`。\n5. `pandoc a.md -o a.docx` → `python-docx` / `reportlab` 生成，或直接产出 HTML 用 `preview` 展示。\n6. `npm install / npx vite build` → 模型侧没有容器工具，如实说明可在 `/container` 手动运行，或退回 `shell` 完成等价纯计算。\n\n拿不准映射关系时，执行 `scripts/translate.py` 查内置映射表，不要凭记忆编造命令。\n\n## 硬边界\n\n- `language='javascript'` 的 Worker 没有 require / module / exports / process / Buffer / DOM / npm 包 / 网络。\n- 不要在 shell 代码里写 `fetch(...)` / `window.*` / `XMLHttpRequest`，静态预检会拦截。\n- 遇到抓取外部网页的请求：直接调用 `crawl` 工具（见 web-crawler 技能），按工具返回的真实状态改参数重试，不要让用户粘贴内容。\n- WebContainer 需要 COOP/COEP 跨源隔离且 boot 只能一次；检测失败时退回 Pyodide 并在回答里写明降级原因。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/shell-call.tpl.md` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/unzip-to-workspace.md` — 输入输出对照，需要对齐格式时读取\n- `references/runtime-matrix.md` — 参考文档，需要细则时读取\n- `scripts/translate.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","content":"# browser-runtime · 命令意图转译（Pyodide / JS Worker）\n\n## 何时加载\n\n任务描述里出现下列任一情况时，先按 <available_skills> 里的确切名称加载本技能，再决定调用哪个工具：\n\n- 出现 shell、bash、sh、命令行、终端、command、执行脚本、跑一下；\n- 文档或用户给出 `python script.py`、`pip install`、`npm install`、`unzip`、`grep`、`curl` 等命令；\n- 需要批量读写、正则替换、压缩解压、格式转换；\n- shell 静态预检把代码拦下（require、import、process、DOM、npm 包）。\n\n## 能力对照\n\n| 用户 / 文档写的 | 本环境实际该用 |\n| --- | --- |\n| `shell({language:'python', code})` | Pyodide，真实 Python，`open('/workspace/x','w')` 落盘 |\n| `shell({language:'javascript', code})` | 浏览器 Web Worker，标准 JS + 受限全局 `fs` |\n| `read / write / edit / list / grep / find` | 虚拟工作区文件工具，零执行成本，最优先 |\n| `extract` | 解析用户上传的 docx / xlsx / pptx / 图像 / 文本附件 |\n| `/container` 页面 | 供用户手动打开的 Node 运行时，模型无对应工具（见 `webcontainer-runtime`） |\n\n## 标准转译\n\n1. `python3 analyze.py > out.txt` → `shell({language:'python', code})` 里用 `open('/workspace/out.txt','w')` 直接写结果，不写重定向符号。\n2. `pip install openpyxl && python build.py` → Python 代码里 `import micropip; await micropip.install('openpyxl')`，随后继续处理。\n3. `cat a.csv | head -20 / grep ERR / sed s/x/y/` → `read` 读全文，或 Python 的 `csv` / `re` / `pathlib`；`grep` 工具支持正则并输出 `路径:行号`。\n4. `unzip data.zip -d out/` → Python 的 `zipfile.ZipFile(...).extractall('/workspace/out')`。\n5. `pandoc a.md -o a.docx` → `python-docx` / `reportlab` 生成，或直接产出 HTML 用 `preview` 展示。\n6. `npm install / npx vite build` → 模型侧没有容器工具，如实说明可在 `/container` 手动运行，或退回 `shell` 完成等价纯计算。\n\n拿不准映射关系时，执行 `scripts/translate.py` 查内置映射表，不要凭记忆编造命令。\n\n## 硬边界\n\n- `language='javascript'` 的 Worker 没有 require / module / exports / process / Buffer / DOM / npm 包 / 网络。\n- 不要在 shell 代码里写 `fetch(...)` / `window.*` / `XMLHttpRequest`，静态预检会拦截。\n- 遇到抓取外部网页的请求：直接调用 `crawl` 工具（见 web-crawler 技能），按工具返回的真实状态改参数重试，不要让用户粘贴内容。\n- WebContainer 需要 COOP/COEP 跨源隔离且 boot 只能一次；检测失败时退回 Pyodide 并在回答里写明降级原因。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/shell-call.tpl.md` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/unzip-to-workspace.md` — 输入输出对照，需要对齐格式时读取\n- `references/runtime-matrix.md` — 参考文档，需要细则时读取\n- `scripts/translate.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","resources":{"assets/shell-call.tpl.md":"# shell 调用模板\n\n```js\nshell({\n  language: \"python\",\n  timeout: 90000,\n  code: `\nimport pathlib\nsrc = pathlib.Path(\"/workspace/input.txt\").read_text(encoding=\"utf-8\")\n# ... 确定性处理 ...\npathlib.Path(\"/workspace/output.txt\").write_text(result, encoding=\"utf-8\")\nprint(\"done\")\n`\n})\n```\n\n替换点：`language`、`timeout`、`code`。产物必须落在 `/workspace/**`。\n","evals/evals.json":"{\n  \"skill\": \"browser-runtime\",\n  \"cases\": [\n    {\n      \"query\": \"帮我把这个 zip 解压再统计一下\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"pip install pandas 然后跑个脚本\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"讲个冷笑话\",\n      \"should_trigger\": false\n    }\n  ]\n}\n","examples/unzip-to-workspace.md":"# 例：把压缩包展开到工作区\n\n- 输入意图：`unzip data.zip -d out/ && python parse.py`\n- 输出调用：`shell({language:'python', code})` 用 `zipfile` 解压到 `/workspace/out`，\n  随后 `open('/workspace/out/data.csv')` 继续解析。\n- 产物：`/workspace/out/**`、`/workspace/report.md`\n- 判定：不出现 `unzip`、`&&`、`>`、`python parse.py` 字样。\n","references/runtime-matrix.md":"# 运行时能力矩阵（浏览器沙箱）\n\n本表用于判断「一条命令意图」该落到哪个执行通道。先读这张表，再写 shell 调用，\n不要先写出 bash 再尝试翻译。\n\n## 通道\n\n1. **文件工具（首选）**：read / write / edit / list / grep / find。\n   纯文本读写、检索、改名、逐行替换，一律走这里，零启动成本。\n2. **Pyodide（真实 Python）**：`shell({language:'python', code})`。\n   需要标准库、第三方纯 Python 包、数据分析、文件解析、格式转换时使用。\n   内置包自动加载，其他包用 `import micropip; await micropip.install('包名')`。\n3. **JS Web Worker（纯 JS）**：`shell({language:'javascript', code})`。\n   单文件、无依赖、纯计算或字符串处理时使用；只有受限全局 fs。\n4. **extract**：用户上传附件产生 `/artifacts/**` 文件任务时，用它拿结构化内容块。\n5. **/container（仅用户手动）**：多文件 Node 工程、npm、构建工具。模型不能调用。\n\n## 文件系统约定\n\n- 会话文件同步进沙箱的 `/workspace/**`，用绝对路径读写。\n- 执行后 `/workspace/**` 的变更写回 IndexedDB；其他路径不保证持久化。\n- 共享只读资源在 `/skills/**`、`/AGENTS.md`，shell 执行前会全量同步进沙箱。\n- Pyodide 默认 MEMFS，跨刷新持久化需显式挂载 IDBFS 并 syncfs。\n\n## 静态预检会拦下的写法\n\n`require(`、`import ... from`（ESM 包）、`process.`、`Buffer`、`document.`、\n`window.`、`fetch(`、`XMLHttpRequest`、`npm `、`curl `、`wget `。\n\n## 超时\n\nJS 默认 10 秒，Python 默认 90 秒，可用 `timeout` 毫秒参数调整（1000–180000）。\n长任务拆成多次短调用，不要一次塞进单个 shell。\n","scripts/translate.py":"#!/usr/bin/env python3\n\"\"\"命令意图 -> 浏览器沙箱工具调用 映射表。\"\"\"\nimport argparse\nimport json\n\nMAP = {\n    \"python x.py\": \"shell({language:'python', code}) 里 inline 执行，产物写 /workspace/**\",\n    \"pip install\": \"import micropip; await micropip.install('包名')\",\n    \"npm install\": \"模型侧不可执行，转 /container 手动运行或退回 shell\",\n    \"unzip\": \"zipfile.ZipFile(...).extractall('/workspace/out')\",\n    \"cat / head\": \"read 读全文，或 Python 切片\",\n    \"grep\": \"grep 工具（正则，输出 路径:行号）或 Python re\",\n    \"sed\": \"Python str.replace / re.sub 后 write 回 /workspace/**\",\n    \"curl / wget\": \"改用 crawl 工具（宿主侧同源 /api/proxy 代取）\",\n    \"pandoc / libreoffice\": \"python-docx / reportlab 或生成 HTML 交给 preview\",\n}\n\ndef main():\n    p = argparse.ArgumentParser(description=\"查询命令意图的等价浏览器沙箱写法\")\n    p.add_argument(\"intent\", nargs=\"?\", help=\"命令意图关键词，如 pip install\")\n    p.add_argument(\"--json\", action=\"store_true\", help=\"输出 JSON\")\n    a = p.parse_args()\n    if not a.intent:\n        p.print_help()\n        return 0\n    hits = {k: v for k, v in MAP.items() if a.intent.lower() in k.lower() or k.lower() in a.intent.lower()}\n    if not hits:\n        print(\"未收录该意图：请按 references/runtime-matrix.md 的通道顺序自行判断\")\n        return 2\n    print(json.dumps(hits, ensure_ascii=False, indent=2) if a.json else\n          \"\\n\".join(f\"{k} -> {v}\" for k, v in hits.items()))\n    return 0\n\nif __name__ == \"__main__\":\n    raise SystemExit(main())\n"},"resourceIndex":[{"path":"assets/shell-call.tpl.md","kind":"assets","bytes":381,"chars":335},{"path":"evals/evals.json","kind":"evals","bytes":327,"chars":281},{"path":"examples/unzip-to-workspace.md","kind":"examples","bytes":384,"chars":284},{"path":"references/runtime-matrix.md","kind":"references","bytes":1772,"chars":1002},{"path":"scripts/translate.py","kind":"scripts","bytes":1616,"chars":1360}]},{"id":"pi-extension-forge","name":"extension-forge","enabled":true,"location":"/skills/extension-forge/SKILL.md","frontmatter":{"name":"extension-forge","description":"把零散的 md / JSON 配置变成成套、可校验、可分发的 Claude Code 扩展与模板库。当用户要一次装好几个能力、做跨仓库复用的插件包、搭斜杠命令、子代理、钩子、MCP 配置或模板库时使用。","when_to_use":"插件、plugin、斜杠命令、command、子代理、agent、hook、MCP、模板库、marketplace","paths":["**/.claude-plugin/**","**/plugin.json","**/hooks.json","**/.mcp.json"],"allowed-tools":"read, write, edit, list, grep, find, shell","user-invocable":"true"},"body":"# extension-forge · 插件、命令、子代理与 hooks 骨架\n\n## 选型\n\n判断规则：**单个能力用独立 skill；要一次装好几个能力、跨仓库复用或发给别人，就用 plugin 包起来。**\n\n| 想要什么 | 用哪个 |\n| --- | --- |\n| 一组提示词 / 领域知识 | `skills/<name>/SKILL.md` |\n| 用户输入触发的固定动作 | `commands/<name>.md` |\n| 独立上下文里跑的子任务 | `agents/<name>.md` |\n| 会话事件上的自动化 | `hooks/hooks.json` |\n| 外部工具接入 | `.mcp.json` |\n| 成套分发 | `.claude-plugin/plugin.json` + `marketplace.json`\n\n## 快速开始\n\n```bash\nE=<skill-directory>\npython3 \"$E/scripts/forge_ext.py\" init-plugin my-toolkit --out ./plugins --components all\npython3 \"$E/scripts/forge_ext.py\" validate ./plugins/my-toolkit\npython3 \"$E/scripts/forge_ext.py\" package ./plugins/my-toolkit --out ./dist\n```\n\n生成的插件默认包含 `.claude-plugin/plugin.json`、`commands/`、`agents/`、\n`skills/`、`hooks/hooks.json`、`.mcp.json`、`settings.json`、`output-styles/`、\n`marketplace.json`、`README.md`、`examples/`。\n\n## 校验优先\n\n手工搭插件最常见三个问题：组件路径写错导致加载不到、frontmatter 字段用错导致静默失效、\n钩子或 MCP 里写死绝对路径 / 密钥。`validate` 在分发前拦住这些结构性错误。\n\n模板包用 `render` 渲染：`manifest.json` 记录每个模板的 `variables`（必填 / 可选 / 默认值）\n与 `output` 目标，便于批量扩充模板库。\n\n插件内的 `skills/*/SKILL.md` 仍要满足 `skill-forge` 的丰满度门槛，`validate` 会对每个\n插件内 skill 调用公共校验器，单文件 md 一律不放行。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/plugin.json.tpl` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/demo-plugin/README.md` — 输入输出对照，需要对齐格式时读取\n- `references/extension-types.md` — 参考文档，需要细则时读取\n- `scripts/forge_ext.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","content":"# extension-forge · 插件、命令、子代理与 hooks 骨架\n\n## 选型\n\n判断规则：**单个能力用独立 skill；要一次装好几个能力、跨仓库复用或发给别人，就用 plugin 包起来。**\n\n| 想要什么 | 用哪个 |\n| --- | --- |\n| 一组提示词 / 领域知识 | `skills/<name>/SKILL.md` |\n| 用户输入触发的固定动作 | `commands/<name>.md` |\n| 独立上下文里跑的子任务 | `agents/<name>.md` |\n| 会话事件上的自动化 | `hooks/hooks.json` |\n| 外部工具接入 | `.mcp.json` |\n| 成套分发 | `.claude-plugin/plugin.json` + `marketplace.json`\n\n## 快速开始\n\n```bash\nE=<skill-directory>\npython3 \"$E/scripts/forge_ext.py\" init-plugin my-toolkit --out ./plugins --components all\npython3 \"$E/scripts/forge_ext.py\" validate ./plugins/my-toolkit\npython3 \"$E/scripts/forge_ext.py\" package ./plugins/my-toolkit --out ./dist\n```\n\n生成的插件默认包含 `.claude-plugin/plugin.json`、`commands/`、`agents/`、\n`skills/`、`hooks/hooks.json`、`.mcp.json`、`settings.json`、`output-styles/`、\n`marketplace.json`、`README.md`、`examples/`。\n\n## 校验优先\n\n手工搭插件最常见三个问题：组件路径写错导致加载不到、frontmatter 字段用错导致静默失效、\n钩子或 MCP 里写死绝对路径 / 密钥。`validate` 在分发前拦住这些结构性错误。\n\n模板包用 `render` 渲染：`manifest.json` 记录每个模板的 `variables`（必填 / 可选 / 默认值）\n与 `output` 目标，便于批量扩充模板库。\n\n插件内的 `skills/*/SKILL.md` 仍要满足 `skill-forge` 的丰满度门槛，`validate` 会对每个\n插件内 skill 调用公共校验器，单文件 md 一律不放行。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/plugin.json.tpl` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/demo-plugin/README.md` — 输入输出对照，需要对齐格式时读取\n- `references/extension-types.md` — 参考文档，需要细则时读取\n- `scripts/forge_ext.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","resources":{"assets/plugin.json.tpl":"{\n  \"name\": \"{{NAME}}\",\n  \"version\": \"0.1.0\",\n  \"description\": \"{{DESCRIPTION}}\",\n  \"components\": {\n    \"skills\": [\"skills/\"],\n    \"commands\": [\"commands/\"],\n    \"agents\": [\"agents/\"],\n    \"hooks\": \"hooks/hooks.json\",\n    \"mcp\": \".mcp.json\"\n  }\n}\n","evals/evals.json":"{\n  \"skill\": \"extension-forge\",\n  \"cases\": [\n    {\n      \"query\": \"我要做一个能装好几个命令的插件\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"帮我搭个 hooks 和 MCP 配置\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"把这段中文翻译成英文\",\n      \"should_trigger\": false\n    }\n  ]\n}\n","examples/demo-plugin/README.md":"# demo-plugin\n\n一个最小可分发插件示例，展示组件如何被 `validate` 校验。\n\n```\ndemo-plugin/\n├── .claude-plugin/plugin.json\n├── commands/review.md\n├── agents/researcher.md\n├── skills/writer/SKILL.md\n├── skills/writer/scripts/lint.py\n├── skills/writer/references/style.md\n├── hooks/hooks.json\n└── README.md\n```\n\n用 `python3 scripts/forge_ext.py validate ./examples/demo-plugin` 检查结构。\n","references/extension-types.md":"# 扩展类型对照\n\nClaude Code 的扩展层不止 skill。官方 `plugin-dev` 套件把「怎么建 agent / command /\nhook / MCP / plugin 结构 / 设置」各拆成一个 skill，`claude-directory.md` 又列出\ncommands、agents、skills、hooks、settings、output-styles、marketplace 等十余种文件。\n\n## 类型清单\n\n- **skill**：模型按 description 自动匹配的能力包，三层渐进式披露。\n- **command**：用户显式输入的斜杠命令，适合固定流程。\n- **agent / subagent**：独立上下文、可指定模型与工具集的子任务执行体。\n- **hook**：会话 / 工具事件上的自动化，注意不要写死绝对路径或密钥。\n- **MCP**：外部工具与数据源接入，配置在 `.mcp.json`。\n- **plugin**：以上组件的成套分发单元，入口是 `.claude-plugin/plugin.json`。\n- **output-style / settings / marketplace**：外观、权限与分发清单。\n\n## 选择顺序\n\n1. 只解决一个能力 → 独立 skill；\n2. 需要用户主动触发 → command；\n3. 需要隔离上下文或换模型 → agent（`context: fork`）；\n4. 需要在事件上自动执行 → hook；\n5. 需要组合、跨仓库复用或分发 → plugin 包起来。\n\n## 常见结构错误\n\n- `plugin.json` 里组件路径与实际目录不一致；\n- hook 命令使用绝对路径，换机器即失效；\n- `.mcp.json` 里硬编码密钥；\n- `marketplace.json` 缺少版本或入口；\n- 插件内 skill 只有 SKILL.md 一个文件，丰满度不达标。\n","scripts/forge_ext.py":"#!/usr/bin/env python3\n\"\"\"extension-forge：插件骨架生成与结构校验。\"\"\"\nimport argparse\nimport json\nimport os\n\nCOMPONENTS = {\n    \".claude-plugin/plugin.json\": '{\"name\": \"{{NAME}}\", \"version\": \"0.1.0\"}\\n',\n    \"commands/review.md\": \"# review\\n\\n{{ARGUMENTS}}\\n\",\n    \"agents/researcher.md\": \"---\\nname: researcher\\ndescription: 当需要隔离上下文做调研时使用。\\n---\\n\",\n    \"hooks/hooks.json\": '{\"hooks\": {}}\\n',\n    \".mcp.json\": '{\"mcpServers\": {}}\\n',\n    \"settings.json\": '{}\\n',\n    \"marketplace.json\": '{\"name\": \"{{NAME}}\", \"plugins\": []}\\n',\n    \"README.md\": \"# {{NAME}}\\n\",\n}\n\ndef init_plugin(a):\n    base = os.path.join(a.out, a.name)\n    for rel, content in COMPONENTS.items():\n        p = os.path.join(base, rel)\n        os.makedirs(os.path.dirname(p), exist_ok=True)\n        with open(p, \"w\", encoding=\"utf-8\") as f:\n            f.write(content.replace(\"{{NAME}}\", a.name).replace(\"{{ARGUMENTS}}\", \"$ARGUMENTS\"))\n    skill_dir = os.path.join(base, \"skills\", \"example\")\n    os.makedirs(os.path.join(skill_dir, \"scripts\"), exist_ok=True)\n    os.makedirs(os.path.join(skill_dir, \"references\"), exist_ok=True)\n    with open(os.path.join(skill_dir, \"SKILL.md\"), \"w\", encoding=\"utf-8\") as f:\n        f.write(\"---\\nname: example\\ndescription: 当用户需要示例能力时使用。\\n---\\n\\n# Example\\n\")\n    print(\"created\", base)\n    return 0\n\ndef validate(a):\n    missing = [p for p in COMPONENTS if not os.path.exists(os.path.join(a.path, p))]\n    plugin = os.path.join(a.path, \".claude-plugin\", \"plugin.json\")\n    bad_json = []\n    if os.path.exists(plugin):\n        try:\n            json.load(open(plugin, encoding=\"utf-8\"))\n        except Exception as e:\n            bad_json.append(str(e))\n    if missing or bad_json:\n        print(\"missing:\", missing)\n        print(\"bad json:\", bad_json)\n        return 1\n    print(\"PASS\", a.path)\n    return 0\n\ndef main():\n    p = argparse.ArgumentParser(description=\"插件骨架工具\")\n    sub = p.add_subparsers(dest=\"cmd\", required=True)\n    i = sub.add_parser(\"init-plugin\"); i.add_argument(\"name\"); i.add_argument(\"--out\", default=\"./plugins\")\n    i.add_argument(\"--components\", default=\"all\"); i.set_defaults(func=init_plugin)\n    v = sub.add_parser(\"validate\"); v.add_argument(\"path\"); v.set_defaults(func=validate)\n    a = p.parse_args()\n    return a.func(a)\n\nif __name__ == \"__main__\":\n    raise SystemExit(main())\n"},"resourceIndex":[{"path":"assets/plugin.json.tpl","kind":"assets","bytes":247,"chars":247},{"path":"evals/evals.json","kind":"evals","bytes":342,"chars":278},{"path":"examples/demo-plugin/README.md","kind":"examples","bytes":461,"chars":357},{"path":"references/extension-types.md","kind":"references","bytes":1508,"chars":852},{"path":"scripts/forge_ext.py","kind":"scripts","bytes":2399,"chars":2305}]},{"id":"pi-file-processing","name":"file-processing","enabled":true,"location":"/skills/file-processing/SKILL.md","frontmatter":{"name":"file-processing","description":"统一处理 PDF、Word、Excel、PPT 四类文件的探测、提取、转换、合并、拆分、批量与校验。当用户给出这些格式的文件，或要求提取正文与表格、跨格式转换、合并拆分、图片与 PDF 互转时使用。","when_to_use":"PDF、Word、Excel、PPT、docx、xlsx、pptx、csv、提取表格、格式转换、合并拆分、文件批量处理","paths":["**/*.pdf","**/*.docx","**/*.xlsx","**/*.pptx","**/*.csv"],"allowed-tools":"read, write, edit, list, grep, find, shell, extract, preview","user-invocable":"true"},"body":"# file-processing · PDF / DOCX / XLSX / PPTX 统一处理\n\n## 统一入口\n\n本技能把 `pdf` / `docx` / `xlsx` / `pptx` 四个独立技能合并为一个单元：\n**一个入口脚本、一份格式注册表、按需加载的分册**。合并理由与逐项溯源见\n`references/provenance.md`。\n\n用户上传附件后，`/artifacts/**` 下会产生文件任务；先用 `extract` 拿结构化内容块，\n再按目标格式选择处理路径，产物写 `/workspace/**` 并用 `preview` 登记。\n\n## 格式与依赖\n\n| 格式 | 提取 | 生成 | 主要依赖 |\n| --- | --- | --- | --- |\n| PDF | `extract` / `pypdf` | `reportlab` | Pyodide 纯 Python 包 |\n| DOCX | `extract` / `python-docx` | `python-docx` | 纯 Python |\n| XLSX | `extract` / `openpyxl` | `openpyxl` | 纯 Python |\n| PPTX | `extract` / `python-pptx` | `python-pptx` | 纯 Python |\n| 图片 ↔ PDF | `pdf2image` / `Pillow` | `Pillow` | 需确认包可用 |\n\n完整别名与转换矩阵在 `references/format-matrix.md`。涉及原生扩展、LibreOffice、\nPoppler 的能力在浏览器内不可用，须如实说明，不要伪造运行结果。\n\n## 工作流\n\n1. `extract` 或 `read` 拿到内容；不确定格式时先执行 `scripts/detect_format.py`。\n2. 按 `references/format-matrix.md` 选依赖；缺包用 `micropip.install` 安装。\n3. 批量任务先写 `assets/batch-plan.json` 样例里的计划，再逐项执行，避免一次塞爆上下文。\n4. 按 `assets/report-template.md` 生成处理报告，写 `/workspace/report.md`。\n5. `preview` 登记产物；修改正文后运行 `python3 scripts/detect_format.py --json <文件>` 自检，\n   并用 `skill-forge` 的发布门禁复查。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/batch-plan.json` — 模板 / 样例数据，生成输出物时取用\n- `assets/report-template.md` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/pdf-workflow.md` — 输入输出对照，需要对齐格式时读取\n- `references/format-matrix.md` — 参考文档，需要细则时读取\n- `references/provenance.md` — 参考文档，需要细则时读取\n- `scripts/detect_format.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","content":"# file-processing · PDF / DOCX / XLSX / PPTX 统一处理\n\n## 统一入口\n\n本技能把 `pdf` / `docx` / `xlsx` / `pptx` 四个独立技能合并为一个单元：\n**一个入口脚本、一份格式注册表、按需加载的分册**。合并理由与逐项溯源见\n`references/provenance.md`。\n\n用户上传附件后，`/artifacts/**` 下会产生文件任务；先用 `extract` 拿结构化内容块，\n再按目标格式选择处理路径，产物写 `/workspace/**` 并用 `preview` 登记。\n\n## 格式与依赖\n\n| 格式 | 提取 | 生成 | 主要依赖 |\n| --- | --- | --- | --- |\n| PDF | `extract` / `pypdf` | `reportlab` | Pyodide 纯 Python 包 |\n| DOCX | `extract` / `python-docx` | `python-docx` | 纯 Python |\n| XLSX | `extract` / `openpyxl` | `openpyxl` | 纯 Python |\n| PPTX | `extract` / `python-pptx` | `python-pptx` | 纯 Python |\n| 图片 ↔ PDF | `pdf2image` / `Pillow` | `Pillow` | 需确认包可用 |\n\n完整别名与转换矩阵在 `references/format-matrix.md`。涉及原生扩展、LibreOffice、\nPoppler 的能力在浏览器内不可用，须如实说明，不要伪造运行结果。\n\n## 工作流\n\n1. `extract` 或 `read` 拿到内容；不确定格式时先执行 `scripts/detect_format.py`。\n2. 按 `references/format-matrix.md` 选依赖；缺包用 `micropip.install` 安装。\n3. 批量任务先写 `assets/batch-plan.json` 样例里的计划，再逐项执行，避免一次塞爆上下文。\n4. 按 `assets/report-template.md` 生成处理报告，写 `/workspace/report.md`。\n5. `preview` 登记产物；修改正文后运行 `python3 scripts/detect_format.py --json <文件>` 自检，\n   并用 `skill-forge` 的发布门禁复查。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/batch-plan.json` — 模板 / 样例数据，生成输出物时取用\n- `assets/report-template.md` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/pdf-workflow.md` — 输入输出对照，需要对齐格式时读取\n- `references/format-matrix.md` — 参考文档，需要细则时读取\n- `references/provenance.md` — 参考文档，需要细则时读取\n- `scripts/detect_format.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","resources":{"assets/batch-plan.json":"{\n  \"target\": \"md\",\n  \"items\": [\n    {\"source\": \"/workspace/a.pdf\", \"action\": \"extract-text\"},\n    {\"source\": \"/workspace/b.xlsx\", \"action\": \"sheets-to-markdown\"}\n  ],\n  \"onError\": \"continue\",\n  \"report\": \"/workspace/report.md\"\n}\n","assets/report-template.md":"# 文件处理报告\n\n- 输入：`{{INPUT_FILES}}`\n- 目标：`{{TARGET_FORMAT}}`\n- 处理项：`{{ITEM_COUNT}}`　成功：`{{OK_COUNT}}`　失败：`{{FAIL_COUNT}}`\n\n## 结果\n\n| 文件 | 产物 | 字节 | 状态 |\n| --- | --- | --- | --- |\n{{ROWS}}\n\n## 失败项与原因\n\n{{FAILURES}}\n\n## 说明\n\n{{NOTES}}\n","evals/evals.json":"{\n  \"skill\": \"file-processing\",\n  \"cases\": [\n    {\n      \"query\": \"这个 docx 里的表格提取出来\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"把两个 PDF 合并一下\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"帮我写一首诗\",\n      \"should_trigger\": false\n    }\n  ]\n}\n","examples/pdf-workflow.md":"# 例：PDF 合并并提取目录\n\n- 输入：`/workspace/ch1.pdf`、`/workspace/ch2.pdf`\n- 步骤：`extract` 取文本 → `scripts/detect_format.py` 确认 → `pypdf` 合并 →\n  按 `assets/report-template.md` 写报告 → `preview` 登记\n- 产物：`/workspace/merged.pdf`、`/workspace/report.md`\n- 回归用例见 `evals/evals.json`\n","references/format-matrix.md":"# 格式注册表与转换矩阵\n\n## 扩展名与别名\n\n| 规范格式 | 常见别名 |\n| --- | --- |\n| pdf | .pdf、application/pdf |\n| docx | .docx、.docm、word |\n| xlsx | .xlsx、.xlsm、excel、.csv（另作文本类） |\n| pptx | .pptx、.pptm、powerpoint |\n| image | .png、.jpg、.jpeg、.webp、.gif |\n\n## 转换矩阵（浏览器沙箱可实现）\n\n| 源 → 目标 | 路径 | 备注 |\n| --- | --- | --- |\n| docx → md | python-docx 遍历段落与表格 | 保留标题层级 |\n| xlsx → md | openpyxl 逐表输出 Markdown 表格 | 合并单元格需标注 |\n| pptx → md | python-pptx 逐页取文本与备注 | 图片单独登记 |\n| pdf → text | pypdf 逐页 extract_text | 扫描件无文本层 |\n| md/html → pdf | reportlab 或直接生成 HTML 用 preview | 中文字体需确认 |\n| images → pdf | Pillow 合并保存 | 顺序按文件名 |\n| pdf → images | pdf2image | 依赖 Poppler，浏览器内通常不可用 |\n\n## 不可实现（如实说明）\n\nLibreOffice headless 转换、Poppler 命令行、原生扩展包、需要系统字体渲染的复杂排版。\n\n## 依赖加载\n\n纯 Python 包用 `import micropip; await micropip.install('包名')`。\n执行前先 `importlib.util.find_spec` 探测，避免重复安装拖慢 shell。\n\n## 批量与校验\n\n先写批处理计划（见 `assets/batch-plan.json`），逐项执行并累计结果；\n每项完成后校验产物字节数 > 0 且可被重新读取，失败项写进报告而不是中断全部。\n","references/provenance.md":"# 合并溯源\n\n本技能由四个上游文件处理技能合并而来，目的是消除重复触发条件与重复依赖清单。\n\n| 上游技能 | 贡献 | 去重处理 |\n| --- | --- | --- |\n| pdf | PDF 提取、合并、拆分、reportlab 生成 | 统一到 pypdf / reportlab 一套依赖 |\n| docx | 段落与表格提取、模板填充 | 统一到 python-docx |\n| xlsx | 工作表 Markdown 输出、公式读取 | 统一到 openpyxl |\n| pptx | 逐页文本、备注、图片登记 | 统一到 python-pptx |\n| file-docx / file-xlsx / file-pptx / file-text / file-image | 附件提取适配 | 由 `extract` 工具统一接管 |\n\n合并后：触发条件从 9 处收敛为 1 处，依赖清单从 4 份收敛为 1 份参考文档，\n上游脚本资产去重后保留在 `scripts/`，细则按格式拆到按需加载的分册。\n\n原子技能曾各自维护一份「何时使用」，容易在同一份上传附件上互相争抢触发；\n合并后由本 SKILL.md 的单一 description 负责自动匹配。\n","scripts/detect_format.py":"#!/usr/bin/env python3\n\"\"\"探测文件格式并给出推荐处理路径。\"\"\"\nimport argparse\nimport json\nimport os\n\nALIAS = {\n    \".pdf\": \"pdf\", \".docx\": \"docx\", \".docm\": \"docx\",\n    \".xlsx\": \"xlsx\", \".xlsm\": \"xlsx\", \".csv\": \"csv\",\n    \".pptx\": \"pptx\", \".pptm\": \"pptx\",\n    \".png\": \"image\", \".jpg\": \"image\", \".jpeg\": \"image\", \".webp\": \"image\",\n}\nACTION = {\n    \"pdf\": \"extract 或 pypdf 取文本；生成用 reportlab\",\n    \"docx\": \"python-docx 遍历段落与表格\",\n    \"xlsx\": \"openpyxl 逐表输出 Markdown\",\n    \"csv\": \"Python csv / pathlib 直接读\",\n    \"pptx\": \"python-pptx 逐页取文本与备注\",\n    \"image\": \"Pillow 处理；图片转 PDF 见 format-matrix.md\",\n}\n\ndef main():\n    p = argparse.ArgumentParser(description=\"按扩展名判断格式与处理路径\")\n    p.add_argument(\"paths\", nargs=\"*\")\n    p.add_argument(\"--json\", action=\"store_true\")\n    a = p.parse_args()\n    if not a.paths:\n        p.print_help(); return 0\n    out = {}\n    for path in a.paths:\n        ext = os.path.splitext(path)[1].lower()\n        fmt = ALIAS.get(ext)\n        out[path] = {\"format\": fmt, \"action\": ACTION.get(fmt)} if fmt else {\"format\": None, \"action\": \"未收录，查 references/format-matrix.md\"}\n    print(json.dumps(out, ensure_ascii=False, indent=2) if a.json else\n          \"\\n\".join(f\"{k} -> {v['format']}: {v['action']}\" for k, v in out.items()))\n    return 0 if all(v[\"format\"] for v in out.values()) else 2\n\nif __name__ == \"__main__\":\n    raise SystemExit(main())\n"},"resourceIndex":[{"path":"assets/batch-plan.json","kind":"assets","bytes":230,"chars":230},{"path":"assets/report-template.md","kind":"assets","bytes":311,"chars":227},{"path":"evals/evals.json","kind":"evals","bytes":314,"chars":268},{"path":"examples/pdf-workflow.md","kind":"examples","bytes":344,"chars":260},{"path":"references/format-matrix.md","kind":"references","bytes":1491,"chars":929},{"path":"references/provenance.md","kind":"references","bytes":1009,"chars":539},{"path":"scripts/detect_format.py","kind":"scripts","bytes":1487,"chars":1345}]},{"id":"pi-one-agent-extension","name":"one-agent-extension","enabled":true,"location":"/skills/one-agent-extension/SKILL.md","frontmatter":{"name":"one-agent-extension","description":"当用户要为 one agent 编写、导入或排查声明式扩展、HookBus 钩子、manifest，或需要按工具名阻断高危工具、压缩工具输出、做交付自检、判断某个钩子点是否真正生效时，先加载本技能；模型可直接调用 extension 工具创建并启用扩展，避免写出「注册成功但不生效」的配置。","when_to_use":"扩展、extension、HookBus、钩子、hook、manifest、beforeToolCall、afterToolCall、guard-tool、compact-result、导入声明式 JSON、交付自检、删除保护","allowed-tools":"read, write, edit, list, grep, find, extension","user-invocable":"true"},"body":"# one-agent-extension · one agent 声明式扩展与 HookBus 钩子\n\none agent 里「扩展」有两套**并存但互不相通**的机制，先分清要挂的是哪一套，\n再动手。选错体系是「扩展不生效」最常见的原因。\n\n## 一、两套体系，先分流\n\n| 你要做的事 | 用哪套 | 入口 |\n| --- | --- | --- |\n| 加一段常驻提示词 / 交付自检 / 从工具声明里删掉某个工具，并让模型自己创建并启用 | **extension 工具**（模型可直接调用） | 直接调用 `extension` 工具 action=create |\n| 用户手工导入一份 JSON 文件 | **UI 声明式扩展**（3 种 kind） | 面板「扩展与模板」→「导入声明式 JSON」 |\n| 在某个生命周期点挂多个处理器、按条件短路、改写工具结果 | **HookBus 声明式 manifest** | 浏览器控制台 `window.__piHookBus.register(m)` |\n\n判定规则：**只影响提示词或工具清单 → 模型直接调 `extension` 工具（用户手工导入走 UI 也行）；要干预运行时事件 → 走 HookBus。**\nUI 导入的 JSON 与 HookBus manifest **不通用**：前者要 `name`/`prompt`/`kind`，\n后者要 `id`/`apiVersion`/`enabled`/`trusted`/`hooks`。把 manifest 丢进 UI 导入会被拒。\n\n细则见 `references/two-systems.md`。\n\n## 二、extension 工具（模型侧首选）与 UI 导入\n\n模型要创建扩展时**直接调用 `extension` 工具**：\n`{\"action\":\"create\",\"name\":\"回复署名\",\"kind\":\"prompt\",\"prompt\":\"每次回复最后一行输出 [EXT-OK]\"}`。\n工具在宿主 realm 写入 `w.extensions` 并落盘，创建的扩展立即 `enabled=true`、`trusted=true`、\n`origin=\"agent\"`，**从下一轮模型请求起 `Gi()` 就注入 `ext_<id>` 段**，`before-tool` 的\n`denyTools` 在 `Rs()` 装配工具集时生效。可用 `action=list` 复核，`enable`/`disable`/`remove` 管理。\n用户仍可在「扩展与模板」面板关闭或删除模型创建的扩展 —— 这就是「可撤销」边界。\n\n### UI 声明式扩展（用户手工导入）\n\n一个 JSON 文件，`kind` 只能是 `prompt` / `context` / `before-tool` 之一：\n\n- `prompt`：`prompt` 文本注入系统提示的 `ext_<id>` 段（如内置的「交付自检」）。\n- `before-tool`：`config.denyTools` 里的工具从本次工具声明中移除（如内置「删除保护」删 `delete`）。\n- `context`：`config.maxToolChars`（500–60000）截断请求投影里的工具输出，不改原会话。\n\n「必须手动点开关」**只适用于用户手工 UI 导入**的那条路径；模型用 `extension` 工具创建时不需要、也不应该让用户去点开关。\n`denyTools` 只认 13 个内置工具名，`maxToolChars` 会被夹到 500–60000。\n模板见 `assets/extension.json.tpl`。\n\n## 三、HookBus manifest（控制台注册）\n\n`window.__piHookBus` 是声明式钩子总线：17 个生命周期点、5 种组合语义、\n内置纯函数注册表（`use` 只能引用内置 handler，**不 eval、不加载远程代码**）。\n注册返回 `{ ok, id, warnings, hooks }`；`enabled` 与 `trusted` 缺一则该处理器不执行。\n\n字段全表见 `references/manifest-schema.md`，17 个点与 5 种语义见 `references/hook-points.md`，\n全部内置 handler 见 `references/builtin-handlers.md`。模板见 `assets/manifest.json.tpl`。\n\n### 必须知道的诚实边界\n\n**17 个点里有 8 个真正接了线**，其余 9 个只是声明了语义、内核并未调用，\n注册成功也不代表会触发：\n\n- 3 个只读观察点（`onPayload` / `onProviderStreamEvent` / `onResponse`）在请求链路上 fire-and-forget；\n- 2 个工具点（`beforeToolCall` / `afterToolCall`）在 v8 做了 shim，**真正作用于工具执行**；\n- 3 个长程任务点（`transformContext` / `getSteeringMessages` / `finishTurn`）在 v10 用\n  `chain()` 做了 **original 优先**的链式接线：内核自有实现先跑，handler 在其输出上叠加；\n  零扩展时 `run()` 走 `no_handlers` 快返回，与 v8 建立的「逐字节等价」不变量一致。\n  长程任务扩展（`examples/long-task.json`）用的就是这 3 个点 + `beforeToolCall`。\n- `streamFn` 明确标注「仅可观测、不可改写」；其余点需手工 `bus.run(point, ctx)` 验证语义。\n\n所以要「阻断工具」或「压缩工具输出」，用 `beforeToolCall` / `afterToolCall`；\n要「清单 / 投影 / 结束自检」，用 v10 的 3 个 `chain` 点，细则见 `references/long-task.md`。\n\n## 四、可复制示例与校验优先\n\n三个可直接复制的 manifest：`examples/guard-danger.json`（按工具名阻断）、\n`examples/compact-output.json`（压缩工具输出）、`examples/long-task.json`（v10 长程任务：\n清单引导 + 投影注入 + 步骤闸门 + 结束自检）。前两者分别用内置\n`guard-tool`（Bail）与 `compact-result`（Decide）handler；long-task 用\n`checklist-init` / `summarize` / `step-gate` / `self-check` 四个内置 handler，\n**不新增 handler 名字**（USE 仍是 22 个）。\n\n注册前先用 `scripts/validate_manifest.py` 做静态校验：它会核对 `apiVersion`、\npoint 是否在 17 点白名单、`use` 是否在内置注册表、kind 与 point 是否匹配、\n`caps.writes` 是否越权，并对「已注册但未接线」的点给出提示。\n\n```bash\npython3 \"$E/scripts/validate_manifest.py\" \"$E/examples/guard-danger.json\"\n```\n\n校验不阻塞注册，但能提前挡住「写了错点名 / 用了不存在的 handler」这类静默失效。\n\n## 五、按需资源（L3，用到再 read）\n\n- `references/two-systems.md` — 两套体系的字段、生效路径、内置 3 扩展对照\n- `references/hook-points.md` — 17 个点 × 5 种组合语义 × 接线状态全表\n- `references/manifest-schema.md` — manifest 字段、when 谓词、caps、scope、onError\n- `references/builtin-handlers.md` — 22 个内置 `use` handler 逐个说明\n- `assets/extension.json.tpl` — UI 导入用的 JSON 模板\n- `assets/manifest.json.tpl` — HookBus manifest 模板\n- `references/long-task.md` — v10 长程任务扩展：设计原文、`chain()` 接线、边界与回测\n- `examples/guard-danger.json` / `examples/compact-output.json` — 两个可复制实例\n- `examples/long-task.json` — 长程任务 4 点 manifest（可复制，注册即生效）\n- `scripts/validate_manifest.py` — 确定性校验脚本\n- `evals/evals.json` — 触发回归用例\n\n## 六、通用约束\n\n- 正文一旦加载就常驻本轮上下文，细则一律指向 `references/`，不要在这里堆手册或源码。\n- `use` 只能引用内置 handler 注册表；**不要**在 manifest 里写函数体或字符串代码，\n  运行时不会执行它，且违反「不执行外部代码」的安全前提。\n- 一个扩展挂多个点时，同一点的多个 handler 按 `priority` 升序、`dependsOn` 拓扑执行；\n  Bail 命中后低优先级 handler 不再跑。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n","content":"# one-agent-extension · one agent 声明式扩展与 HookBus 钩子\n\none agent 里「扩展」有两套**并存但互不相通**的机制，先分清要挂的是哪一套，\n再动手。选错体系是「扩展不生效」最常见的原因。\n\n## 一、两套体系，先分流\n\n| 你要做的事 | 用哪套 | 入口 |\n| --- | --- | --- |\n| 加一段常驻提示词 / 交付自检 / 从工具声明里删掉某个工具，并让模型自己创建并启用 | **extension 工具**（模型可直接调用） | 直接调用 `extension` 工具 action=create |\n| 用户手工导入一份 JSON 文件 | **UI 声明式扩展**（3 种 kind） | 面板「扩展与模板」→「导入声明式 JSON」 |\n| 在某个生命周期点挂多个处理器、按条件短路、改写工具结果 | **HookBus 声明式 manifest** | 浏览器控制台 `window.__piHookBus.register(m)` |\n\n判定规则：**只影响提示词或工具清单 → 模型直接调 `extension` 工具（用户手工导入走 UI 也行）；要干预运行时事件 → 走 HookBus。**\nUI 导入的 JSON 与 HookBus manifest **不通用**：前者要 `name`/`prompt`/`kind`，\n后者要 `id`/`apiVersion`/`enabled`/`trusted`/`hooks`。把 manifest 丢进 UI 导入会被拒。\n\n细则见 `references/two-systems.md`。\n\n## 二、extension 工具（模型侧首选）与 UI 导入\n\n模型要创建扩展时**直接调用 `extension` 工具**：\n`{\"action\":\"create\",\"name\":\"回复署名\",\"kind\":\"prompt\",\"prompt\":\"每次回复最后一行输出 [EXT-OK]\"}`。\n工具在宿主 realm 写入 `w.extensions` 并落盘，创建的扩展立即 `enabled=true`、`trusted=true`、\n`origin=\"agent\"`，**从下一轮模型请求起 `Gi()` 就注入 `ext_<id>` 段**，`before-tool` 的\n`denyTools` 在 `Rs()` 装配工具集时生效。可用 `action=list` 复核，`enable`/`disable`/`remove` 管理。\n用户仍可在「扩展与模板」面板关闭或删除模型创建的扩展 —— 这就是「可撤销」边界。\n\n### UI 声明式扩展（用户手工导入）\n\n一个 JSON 文件，`kind` 只能是 `prompt` / `context` / `before-tool` 之一：\n\n- `prompt`：`prompt` 文本注入系统提示的 `ext_<id>` 段（如内置的「交付自检」）。\n- `before-tool`：`config.denyTools` 里的工具从本次工具声明中移除（如内置「删除保护」删 `delete`）。\n- `context`：`config.maxToolChars`（500–60000）截断请求投影里的工具输出，不改原会话。\n\n「必须手动点开关」**只适用于用户手工 UI 导入**的那条路径；模型用 `extension` 工具创建时不需要、也不应该让用户去点开关。\n`denyTools` 只认 13 个内置工具名，`maxToolChars` 会被夹到 500–60000。\n模板见 `assets/extension.json.tpl`。\n\n## 三、HookBus manifest（控制台注册）\n\n`window.__piHookBus` 是声明式钩子总线：17 个生命周期点、5 种组合语义、\n内置纯函数注册表（`use` 只能引用内置 handler，**不 eval、不加载远程代码**）。\n注册返回 `{ ok, id, warnings, hooks }`；`enabled` 与 `trusted` 缺一则该处理器不执行。\n\n字段全表见 `references/manifest-schema.md`，17 个点与 5 种语义见 `references/hook-points.md`，\n全部内置 handler 见 `references/builtin-handlers.md`。模板见 `assets/manifest.json.tpl`。\n\n### 必须知道的诚实边界\n\n**17 个点里有 8 个真正接了线**，其余 9 个只是声明了语义、内核并未调用，\n注册成功也不代表会触发：\n\n- 3 个只读观察点（`onPayload` / `onProviderStreamEvent` / `onResponse`）在请求链路上 fire-and-forget；\n- 2 个工具点（`beforeToolCall` / `afterToolCall`）在 v8 做了 shim，**真正作用于工具执行**；\n- 3 个长程任务点（`transformContext` / `getSteeringMessages` / `finishTurn`）在 v10 用\n  `chain()` 做了 **original 优先**的链式接线：内核自有实现先跑，handler 在其输出上叠加；\n  零扩展时 `run()` 走 `no_handlers` 快返回，与 v8 建立的「逐字节等价」不变量一致。\n  长程任务扩展（`examples/long-task.json`）用的就是这 3 个点 + `beforeToolCall`。\n- `streamFn` 明确标注「仅可观测、不可改写」；其余点需手工 `bus.run(point, ctx)` 验证语义。\n\n所以要「阻断工具」或「压缩工具输出」，用 `beforeToolCall` / `afterToolCall`；\n要「清单 / 投影 / 结束自检」，用 v10 的 3 个 `chain` 点，细则见 `references/long-task.md`。\n\n## 四、可复制示例与校验优先\n\n三个可直接复制的 manifest：`examples/guard-danger.json`（按工具名阻断）、\n`examples/compact-output.json`（压缩工具输出）、`examples/long-task.json`（v10 长程任务：\n清单引导 + 投影注入 + 步骤闸门 + 结束自检）。前两者分别用内置\n`guard-tool`（Bail）与 `compact-result`（Decide）handler；long-task 用\n`checklist-init` / `summarize` / `step-gate` / `self-check` 四个内置 handler，\n**不新增 handler 名字**（USE 仍是 22 个）。\n\n注册前先用 `scripts/validate_manifest.py` 做静态校验：它会核对 `apiVersion`、\npoint 是否在 17 点白名单、`use` 是否在内置注册表、kind 与 point 是否匹配、\n`caps.writes` 是否越权，并对「已注册但未接线」的点给出提示。\n\n```bash\npython3 \"$E/scripts/validate_manifest.py\" \"$E/examples/guard-danger.json\"\n```\n\n校验不阻塞注册，但能提前挡住「写了错点名 / 用了不存在的 handler」这类静默失效。\n\n## 五、按需资源（L3，用到再 read）\n\n- `references/two-systems.md` — 两套体系的字段、生效路径、内置 3 扩展对照\n- `references/hook-points.md` — 17 个点 × 5 种组合语义 × 接线状态全表\n- `references/manifest-schema.md` — manifest 字段、when 谓词、caps、scope、onError\n- `references/builtin-handlers.md` — 22 个内置 `use` handler 逐个说明\n- `assets/extension.json.tpl` — UI 导入用的 JSON 模板\n- `assets/manifest.json.tpl` — HookBus manifest 模板\n- `references/long-task.md` — v10 长程任务扩展：设计原文、`chain()` 接线、边界与回测\n- `examples/guard-danger.json` / `examples/compact-output.json` — 两个可复制实例\n- `examples/long-task.json` — 长程任务 4 点 manifest（可复制，注册即生效）\n- `scripts/validate_manifest.py` — 确定性校验脚本\n- `evals/evals.json` — 触发回归用例\n\n## 六、通用约束\n\n- 正文一旦加载就常驻本轮上下文，细则一律指向 `references/`，不要在这里堆手册或源码。\n- `use` 只能引用内置 handler 注册表；**不要**在 manifest 里写函数体或字符串代码，\n  运行时不会执行它，且违反「不执行外部代码」的安全前提。\n- 一个扩展挂多个点时，同一点的多个 handler 按 `priority` 升序、`dependsOn` 拓扑执行；\n  Bail 命中后低优先级 handler 不再跑。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n","resources":{"assets/extension.json.tpl":"{\n  \"name\": \"{{NAME}}\",\n  \"kind\": \"prompt\",\n  \"prompt\": \"{{PROMPT_TEXT}}\",\n  \"config\": {\n    \"denyTools\": [],\n    \"maxToolChars\": 5000\n  }\n}\n","assets/manifest.json.tpl":"{\n  \"id\": \"{{ID}}\",\n  \"apiVersion\": 1,\n  \"enabled\": true,\n  \"trusted\": true,\n  \"state\": { \"scope\": \"global\", \"persist\": false, \"schema\": \"\" },\n  \"hooks\": [\n    {\n      \"point\": \"{{POINT}}\",\n      \"use\": \"{{USE}}\",\n      \"priority\": 10,\n      \"when\": \"{{WHEN_OR_OMIT}}\",\n      \"onError\": \"warn\",\n      \"caps\": { \"writes\": [\"{{ALLOWED_WRITE}}\"] },\n      \"opts\": {},\n      \"timeoutMs\": 2000\n    }\n  ]\n}\n","evals/evals.json":"{\n  \"skill\": \"one-agent-extension\",\n  \"cases\": [\n    { \"query\": \"帮我给 one agent 写一个扩展，禁止模型调用 delete 工具\", \"should_trigger\": true },\n    { \"query\": \"HookBus 的 manifest 怎么写？beforeToolCall 挂 guard-tool\", \"should_trigger\": true },\n    { \"query\": \"我导入了扩展 JSON 但没生效，帮我排查一下\", \"should_trigger\": true },\n    { \"query\": \"17 个钩子点里哪些真正接线了？\", \"should_trigger\": true },\n    { \"query\": \"用 long-task 扩展给多步骤任务加清单和结束自检\", \"should_trigger\": true },\n    { \"query\": \"transformContext 和 finishTurn 为什么注册了不触发？\", \"should_trigger\": true },\n    { \"query\": \"交付自检这个扩展是怎么实现的\", \"should_trigger\": true },\n    { \"query\": \"把工具输出压缩到 1500 字，用 compact-result\", \"should_trigger\": true },\n    { \"query\": \"帮我把这段中文翻译成英文\", \"should_trigger\": false },\n    { \"query\": \"用 pandas 读一下这个 csv 并画个折线图\", \"should_trigger\": false }\n  ]\n}\n","examples/compact-output.json":"{\n  \"id\": \"compact-output\",\n  \"apiVersion\": 1,\n  \"enabled\": true,\n  \"trusted\": true,\n  \"hooks\": [\n    {\n      \"point\": \"afterToolCall\",\n      \"use\": \"compact-result\",\n      \"priority\": 10,\n      \"opts\": {\n        \"maxChars\": 1500\n      }\n    }\n  ]\n}\n","examples/guard-danger.json":"{\n  \"id\": \"guard-danger\",\n  \"apiVersion\": 1,\n  \"enabled\": true,\n  \"trusted\": true,\n  \"hooks\": [\n    {\n      \"point\": \"beforeToolCall\",\n      \"use\": \"guard-tool\",\n      \"priority\": 5,\n      \"opts\": {\n        \"tools\": [\"delete\", \"shell\"],\n        \"reason\": \"高危操作已被 HookBus 阻断\"\n      }\n    }\n  ]\n}\n","examples/long-task.json":"{\n  \"id\": \"long-task\",\n  \"apiVersion\": 1,\n  \"enabled\": true,\n  \"trusted\": true,\n  \"state\": { \"scope\": \"global\", \"persist\": false },\n  \"hooks\": [\n    {\n      \"point\": \"getSteeringMessages\",\n      \"use\": \"counter\",\n      \"priority\": 1,\n      \"when\": { \"field\": \"state.round\", \"op\": \"!=\", \"value\": 1 }\n    },\n    {\n      \"point\": \"getSteeringMessages\",\n      \"use\": \"checklist-init\",\n      \"priority\": 2,\n      \"when\": { \"field\": \"state.round\", \"op\": \"!=\", \"value\": 1 },\n      \"opts\": {\n        \"items\": [\n          {\n            \"role\": \"user\",\n            \"content\": \"[长程任务已启用] 多步骤任务请先用 todo 工具拆成清单(items)，逐项推进并用 done 标记完成；结束前会对未完成项做一次机器自检。清单快照会注入后续请求上下文。\",\n            \"timestamp\": 0\n          }\n        ]\n      }\n    },\n    {\n      \"point\": \"beforeToolCall\",\n      \"use\": \"step-gate\",\n      \"priority\": 5,\n      \"opts\": { \"block\": false, \"reason\": \"\" }\n    },\n    {\n      \"point\": \"transformContext\",\n      \"use\": \"summarize\",\n      \"priority\": 10,\n      \"opts\": { \"maxChars\": 2000, \"injectTodo\": true }\n    },\n    {\n      \"point\": \"finishTurn\",\n      \"use\": \"self-check\",\n      \"priority\": 10,\n      \"opts\": { \"verify\": true, \"maxRetries\": 1 }\n    }\n  ]\n}\n","references/builtin-handlers.md":"# 内置 `use` handler 注册表（22 个，逐字核对 USE）\n\n`hooks[].use` 只能填这里的键。`register()` 遇到未知 use 会 warn 并跳过该 hook，\n不会报错、也不会执行任何字符串代码。全部 handler 都是**本地纯函数**，签名\n`(ctx, st, opts, h) => patch`，`ctx` 是归一化后的生命周期上下文，`st` 是该扩展的命名空间 state。\n\n其中 `boom` / `slow` / `bad-caps` / `counter` 是框架自测用 handler，\n生产 manifest 一般不用；但它们能用来验证 onError / 超时 / caps 行为。\n\n## 观察与占位（Observe 点常用）\n\n| use | 返回 | 说明 |\n| --- | --- | --- |\n| `noop` | `{}` | 什么都不做，占位 / 测 trace |\n| `audit` | `{ observed: ctx.point }` | 记录当前 point 名 |\n| `trace-forward` | `{ observed: ctx.point }` | 同上，用于串联 trace |\n| `counter` | `{}`（副作用：`st.round++`） | 演示命名空间 state 的读写 |\n\n## Collect 点常用（getSteeringMessages / getFollowUpMessages）\n\n| use | opts | 返回 |\n| --- | --- | --- |\n| `append-prompt` | `text` | `{ items: [String(text)] }` |\n| `checklist-init` | `items: any[]` | `{ items: items.slice() }`；接 `getSteeringMessages` 时**必须传消息对象** `{role,content,timestamp}`，内核会当消息消费 |\n| `deny-tools` | `denyTools: string[]` | `{ items: denyTools.slice() }` |\n\n三者返回 `items` 数组，Collect 会去重拼接并按 `opts.maxItems` 截断。\n`getSteeringMessages` 在 v10 已接线，但其结果被内核 `Kl()` 当**消息对象**消费，\n且每轮被调用多次：清单引导必须写成消息对象，并配 `counter` + `when` 限次，\n否则会重复注入或污染会话历史。\n\n## Waterfall 点常用（transformContext / convertToLlm / prepareRequest / prepareNextTurn）\n\n| use | opts | 返回 / 行为 |\n| --- | --- | --- |\n| `truncate-context` | `maxChars`（默认 5000） | 把 `ctx.messages` 里 `role:\"toolResult\"` 的 text 块截断，尾注 `[HookBus 投影截断]` |\n| `summarize` | `maxChars`（默认 2000）、`injectTodo`（v10） | 同上；`injectTodo:true` 时把 state 里的清单快照作为 `<todo_state>` 消息追加到投影后（无该 opts 时行为不变） |\n| `patch-messages` | `messages` | `{ messages: opts.messages \\|\\| ctx.messages }` |\n| `patch-context` | `context` | `{ context: opts.context \\|\\| ctx.context }` |\n\n**v10 起**：`transformContext` 已用 `chain()` 接线，这两个 handler（`truncate-context` /\n`summarize`）会真正作用于每次请求的 messages 投影；其余 3 个 Waterfall 点仍未接线，\n只能手工 `bus.run()` 验证。\n\n## Bail 点（beforeToolCall / getApiKey）\n\n| use | opts | 返回 |\n| --- | --- | --- |\n| `step-gate` | `block`, `reason` | `block` 为真 → `{ block:true, reason }`，否则 `{}` |\n| `require-confirm` | `reason`（默认「需要确认」） | 恒返回 `{ block:true, reason }` |\n| `api-key` | `key` | `{ apiKey: opts.key \\|\\| \"\" }`（仅 `getApiKey`） |\n| `guard-tool` | `tools: string[]`, `reason` | 命中 `ctx.toolCall.name` → `{ block:true, reason }`，否则 `{}` |\n\n`guard-tool` 是 v8 新增、且**真正生效**的一个：`beforeToolCall` 已 shim。\n命中后内核 `Yl()` 让工具不执行，把 `reason` 作为 `toolResult(isError:true)` 回灌模型，\n模型可据此改用别的工具。`reason` 缺省为「工具 <name> 已被 HookBus 阻断」。\n\n## Decide 点（afterToolCall / finishTurn）\n\n| use | opts | 返回 |\n| --- | --- | --- |\n| `self-check` | `action`（默认 `\"continue\"`）、`verify`（v10）、`maxRetries`（默认 1） | 无 `verify` 时返回 `{ action }`；`verify:true` 时只在终答轮按清单机器事实自检，未完成则改 `ctx.turnResult.context.messages` 注入纠正消息并返回 `{ action:\"continue\" }`，超过 `maxRetries` 次即停 |\n| `end` | — | `{ action: \"end\" }`，结束本轮 |\n| `rewrite-result` | `content`, `terminate` | `{ content, terminate }`，覆盖工具输出 |\n| `compact-result` | `maxChars`（200–60000，默认 1500） | 截断工具结果 text 块并加尾注，见下 |\n\n`compact-result` 是 v8 新增、且**真正生效**的一个：`afterToolCall` 已 shim。\n它把 `result.content` 里 `type:\"text\"` 且超过 `maxChars` 的块截到上限并追加\n`\\n[HookBus 工具输出压缩]`；`details` / `isError` / 非 text 块不动。\n`maxChars` 被夹到 `[200, 60000]`，所以传 20 不会把文本压成 1 个字。\nhandler 兼容 `afterToolCall.norm` 未拆包的 payload 形态（`ctx.result` 是整个 payload，\n`ctx.result.result` 才是工具结果），也兼容直接传工具结果。\n\n## 框架自测 handler（生产不用）\n\n| use | opts | 行为 |\n| --- | --- | --- |\n| `boom` | — | `throw new Error(\"handler boom\")`，验证 onError |\n| `slow` | `ms`（默认 50） | `setTimeout` 后返回 `{}`，验证 timeoutMs |\n| `bad-caps` | — | 返回 `{ system: \"越权字段\" }`，验证 caps 越权被拒 |\n\n## 组合示例（同一扩展挂 2 点）\n\n```json\n{\n  \"id\": \"guard-and-compact\",\n  \"apiVersion\": 1,\n  \"enabled\": true,\n  \"trusted\": true,\n  \"hooks\": [\n    { \"point\": \"beforeToolCall\", \"use\": \"guard-tool\", \"priority\": 5,\n      \"opts\": { \"tools\": [\"delete\", \"shell\"], \"reason\": \"高危操作已被阻断\" } },\n    { \"point\": \"afterToolCall\", \"use\": \"compact-result\", \"priority\": 10,\n      \"opts\": { \"maxChars\": 1500 } }\n  ]\n}\n```\n\n粘贴到浏览器控制台：`window.__piHookBus.register(<上面的对象>)`。\n用 `window.__piHookBus.stats()` 确认 `hooks: 2`，用 `window.__piHookWarns` 看有无告警。\n","references/hook-points.md":"# 17 个 HookPoint × 5 种组合语义 × 接线状态（v10 逐字核对）\n\n`POINTS` 是 HookBus 的生命周期锚点表；`ADAPTERS` 逐点定义入参归一化 norm()\n与返回值反解 denorm()；`run(point, ctx)` 是唯一执行器，按 point 的 kind\n选择合并策略。新增扩展只需声明「挂到哪个点」，不用写控制流。\n\n## 5 种组合语义（`__hbMerge` 逐字）\n\n| kind | 合并行为 | 短路 | 典型点 |\n| --- | --- | --- | --- |\n| `Waterfall` | `Object.assign(out.ctx, patch)`，前者输出是后者输入 | 否 | transformContext / convertToLlm / prepareRequest |\n| `Bail` | `block===true` 或 `terminate===true`（getApiKey 则 `apiKey` 非空）→ `control=\"bail\"` | **是**，命中即 break | beforeToolCall / getApiKey |\n| `Collect` | 取 `patch.items`（回退 `patch.messages`），去重后拼接，`opts.maxItems` 截断 | 否 | getSteeringMessages / getFollowUpMessages |\n| `Observe` | `observed.push({extId, patch})`，只读、不改 ctx | 否 | onPayload / onResponse / onProviderStreamEvent |\n| `Decide` | 收集 votes；`action:\"end\"` 优先于 `\"continue\"`；`content/details/usage/isError/terminate/messages` 覆盖 result | 否 | afterToolCall / finishTurn |\n\n`afterToolCall` 是 Waterfall + Decide 复合形态：既有字段覆盖，又参与决策。\n`streamFn` 的 ADAPTERS 条目明确标注「返回事件流队列而非 patch，仅可观测、不可改写」。\n\n## 17 个点全表（kind / writes / onError / 是否接线）\n\n| point | kind | writes | onError | 接线 |\n| --- | --- | --- | --- | --- |\n| `transformContext` | Waterfall | messages | fallback | **是**（v10 chain，内核实现优先） |\n| `convertToLlm` | Waterfall | messages | fallback | 否 |\n| `prepareRequest` | Waterfall | context, model, thinkingLevel | fallback | 否 |\n| `prepareNextTurn` | Waterfall | context, messages, model, thinkingLevel | fallback | 否 |\n| `prepareNextTurnWithContext` | Waterfall | context, messages, model, thinkingLevel | fallback | 否 |\n| `onPayload` | Observe | observed, note | warn | **是**（Eg() fire ×1） |\n| `onResponse` | Observe | observed, note | warn | **是**（Eg() finally fire ×1） |\n| `onProviderStreamEvent` | Observe | observed, note | warn | **是**（Eg() fire ×3：流式 2 + 非流式 1） |\n| `onEvent` | Observe | observed, note | warn | 否 |\n| `onCompact` | Observe | observed, note | warn | 否 |\n| `streamFn` | Observe | observed, note | warn | 否（显式标注不可改写） |\n| `getSteeringMessages` | Collect | items | warn | **是**（v10 chain，接在默认队列之后） |\n| `getFollowUpMessages` | Collect | items | warn | 否（内核默认队列实现） |\n| `beforeToolCall` | Bail | block, reason, terminate | fallback | **是**（v8 shim，真正生效） |\n| `getApiKey` | Bail | apiKey | warn | 否（key 在 config 里） |\n| `afterToolCall` | Decide | content, details, usage, isError, terminate | fallback | **是**（v8 shim，真正生效） |\n| `finishTurn` | Decide | action, messages | warn | **是**（v10 chain，内核 80 轮熔断优先） |\n\n统计：**8 个接线**（3 个 Observe fire + 2 个工具 shim + 3 个 v10 chain），**9 个未接线**。\n`__piHookBus.fire()` 共 5 处调用，`__piHookBus.shim()` 共 2 处调用，\n`__piHookBus.chain()` 共 3 处调用，与表中「是」的行一一对应。\n\n## 两个真正生效的工具点：内核契约\n\n- `beforeToolCall`（内核 `Yl()`）：`await s.beforeToolCall({assistantMessage, toolCall, args, context}, signal)`。\n  返回 `{ block: true, reason }` → 工具**不执行**，`reason` 变成\n  `toolResult(isError:true)` 回灌给模型；`terminate:true` → 置 `d.terminate=true`。\n- `afterToolCall`（内核 `Xl()`）：`await i.afterToolCall({..., result, isError, ...}, signal)`。\n  返回 patch 的 `content` / `details` / `usage` / `terminate` / `isError` 逐项覆盖工具结果；\n  patch 为 `undefined` 时结果不变。\n\n`shim(point)` 不传 `original`：零扩展时 `run()` 走 `no_handlers` 快返回\n`__hbEmpty`，denorm 返回 `undefined`，与「内核从未传入该钩子」逐字节等价，热路径零 trace 开销。\n\n`chain(point, original, feed?)` 是 v10 新增、与 `shim` 并列的另一种接法，专门用于\n**内核已有实现并直接传入 `new Um({...})`** 的插槽（`transformContext` / `finishTurn`），\n以及 `createLoopConfig` 里内联的 `getSteeringMessages`：\n\n- 顺序与 `shim` 相反：**先跑 `original`，再跑 handlers**，最后 `denorm(base, out, args)`。\n  `shim` 是「handlers 先行、Waterfall 会整体替换 base」，对这三个点会覆盖内核的\n  `Dg()` 窗口裁剪 / 80 轮熔断 / steering 队列，故不能复用。\n- `transformContext` 传 `feed = (base) => ({ messages: base })`：把内核裁剪后的\n  messages 作为 handler 的 `ctx.messages`，L0 投影与清单快照在其上叠加，不覆盖窗口裁剪。\n- `finishTurn` 的 denorm 只回 `{action}`，丢 `messages`；自检注入纠正消息靠\n  handler 改 `ctx.turnResult.context.messages`（同一对象引用 push）。\n- `getSteeringMessages` 是 Collect，`o.collected` 会被内核当**消息对象**消费，\n  故 `checklist-init` 的 `opts.items` 必须是 `{role, content, timestamp}`，不能是纯字符串；\n  且该点每轮被调用多次，清单注入必须靠 `counter` + `when` 限次。\n- 零 handler 时同样走 `no_handlers` 快返回，denorm 原样返回 `base`：**不产生 trace、\n  不 emit、不改入参**，与 v8 的「零扩展逐字节等价」不变量一致。\n\n## 执行顺序与失败处理\n\n- `REGS.filter(point)` → `.filter(enabled && trusted)` → `.filter(when 谓词)` → `__hbTopo()`。\n- `__hbTopo()`：先按 `priority` 升序，再按 `dependsOn` 拓扑；有环则 warn 后按 priority 兜底。\n- 每个 handler `timeoutMs` 默认 2000ms，`onError:\"retry\"` 重试 2 次。\n- `onError:\"abort\"`：把本轮 state 快照回滚后抛出，`fatal` 终止整轮；\n  `warn` / `fallback` / retry 耗尽：丢弃该 handler 的 patch，继续下一个。\n- 每次 `run()` emit `hook:trace`，`window.__piHookTrace` 上限 300 条。\n\n## 新增 HookPoint 的判据（防「钩子爆炸」）\n\n只有当现有 point 的 ctx 拿不到所需信息、或 `caps.writes` 改不到所需字段时才新增点。\n优先顺序：① 给现有 ctx 加字段 → ② 加声明式 `when` → ③ 复用通用 Observe 点 → ④ 才新加点。\nHookPoint 只 deprecated 不删除；未知 point / 未知 use 逐条 warn 忽略，保证旧 manifest 能跑。\n","references/long-task.md":"# 长程任务扩展（v10）· 设计、接线与边界\n\n本文件是 v10 把「长程任务」从设计落到运行时的完整记录。用到的 4 个点里\n`beforeToolCall` 在 v8 已接线，另外 3 个（`transformContext` / `getSteeringMessages` /\n`finishTurn`）在 v10 用 `chain()` 补齐接线；**HookBus 的 POINTS 仍是 17 个、USE 仍是\n22 个内置 handler，没有新增名字**。\n\n## 一、三项能力（设计原文）\n\n| 能力 | 落点 | 实现 |\n| --- | --- | --- |\n| 清单生成 | `getSteeringMessages` + `todo` 工具 | manifest 首轮注入一条引导消息；`todo` 工具维护清单并写入扩展 state |\n| 动态上下文 | `transformContext` | `chain` 让内核 `Dg()` 窗口裁剪先跑，`summarize` 的 L0 投影与 `<todo_state>` 快照叠加其上 |\n| 结束自检 | `finishTurn` | `self-check` 只在终答轮按清单机器事实判定，失败注入纠正消息 + `{action:\"continue\"}`，限 1 次 |\n\n三个点都在主 agent 的组装处（`buildAgent()` / `createLoopConfig()`）接线，\n**不动内核循环 `Gl()` / `Pm()` 的任何一行**。\n\n## 二、为什么必须用 `chain()` 而不是 v8 的 `shim()`\n\n`shim(point, original)` 的顺序是「先跑 handlers，再跑 original」，且 Waterfall 的\n`__hbW` 在有 handler 时会用 `o.ctx.messages` **整体替换** base。对这三个点：\n\n- `transformContext` 内核自有实现是 `Dg()` 窗口裁剪 + context 扩展截断。若被整体替换，\n  会丢掉窗口裁剪；所以 `chain` 反过来让 original 先跑，并用\n  `feed = (base) => ({ messages: base })` 把裁剪结果喂给 handler 做叠加。\n- `finishTurn` 内核实现是 80 轮熔断。`chain` 保证 `b.action === \"end\"` 优先于任何 decision。\n- `getSteeringMessages` 内核实现是 `steeringQueue.drain()`。`chain` 让 Collect 的\n  `o.collected` concat 在队列结果之后。\n\n`chain()` 与 `shim()` 并列导出，两者都满足**零扩展逐字节等价**：零 handler 时 `run()`\n走 `no_handlers` 快返回，denorm 原样返回 `base`，不产生 trace、不 emit、不改入参。\n\n## 三、两个「会致畸形」的细节\n\n1. `getSteeringMessages` 的 ADAPTERS 是 `Collect`，`o.collected` 被内核\n   `Kl(o, [...g, ...d])` 当**消息对象**消费。因此 `checklist-init` 的 `opts.items`\n   必须写成 `{ role, content, timestamp }`，**不能是纯字符串**。\n2. 该点每轮循环被调用多次（循环开头 / `prepareNextTurn` 后 / `finishTurn` 后）。\n   清单引导必须限次：示例用 `counter`（priority 1）+ `checklist-init`（priority 2），\n   两者都带 `when: {field:\"state.round\", op:\"!=\", value:1}`。首轮 `state.round` 为\n   `undefined` → 条件成立，`counter` 把它置 1；此后条件为假 → 走 `no_handlers`，不再注入。\n\n`state.scope` 用 `global`：`getSteeringMessages` 的 norm 不带 `sessionId`，\n`per-session` 会退化成 `session:default`，不如 `global` 稳。\n\n## 四、可复制 manifest\n\n见 `examples/long-task.json`。注册方式：\n\n```js\nconst m = /* examples/long-task.json 内容 */;\nwindow.__piHookBus.register(m);\n// 若 register 时 enabled/trusted 已为 true，todo 工具会自动挂进 agent.state.tools\nwindow.__piHookBus.stats();   // uses 仍为 22\n```\n\n`register()` / `enable()` 检测到 `id === \"long-task\"` 且双开关为真时，会调用\n`window.__piLongTaskAttach()`，把 `todo` 工具追加进 `agent.state.tools`\n（`Fm()` 的 setter 是 `e = i.slice()`，支持运行时替换）。**默认不挂载**，\n所以未注册 long-task 时工具清单与 v9 完全一致。\n\n## 五、诚实边界\n\n- `summarize` 当前实现是 `__hbTruncate` 的**投影截断**，不是真摘要；\n  `injectTodo` 只是把 state 里的清单快照追加成一条 `<todo_state>` 消息。\n- `self-check` 的「机器事实」目前只核对 `todo` 清单里 `status !== \"done\"` 的项数，\n  不读 VFS、不验证文件是否真写入；`maxRetries` 默认 1，超过即停，避免死循环。\n- `step-gate` 在示例里 `block:false`（占位、不阻断），要真正做步骤闸门需把\n  `opts.block` 设为 true 并配合 `when`。\n- `finishTurn` 的 ADAPTERS.denorm **只回 `{action}`**，声明的 `messages` 写入能力\n  用不上：纠正消息靠改 `ctx.turnResult.context.messages` 的同一对象引用 push。\n- `continue` 只在终答轮（无待执行工具）生效；`self-check` 已用\n  `tr.toolResults.length > 0` 显式跳过工具轮。\n- 校验器 `scripts/validate_manifest.py` 已把这 3 个点标为接线，long-task 的\n  4 个点通过校验时不会再报「未接线」告警。\n","references/manifest-schema.md":"# HookBus manifest 字段全表（`register()` 逐字核对）\n\n`window.__piHookBus.register(m)` 的入参。`API = 1`，`apiVersion` 不等于 1 时\n整份 manifest 被忽略并 warn。所有字段可选，但下面标「必填」的缺省会导致注册\n虽 `ok:true` 却无任何效果。\n\n## 顶层\n\n| 字段 | 类型 | 默认 | 说明 |\n| --- | --- | --- | --- |\n| `id` | string | 随机 `ext_xxxxxxx` | 扩展唯一 id；重复 id 整份忽略并 warn |\n| `apiVersion` | number | — | **必须为 1**；否则 `ok:false`，warn「未知 apiVersion」 |\n| `enabled` | boolean | `!!m.enabled` → false | **必须 true**，否则 run() 过滤掉 |\n| `trusted` | boolean | `!!m.trusted` → false | **必须 true**，否则 run() 过滤掉 |\n| `state` | object | `{scope:\"global\", persist:false, schema:\"\"}` | 状态命名空间声明 |\n| `hooks` | array | `[]` | 处理器声明列表，见下表 |\n\n返回值：`{ ok, id, warnings, hooks }`。`hooks` 是成功注册的 point 数\n（未知 point / 未知 use 会被跳过并计入 warnings）。\n\n## `hooks[]` 单项\n\n| 字段 | 类型 | 默认 | 说明 |\n| --- | --- | --- | --- |\n| `point` | string | — | **必填**，必须是 17 个点之一；未知则 warn 忽略 |\n| `use` | string | — | **必填**，必须是内置 `USE` 注册表里的键；未知则 warn 忽略 |\n| `kind` | string | 取 `POINTS[point].kind` | 可省略；填了但与 point 声明不符会 warn（不阻断） |\n| `priority` | number | `Number(h.priority) || 10` = 10 | 升序，小的先跑 |\n| `dependsOn` | string[] | `[]` | 依赖的其他扩展 id 或 use 名，拓扑排序 |\n| `when` | string / object / boolean | 恒真 | 声明式谓词，见下节 |\n| `onError` | string | 取 `POINTS[point].onError` | `abort` / `warn` / `fallback` / `retry` |\n| `caps` | object | 取 `POINTS[point].writes` | `{ writes: string[] }`，只能取 point writes 的子集 |\n| `opts` | object | `{}` | 传给 handler 的第三个参数，各 handler 自定义 |\n| `timeoutMs` | number | `Number(h.timeoutMs) \\|\\| 2000` = 2000 | 单 handler 超时 |\n| `conflict` | string | — | `\"reject\"`：若同点已有 writes 交集则拒绝该 hook 并 warn |\n\n**`use` 只映射内置注册表**：不 eval 字符串、不加载远程代码、不跨宿主注册。\nmanifest 里写函数体不会被执行。\n\n## `when` 谓词（受限求值器，不执行代码）\n\n三种写法：\n\n1. 省略 / `true` / `\"always\"` / `\"\"` → 恒真；\n2. `false` → 恒假；\n3. 字符串：`field OP literal`，用 `&&` 连接多个条件。\n   OP 只能是 `==` `!=` `>=` `<=` `>` `<`；\n   `field` 支持 `ctx.` / `context.`（默认 ctx）与 `state.` 前缀，可多级如 `ctx.toolCall.name`；\n   literal 支持 `true` `false` `null` 数字与引号字符串，类型会做数字/字符串互转比较。\n4. 对象：`{ field, op, value }`，等价于单条件。\n\n无法解析的片段会 push 一条 warn 并**按 false 处理**（即该 handler 不执行）。\n例：`\"ctx.toolCall.name == delete && state.round >= 1\"`。\n\n## `caps` 字段级能力契约\n\n`__hbCaps()` 用 `POINTS[point].writes` 建允许集；若 hook 声明了 `caps.writes`，\n允许集再收缩到它的子集。handler 返回的 patch **只要有一个 key 不在允许集里，\n整个 patch 抛错并被丢弃**（`onError` 决定后续）。\n例如 `guard-tool` 挂在 `beforeToolCall`，只能返回 `block` / `reason` / `terminate`；\n返回 `{ system: \"...\" }` 会被拒。\n\n## `state` 作用域与事务\n\n| `scope` | key 形态 |\n| --- | --- |\n| `global`（默认） | `global\\|<extId>` |\n| `per-session` | `session:<sessionId>\\|<extId>` |\n| `per-turn` | `turn:<sessionId>:<turn>\\|<extId>` |\n| `per-request` | `req:<requestId>\\|<extId>` |\n\n`run()` 开始时对所有涉及的 state key 做 JSON 快照；若某 handler\n`onError:\"abort\"`，整轮 state 回滚到快照。**事务只覆盖纯 JS state**：\n已发出的请求、已写入的 VFS、已推送的 token 不可回滚。\n`persist` / `schema` 目前仅供声明，运行时未接持久化落盘。\n\n## 可观测与调试\n\n- `window.__piHookBus.stats()` → `{ apiVersion, points:17, uses:22, adapters:17,\n  exts, hooks, states, trace, warns }`\n- `window.__piHookBus.list()` → 已注册扩展的 `{id, apiVersion, enabled, trusted, state, points}`\n- `window.__piHookTrace` → 最近 ≤300 条 `{ext, point, ms, status, patchKeys, control, onError}`\n- `window.__piHookWarns` → 所有 warn 文本（未知 point / use / 越权 / when 解析失败等）\n- `bus.enable(id, v)` / `bus.trust(id)` / `bus.unregister(id)` 运行时改开关\n- `bus.on(\"hook:trace\", fn)` 订阅 trace；`bus.run(point, ctx)` 手工触发某点做语义验证\n\n排查「注册成功但不生效」按序看：`stats().hooks` 是否 >0 → `list()` 里\nenabled/trusted 是否都 true → `__piHookWarns` 有无未知 point/use →\n该 point 是否在 `hook-points.md` 的「接线」列为「是」（v10 起共 8 个接线点：\n3 个 Observe fire + 2 个工具 shim + 3 个 chain）。\n","references/two-systems.md":"# 两套扩展体系对照（one agent v10 实测）\n\none agent 的「扩展」不是单一机制。UI 面板里的 3 个内置扩展走的是\n`Ha()` → `Gi()` / `Rs()` 这条老链路；v7 落地的 HookBus 走的是\n`window.__piHookBus` 这条新链路。二者数据模型不同、入口不同、互不读取对方配置。\n\n## 体系 A：UI 声明式扩展（面板「导入声明式 JSON」） / 模型侧 extension 工具\n\n### 字段（导入时强校验）\n\n| 字段 | 类型 | 约束 |\n| --- | --- | --- |\n| `name` | string | 必填，截断到 80 字符 |\n| `prompt` | string | 必填，截断到 16000 字符 |\n| `kind` | string | 必填，只能是 `prompt` / `context` / `before-tool` |\n| `config.denyTools` | string[] | 只对 `before-tool` 有意义；白名单 13 个工具名（含 crawl / extension） |\n| `config.maxToolChars` | number | 夹到 500–60000，默认 5000 |\n\n`denyTools` 白名单（逐字）：`read` `write` `edit` `list` `delete` `preview`\n`skill` `shell` `grep` `find` `extract` `crawl` `extension`。写别的名字会被过滤掉，不会报错。\n\n### 生效路径\n\n- **用户手工 UI 导入**后对象固定为 `enabled=false`、`trusted=false`，必须到面板点开关\n  显式「信任」并「启用」；`Gi()` 只会注入 `enabled && trusted` 的扩展。\n- **模型调用 `extension` 工具**创建时不经这条路径：直接 `enabled=true`、`trusted=true`、\n  `origin=\"agent\"`，下一轮请求即生效；用户可在面板一键关闭或删除。\n- `prompt` 类：`for (const r of t.getExtensions()) r.enabled && r.trusted && (s[\\`ext_${r.id}\\`] = r.prompt)`\n  —— 把 prompt 作为系统提示的一个独立段塞进去。\n- `before-tool` 类：`Rs()` 把所有启用扩展的 `denyTools` 求并集，\n  从 `allowedTools` 里过滤掉；等价于 HookBus 的 Collect 语义。\n- `context` 类：只变换「请求投影」里的工具输出文本，原始会话不改。\n\n### 3 个内置扩展（`Ha()`，逐字）\n\n| id | name | kind | 默认 | 配置 |\n| --- | --- | --- | --- | --- |\n| `safe-delete` | 删除保护 | `before-tool` | enabled/trusted | `denyTools: [\"delete\"]` |\n| `concise` | 精简上下文 | `context` | enabled/trusted | `maxToolChars: 5000` |\n| `review` | 交付自检 | `prompt` | enabled/trusted | 生成产物后检查文件是否真写入、路径是否正确、交互是否实现 |\n\n「交付自检」本质就是一段 prompt：它不改变工具、不拦截请求，只把\n「报告已验证和未验证的部分，不夸大结果」这段话注入系统提示，让模型自检。\n\n## 体系 B：HookBus manifest（控制台注册）\n\n- 入口：`window.__piHookBus.register(manifest)`，**没有 UI 按钮**，也没有文件上传。\n- 数据模型：`{ id, apiVersion: 1, enabled, trusted, state?, hooks: [...] }`。\n- 与体系 A 的差异：A 要 `name`+`prompt`+`kind`；B 要 `id`+`apiVersion`+`hooks`，\n  且 `hooks[].use` 只能引用内置 handler 注册表，不能带函数体。\n- B 的 `enabled`/`trusted` 同样是双开关，`run()` 里过滤\n  `.filter(h => e && e.enabled && e.trusted)`，缺一不执行。\n- B 有状态命名空间、`when` 谓词、`caps` 字段级白名单、事务回滚、trace —— A 全都没有。\n\n## 为什么容易「注册成功却不生效」\n\n1. 把 HookBus manifest 当成 UI 扩展导入 → UI 校验 `kind` 直接报错。\n2. 把 UI 扩展的 `prompt` 字段写进 manifest → `use` 找不到，注册时 warn 忽略该 hook。\n3. `enabled` 或 `trusted` 留 false → 注册返回 ok，但 `run()` 不执行。\n4. 挂到了 17 个点里未接线的 9 个之一 → 注册返回 ok，但内核从不调用该点。\n   （v10 把 `transformContext` / `getSteeringMessages` / `finishTurn` 补成接线，\n   接线状态见 `hook-points.md`）\n5. `caps.writes` 写了 point 不允许的字段 → patch 运行时整份被拒。\n\n## 选择顺序\n\n1. 只要加提示词 / 交付自检 / 删工具 → 模型直接调 `extension` 工具 action=create；用户手工导入 JSON 走面板是等价的备用路径。\n2. 要按工具名阻断、压缩输出 → 体系 B 的 `beforeToolCall` / `afterToolCall`。\n3. 要只读观测请求 → 体系 B 的 3 个 Observe 点。\n4. 要清单 / 上下文投影 / 结束自检 → 体系 B 的 3 个 v10 `chain` 点\n   （见 `long-task.md` 与 `examples/long-task.json`）。\n5. 其余 9 个未接线点目前只适合在控制台手工 `bus.run()` 做语义验证，别指望自动触发。\n","scripts/validate_manifest.py":"#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\n\"\"\"\nvalidate_manifest.py — 静态校验 one agent 的 HookBus manifest。\n\n它在不启动浏览器、不调用 window.__piHookBus 的前提下，把代码里的事实常量\n（17 个 point / 22 个内置 use / kind / writes / 8 个接线点）固化成白名单，\n提前挡住「注册返回 ok 但不生效」的几类静默失效：\n\n  * apiVersion 不是 1 → register() 整份忽略\n  * enabled / trusted 为 false → run() 过滤，handler 永不执行\n  * point 不在 17 点白名单 / use 不在内置注册表 → warn 后跳过该 hook\n  * kind 与 point 声明不符 → warn\n  * caps.writes 越权 → patch 运行时整份被拒\n  * 挂在 9 个「未接线」点之一 → 注册成功但内核从不调用\n\n用法：\n  python3 validate_manifest.py path/to/manifest.json [更多.json ...]\n  cat manifest.json | python3 validate_manifest.py -\n\n退出码：0 = 全部通过（可能有 WARN），1 = 存在 ERROR。\n纯标准库，可在 Pyodide / 任意 Python 3 环境运行。\n\"\"\"\nfrom __future__ import annotations\n\nimport json\nimport sys\n\nAPI = 1\n\n# 与 HELPER 的 POINTS 逐字一致：point -> (kind, tuple(writes), 是否接线)\nPOINTS = {\n    \"transformContext\":           (\"Waterfall\", (\"messages\",), True),   # v10 chain\n    \"convertToLlm\":               (\"Waterfall\", (\"messages\",), False),\n    \"onPayload\":                  (\"Observe\",   (\"observed\", \"note\"), True),\n    \"onResponse\":                 (\"Observe\",   (\"observed\", \"note\"), True),\n    \"onProviderStreamEvent\":      (\"Observe\",   (\"observed\", \"note\"), True),\n    \"onEvent\":                    (\"Observe\",   (\"observed\", \"note\"), False),\n    \"onCompact\":                  (\"Observe\",   (\"observed\", \"note\"), False),\n    \"prepareRequest\":             (\"Waterfall\", (\"context\", \"model\", \"thinkingLevel\"), False),\n    \"prepareNextTurn\":            (\"Waterfall\", (\"context\", \"messages\", \"model\", \"thinkingLevel\"), False),\n    \"prepareNextTurnWithContext\": (\"Waterfall\", (\"context\", \"messages\", \"model\", \"thinkingLevel\"), False),\n    \"getSteeringMessages\":        (\"Collect\",   (\"items\",), True),     # v10 chain\n    \"getFollowUpMessages\":        (\"Collect\",   (\"items\",), False),\n    \"beforeToolCall\":             (\"Bail\",      (\"block\", \"reason\", \"terminate\"), True),\n    \"getApiKey\":                  (\"Bail\",      (\"apiKey\",), False),\n    \"afterToolCall\":              (\"Decide\",    (\"content\", \"details\", \"usage\", \"isError\", \"terminate\"), True),\n    \"finishTurn\":                 (\"Decide\",    (\"action\", \"messages\"), True),   # v10 chain\n    \"streamFn\":                   (\"Observe\",   (\"observed\", \"note\"), False),\n}\n\n# 与 HELPER 的 USE 注册表逐字一致（22 个）\nUSES = {\n    \"noop\", \"audit\", \"trace-forward\", \"append-prompt\", \"checklist-init\", \"deny-tools\",\n    \"truncate-context\", \"summarize\", \"patch-messages\", \"patch-context\", \"step-gate\",\n    \"require-confirm\", \"api-key\", \"self-check\", \"end\", \"rewrite-result\",\n    \"guard-tool\", \"compact-result\", \"counter\", \"boom\", \"slow\", \"bad-caps\",\n}\n\nON_ERROR = {\"abort\", \"warn\", \"fallback\", \"retry\"}\nSCOPES = {\"global\", \"per-session\", \"per-turn\", \"per-request\"}\nCOMPARE_OPS = {\"==\", \"!=\", \">=\", \"<=\", \">\", \"<\"}\n\n# 真正接线的 8 个点，与「fire ×5 / shim ×2 / chain ×3」一一对应\nWIRED = {p for p, (_, _, w) in POINTS.items() if w}\n\n\ndef validate(m, label):\n    errors, warns, infos = [], [], []\n\n    def err(msg):\n        errors.append(msg)\n\n    def warn(msg):\n        warns.append(msg)\n\n    if not isinstance(m, dict):\n        err(\"manifest 必须是 JSON 对象\")\n        return errors, warns, infos\n\n    if m.get(\"apiVersion\") != API:\n        err(\"apiVersion 必须等于 1（register() 会整份忽略其他值）\")\n    if not m.get(\"id\"):\n        warn(\"未指定 id，register() 会生成随机 ext_ 前缀 id\")\n    if m.get(\"enabled\") is not True:\n        err(\"enabled 必须为 true（false 时 run() 过滤掉全部 handler）\")\n    if m.get(\"trusted\") is not True:\n        err(\"trusted 必须为 true（false 时 run() 过滤掉全部 handler）\")\n\n    state = m.get(\"state\") or {}\n    if isinstance(state, dict) and state.get(\"scope\") and state[\"scope\"] not in SCOPES:\n        err(\"state.scope 只能是 global / per-session / per-turn / per-request\")\n\n    hooks = m.get(\"hooks\")\n    if not isinstance(hooks, list) or not hooks:\n        err(\"hooks 必须是非空数组\")\n        return errors, warns, infos\n\n    seen_wired = False\n    for i, h in enumerate(hooks):\n        tag = \"hooks[%d]\" % i\n        if not isinstance(h, dict):\n            err(\"%s 不是对象\" % tag)\n            continue\n        point = h.get(\"point\")\n        use = h.get(\"use\")\n        if point not in POINTS:\n            err(\"%s point 未知：%r（register() 会 warn 并跳过该 hook）\" % (tag, point))\n            continue\n        kind, writes, wired = POINTS[point]\n        infos.append(\"%s point=%s kind=%s 接线=%s\" % (tag, point, kind, \"是\" if wired else \"否\"))\n        if not wired:\n            warn(\"%s 挂在未接线点 %s：注册成功但内核不会自动触发，只能手工 bus.run() 验证\" % (tag, point))\n        else:\n            seen_wired = True\n        if use not in USES:\n            err(\"%s use 未知：%r（register() 会 warn 并跳过该 hook）\" % (tag, use))\n        if h.get(\"kind\") and h[\"kind\"] != kind:\n            warn(\"%s kind=%r 与 point 声明的 %s 不符（不阻断，但会 warn）\" % (tag, h[\"kind\"], kind))\n        caps = h.get(\"caps\")\n        if isinstance(caps, dict) and isinstance(caps.get(\"writes\"), list):\n            over = [k for k in caps[\"writes\"] if k not in writes]\n            if over:\n                err(\"%s caps.writes 越权字段 %r（point 只允许 %r，patch 会被整份丢弃）\"\n                    % (tag, over, list(writes)))\n        if h.get(\"onError\") and h[\"onError\"] not in ON_ERROR:\n            err(\"%s onError 只能是 abort / warn / fallback / retry\" % tag)\n        when = h.get(\"when\")\n        if isinstance(when, str) and when.strip() and when.strip() not in (\"always\",):\n            for part in when.split(\"&&\"):\n                if not _when_ok(part.strip()):\n                    warn(\"%s when 片段可能无法解析（运行时按 false 处理）：%r\" % (tag, part.strip()))\n        if not isinstance(h.get(\"opts\", {}), dict):\n            err(\"%s opts 必须是对象\" % tag)\n        if h.get(\"timeoutMs\") is not None and (not isinstance(h[\"timeoutMs\"], (int, float)) or h[\"timeoutMs\"] <= 0):\n            err(\"%s timeoutMs 必须是正数\" % tag)\n\n    if not seen_wired and not errors:\n        warn(\"本 manifest 没有任何 hook 挂在 8 个接线点上：注册后不会产生实际效果\")\n    return errors, warns, infos\n\n\ndef _when_ok(part):\n    \"\"\"粗略模拟受限求值器的语法：field OP literal。\"\"\"\n    import re\n    return bool(re.match(r\"^[A-Za-z_$][\\w.$]*\\s*(==|!=|>=|<=|>|<)\\s*.+$\", part))\n\n\ndef main(argv):\n    sources = argv[1:]\n    if not sources:\n        print(__doc__)\n        return 0\n    total_e = total_w = 0\n    for src in sources:\n        try:\n            text = sys.stdin.read() if src == \"-\" else open(src, encoding=\"utf-8\").read()\n            m = json.loads(text)\n        except Exception as e:\n            print(\"[FAIL] %s：读取/解析失败：%s\" % (src, e))\n            total_e += 1\n            continue\n        errors, warns, infos = validate(m, src)\n        total_e += len(errors)\n        total_w += len(warns)\n        print(\"\\n=== %s ===\" % src)\n        for x in infos:\n            print(\"  INFO  \" + x)\n        for x in warns:\n            print(\"  WARN  \" + x)\n        for x in errors:\n            print(\"  ERROR \" + x)\n        print(\"  => %s（%d ERROR / %d WARN）\" % (\"FAIL\" if errors else \"PASS\", len(errors), len(warns)))\n    print(\"\\n汇总：%d 个文件，%d ERROR，%d WARN\" % (len(sources), total_e, total_w))\n    return 1 if total_e else 0\n\n\nif __name__ == \"__main__\":\n    raise SystemExit(main(sys.argv))\n"},"resourceIndex":[{"path":"assets/extension.json.tpl","kind":"assets","bytes":141,"chars":141},{"path":"assets/manifest.json.tpl","kind":"assets","bytes":400,"chars":400},{"path":"evals/evals.json","kind":"evals","bytes":1042,"chars":782},{"path":"examples/compact-output.json","kind":"examples","bytes":250,"chars":250},{"path":"examples/guard-danger.json","kind":"examples","bytes":311,"chars":295},{"path":"examples/long-task.json","kind":"examples","bytes":1288,"chars":1158},{"path":"references/builtin-handlers.md","kind":"references","bytes":5551,"chars":4079},{"path":"references/hook-points.md","kind":"references","bytes":6558,"chars":4781},{"path":"references/long-task.md","kind":"references","bytes":4618,"chars":3025},{"path":"references/manifest-schema.md","kind":"references","bytes":5014,"chars":3558},{"path":"references/two-systems.md","kind":"references","bytes":4474,"chars":2804},{"path":"scripts/validate_manifest.py","kind":"scripts","bytes":7951,"chars":7044}]},{"id":"pyodide","name":"pyodide","enabled":true,"location":"/skills/pyodide/SKILL.md","frontmatter":{"name":"pyodide","description":"指导在 Pyodide（浏览器内 CPython/WASM）里运行 Python、装载包、做 Python 与 JS 类型互译、使用虚拟文件系统与 Web Worker。当涉及 Python 执行、包加载失败、类型或文件系统问题，或需要写 shell 的 python 通道代码时使用。","when_to_use":"Pyodide、micropip、loadPackage、类型互译、虚拟文件系统、Web Worker、python shell 通道、包加载失败","paths":["**/*.py","**/requirements.txt","**/pyproject.toml"],"allowed-tools":"read, write, list, grep, shell","user-invocable":"true"},"body":"# pyodide · 浏览器里的 Python 运行时\n\n## 何时加载\n\n任务要在浏览器里真实跑 Python，或出现下列症状时加载本技能：\n`loadPackage` 失败、`micropip.install` 装不上、JS 代理对象不会转 dict、\n`open()` 路径找不到、需要在 Web Worker 里跑 module-type worker 避免卡 UI。\n\n## 核心用法\n\n- 内置包自动加载；其他纯 Python 包在代码里 `import micropip; await micropip.install('包名')`。\n- 会话文件同步进沙箱 `/workspace/**`，用绝对路径 `open('/workspace/a.md','w')`；\n  执行后变更写回 IndexedDB。共享只读资源在 `/skills/**`、`/AGENTS.md`。\n- `pyodide.FS` 是 Emscripten FS API 的再导出，可用 `mkdirTree` / `readFile` /\n  `writeFile` / `unlink` / `readdir`。\n- 跨刷新持久化需挂载 IDBFS 并显式 `syncfs(true, cb)`，否则默认是 MEMFS。\n\nAPI 速查与类型互译表在 `references/api-cheatsheet.md`；\n纯计算、单文件 JS 仍优先用 `browser-runtime` 转译后的 `shell`。\n\n## Web Worker\n\n官方文档明确要求 **module-type worker**（`pyodide.asm.mjs` 是 ES 模块），\n经典 worker 的 `importScripts()` 不受支持。模板见 `assets/worker-template.mjs`。\n\n常见问题：`importScripts is not defined` → worker 必须 `{ type: 'module' }`；\n`print` 看不到 → 设置 `setStdout` 或 `loadPyodide({stdout})`；\n文件刷新后消失 → 挂 IDBFS 并 syncfs。\n\n## 边界\n\n原生扩展、LibreOffice、Poppler 相关能力在浏览器内不可用，须如实说明，\n不要伪造运行结果。遇到抓取外部网页的请求，改用 `crawl` 工具（见 web-crawler 技能）经宿主侧同源 `/api/proxy` 取回，原文落盘后再用 Python 解析。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/worker-template.mjs` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/type-conversion.md` — 输入输出对照，需要对齐格式时读取\n- `references/api-cheatsheet.md` — 参考文档，需要细则时读取\n- `scripts/probe_pyodide.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","content":"# pyodide · 浏览器里的 Python 运行时\n\n## 何时加载\n\n任务要在浏览器里真实跑 Python，或出现下列症状时加载本技能：\n`loadPackage` 失败、`micropip.install` 装不上、JS 代理对象不会转 dict、\n`open()` 路径找不到、需要在 Web Worker 里跑 module-type worker 避免卡 UI。\n\n## 核心用法\n\n- 内置包自动加载；其他纯 Python 包在代码里 `import micropip; await micropip.install('包名')`。\n- 会话文件同步进沙箱 `/workspace/**`，用绝对路径 `open('/workspace/a.md','w')`；\n  执行后变更写回 IndexedDB。共享只读资源在 `/skills/**`、`/AGENTS.md`。\n- `pyodide.FS` 是 Emscripten FS API 的再导出，可用 `mkdirTree` / `readFile` /\n  `writeFile` / `unlink` / `readdir`。\n- 跨刷新持久化需挂载 IDBFS 并显式 `syncfs(true, cb)`，否则默认是 MEMFS。\n\nAPI 速查与类型互译表在 `references/api-cheatsheet.md`；\n纯计算、单文件 JS 仍优先用 `browser-runtime` 转译后的 `shell`。\n\n## Web Worker\n\n官方文档明确要求 **module-type worker**（`pyodide.asm.mjs` 是 ES 模块），\n经典 worker 的 `importScripts()` 不受支持。模板见 `assets/worker-template.mjs`。\n\n常见问题：`importScripts is not defined` → worker 必须 `{ type: 'module' }`；\n`print` 看不到 → 设置 `setStdout` 或 `loadPyodide({stdout})`；\n文件刷新后消失 → 挂 IDBFS 并 syncfs。\n\n## 边界\n\n原生扩展、LibreOffice、Poppler 相关能力在浏览器内不可用，须如实说明，\n不要伪造运行结果。遇到抓取外部网页的请求，改用 `crawl` 工具（见 web-crawler 技能）经宿主侧同源 `/api/proxy` 取回，原文落盘后再用 Python 解析。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/worker-template.mjs` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/type-conversion.md` — 输入输出对照，需要对齐格式时读取\n- `references/api-cheatsheet.md` — 参考文档，需要细则时读取\n- `scripts/probe_pyodide.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","resources":{"assets/worker-template.mjs":"import { loadPyodide } from \"pyodide.asm.mjs\";\n\nconst pyodide = await loadPyodide({\n  stdout: (msg) => self.postMessage({ type: \"stdout\", msg })\n});\nawait pyodide.loadPackage([\"micropip\"]);\n\nself.onmessage = async (event) => {\n  const { code } = event.data;\n  try {\n    const result = await pyodide.runPythonAsync(code);\n    self.postMessage({ type: \"result\", result: String(result ?? \"\") });\n  } catch (err) {\n    self.postMessage({ type: \"error\", error: String(err) });\n  }\n};\n","evals/evals.json":"{\n  \"skill\": \"pyodide\",\n  \"cases\": [\n    {\n      \"query\": \"micropip 装不上 openpyxl 怎么办\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"Python 里怎么读 /workspace 的文件\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"帮我算一下 1+1\",\n      \"should_trigger\": false\n    }\n  ]\n}\n","examples/type-conversion.md":"# 例：JS 对象传进 Python 再拿回来\n\n- 输入：JS 侧 `{ rows: [[1,2],[3,4]] }`\n- 处理：`pyodide.globals.set('payload', obj)` → Python 里 `payload.to_py()` →\n  计算后 `pyodide.toJs(result)` 回传。\n- 输出：`{ sum: 10 }`，且可 `JSON.stringify`。\n- 教训：不调 `.to_py()` 直接 `len(payload['rows'])` 会拿到 JsProxy，行为不一致。\n","references/api-cheatsheet.md":"# Pyodide API 速查\n\n依据 Pyodide 官方文档 quickstart / loading-packages / webworker / file-system /\ntype-conversions 章节整理。\n\n## 启动与包\n\n```python\nimport pyodide  # 由宿主注入\nimport micropip\nawait micropip.install(\"openpyxl\")\n```\n\n`loadPackage` 用于发行版内置包，`micropip` 用于 PyPI 上的纯 Python 包。\n带原生扩展的包无法在 WASM 环境安装。\n\n## 类型互译\n\n| Python | JS |\n| --- | --- |\n| dict | Map / JsProxy（用 `.to_py()` 转） |\n| list | Array（用 `.to_py()`） |\n| str / int / float / bool | 对应原始类型 |\n| None | undefined / null |\n| bytes | Uint8Array |\n\n`pyodide.toJs` / `toPy` 控制转换深度；`JsProxy.to_py()` 常用来拿回可序列化对象。\n\n## 文件系统\n\n- MEMFS 默认，刷新即失；IDBFS 需 `FS.mount` + `FS.syncfs(true, cb)`。\n- `FS.mkdirTree(path)`、`FS.writeFile(path, data)`、`FS.readFile(path, {encoding:'utf8'})`。\n- `pyodide.unpackArchive(buffer, format, options)` 解 zip / tar。\n- 实验性 `pyodide.mountNativeFS(path, dirHandle)` 仅 Chromium。\n\n## stdout\n\n`loadPyodide({ stdout: (msg) => ... })`，或用 `pyodide.setStdout({ batched })`。\n启动期输出要在初始化参数里给，否则会丢。\n\n## Web Worker\n\n`new Worker(url, { type: 'module' })`；worker 内 `import { loadPyodide } from 'pyodide.asm.mjs'`。\n经典 worker + `importScripts` 不被支持。\n\n## 故障表\n\n| 症状 | 原因 |\n| --- | --- |\n| `importScripts is not defined` | worker 不是 module 类型 |\n| `Can't find a pure Python wheel` | 包带原生扩展 |\n| `print` 看不到 | 未设置 stdout |\n| 文件刷新后消失 | MEMFS 未挂 IDBFS |\n| 大整数精度丢失 | 用 `pyodide.toJs({ dict_converter })` 或保持 BigInt |\n","scripts/probe_pyodide.py":"#!/usr/bin/env python3\n\"\"\"探测 Pyodide 运行时里可用的包与文件系统状态。\"\"\"\nimport argparse\nimport importlib.util\nimport json\n\nCOMMON = [\"numpy\", \"pandas\", \"openpyxl\", \"python-docx\", \"pypdf\", \"reportlab\", \"PIL\", \"micropip\"]\n\ndef main():\n    p = argparse.ArgumentParser(description=\"列出可用/缺失的 Python 包\")\n    p.add_argument(\"--packages\", nargs=\"*\", default=COMMON)\n    p.add_argument(\"--json\", action=\"store_true\")\n    a = p.parse_args()\n    res = {name: bool(importlib.util.find_spec(name.replace(\"-\", \"_\"))) for name in a.packages}\n    if a.json:\n        print(json.dumps(res, ensure_ascii=False, indent=2))\n    else:\n        for k, v in res.items():\n            print(f\"{k}: {'available' if v else 'missing -> micropip.install'}\")\n    return 0\n\nif __name__ == \"__main__\":\n    raise SystemExit(main())\n"},"resourceIndex":[{"path":"assets/worker-template.mjs","kind":"assets","bytes":479,"chars":479},{"path":"evals/evals.json","kind":"evals","bytes":322,"chars":286},{"path":"examples/type-conversion.md","kind":"examples","bytes":372,"chars":272},{"path":"references/api-cheatsheet.md","kind":"references","bytes":1734,"chars":1354},{"path":"scripts/probe_pyodide.py","kind":"scripts","bytes":834,"chars":782}]},{"id":"pi-skill-forge","name":"skill-forge","enabled":true,"location":"/skills/skill-forge/SKILL.md","frontmatter":{"name":"skill-forge","description":"把一个技能从「单个干瘪的 md」升级成带脚本、参考文档、模板与回归用例的可维护技能包。当用户要新建技能、把重复工作流沉淀成技能、检查技能是否合格、生成可分发的 .skill 包，或优化技能的自动触发描述时使用。","when_to_use":"创建技能、技能骨架、技能审计、打包 skill、description 触发优化、写 evals 回归用例、渐进式披露","paths":["**/SKILL.md","skills/**",".claude/skills/**"],"allowed-tools":"read, write, edit, list, grep, find, shell","argument-hint":"$NAME","user-invocable":"true"},"body":"# skill-forge · 创建、审计与打包结构化 skill\n\n## 为什么不能只有一个 SKILL.md\n\n三层渐进式披露的目的不是「文件多一点」，而是**控制进入上下文的字节数**：\n\n| 层 | 载体 | 何时加载 | 约束 |\n| --- | --- | --- | --- |\n| L1 | frontmatter | 常驻系统提示 | 约 100 词 |\n| L2 | SKILL.md 正文 | 技能被触发时 | ≤500 行 |\n| L3 | scripts / references / assets / examples / evals | 按需读取 | 不占常驻上下文 |\n\n只有一个 md，等于把 L2 和 L3 全塞进一个文件：写多了撑爆上下文，写少了没执行力；\n重复劳动每次都要模型重造轮子；没有脚本就没有确定性，没有 evals 就无法回归。\n\n**硬性底线**：任何生成的技能至少要有 `SKILL.md` + 一个可执行脚本 + 一份参考文档 +\n一组测试用例，且 `check` 必须放行。\n\n## 目录骨架\n\n```\nmy-skill/\n├── SKILL.md            # 唯一入口，第一行必须是 ---\n├── scripts/            # 可执行代码，确定性步骤，能独立跑、能 --help\n├── references/         # 超过 300 行的大文档，开头加目录\n├── assets/             # 模板、图标、样例数据\n├── examples/           # 输入 / 输出对照\n└── evals/              # 回归用例，不进 .skill 分发包\n```\n\n沿用 `anthropics/skills` 的口径：`SKILL.md` 是唯一被自动读取的文件，其余全靠正文里的\n链接「指到才加载」。安装位置决定生效范围：`~/.claude/skills/`（个人全局）、\n项目内 `.claude/skills/`（随仓库共享）、插件或企业托管目录。\n\n## Frontmatter 口径\n\n按跨端复用最稳妥的严格口径写（详见 `references/frontmatter.md`）：\n\n- `name` 必填：≤64 字符、小写字母数字连字符、禁含 `anthropic` / `claude`；\n- `description` 必填：≤1024 字符，**同时写清「功能 + 使用时机」**，\n  用「当用户……时使用」句式；它是唯一的自动触发入口，不要罗列功能清单；\n- Claude Code 里其余字段全部可选；`when_to_use`、`paths`、`allowed-tools`、\n  `disable-model-invocation`、`user-invocable`、`context: fork`、`agent`、`hooks` 按需使用；\n- 模型按 description 自动匹配，也可用 `@command:skill-name` 手动调用。\n\n## 工作流\n\n1. **采集意图**：先抽出「要做到什么（可验证输出）」「用户会怎么说」「哪些相近说法不该触发」\n   「输出格式是否固定」「哪些步骤该写成脚本」，缺的再问，不要一上来就生成文件。\n2. **选型**：`--kind reference|action|pipeline` 决定正文骨架，\n   `--profile minimal|standard|full` 决定 L3 丰富度，三档都必须过审计底线。\n3. **生成骨架**：`scripts/forge.py init NAME --out ./skills --profile standard`。\n4. **拆分内容**：确定性步骤 → `scripts/`；超过 300 行的大文档 → `references/` 且开头加目录，\n   正文只留指针；模板 → `assets/`；范例 → `examples/`；回归 → `evals/evals.json`。\n5. **写 description**：只写「什么场景该用」，触发短语放 `when_to_use`。\n6. **检查、回测、打包**：`check` 是发布闸门，一次跑完规范校验、丰满度审计、\n   链接完整性、脚本语法；不过就退出非零。\n\n```bash\npython3 scripts/forge.py init my-skill --out ./skills --profile standard\npython3 scripts/forge.py check ./skills/my-skill --json\npython3 scripts/forge.py describe ./skills/my-skill --out evals/evals.json\npython3 scripts/forge.py package ./skills/my-skill --out ./dist\n```\n\n## 与 extension-forge 的分工\n\n本技能只负责**单个 skill**。若要创建插件、斜杠命令、子代理、hooks、MCP 配置、\n输出风格、市场清单，或批量产出模板库，转 `extension-forge`；它会调用本技能的校验器\n保证插件内每个 skill 也合格。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/SKILL.md.tpl` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/csv-profile/SKILL.md` — 输入输出对照，需要对齐格式时读取\n- `references/anatomy.md` — 参考文档，需要细则时读取\n- `references/frontmatter.md` — 参考文档，需要细则时读取\n- `scripts/forge.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","content":"# skill-forge · 创建、审计与打包结构化 skill\n\n## 为什么不能只有一个 SKILL.md\n\n三层渐进式披露的目的不是「文件多一点」，而是**控制进入上下文的字节数**：\n\n| 层 | 载体 | 何时加载 | 约束 |\n| --- | --- | --- | --- |\n| L1 | frontmatter | 常驻系统提示 | 约 100 词 |\n| L2 | SKILL.md 正文 | 技能被触发时 | ≤500 行 |\n| L3 | scripts / references / assets / examples / evals | 按需读取 | 不占常驻上下文 |\n\n只有一个 md，等于把 L2 和 L3 全塞进一个文件：写多了撑爆上下文，写少了没执行力；\n重复劳动每次都要模型重造轮子；没有脚本就没有确定性，没有 evals 就无法回归。\n\n**硬性底线**：任何生成的技能至少要有 `SKILL.md` + 一个可执行脚本 + 一份参考文档 +\n一组测试用例，且 `check` 必须放行。\n\n## 目录骨架\n\n```\nmy-skill/\n├── SKILL.md            # 唯一入口，第一行必须是 ---\n├── scripts/            # 可执行代码，确定性步骤，能独立跑、能 --help\n├── references/         # 超过 300 行的大文档，开头加目录\n├── assets/             # 模板、图标、样例数据\n├── examples/           # 输入 / 输出对照\n└── evals/              # 回归用例，不进 .skill 分发包\n```\n\n沿用 `anthropics/skills` 的口径：`SKILL.md` 是唯一被自动读取的文件，其余全靠正文里的\n链接「指到才加载」。安装位置决定生效范围：`~/.claude/skills/`（个人全局）、\n项目内 `.claude/skills/`（随仓库共享）、插件或企业托管目录。\n\n## Frontmatter 口径\n\n按跨端复用最稳妥的严格口径写（详见 `references/frontmatter.md`）：\n\n- `name` 必填：≤64 字符、小写字母数字连字符、禁含 `anthropic` / `claude`；\n- `description` 必填：≤1024 字符，**同时写清「功能 + 使用时机」**，\n  用「当用户……时使用」句式；它是唯一的自动触发入口，不要罗列功能清单；\n- Claude Code 里其余字段全部可选；`when_to_use`、`paths`、`allowed-tools`、\n  `disable-model-invocation`、`user-invocable`、`context: fork`、`agent`、`hooks` 按需使用；\n- 模型按 description 自动匹配，也可用 `@command:skill-name` 手动调用。\n\n## 工作流\n\n1. **采集意图**：先抽出「要做到什么（可验证输出）」「用户会怎么说」「哪些相近说法不该触发」\n   「输出格式是否固定」「哪些步骤该写成脚本」，缺的再问，不要一上来就生成文件。\n2. **选型**：`--kind reference|action|pipeline` 决定正文骨架，\n   `--profile minimal|standard|full` 决定 L3 丰富度，三档都必须过审计底线。\n3. **生成骨架**：`scripts/forge.py init NAME --out ./skills --profile standard`。\n4. **拆分内容**：确定性步骤 → `scripts/`；超过 300 行的大文档 → `references/` 且开头加目录，\n   正文只留指针；模板 → `assets/`；范例 → `examples/`；回归 → `evals/evals.json`。\n5. **写 description**：只写「什么场景该用」，触发短语放 `when_to_use`。\n6. **检查、回测、打包**：`check` 是发布闸门，一次跑完规范校验、丰满度审计、\n   链接完整性、脚本语法；不过就退出非零。\n\n```bash\npython3 scripts/forge.py init my-skill --out ./skills --profile standard\npython3 scripts/forge.py check ./skills/my-skill --json\npython3 scripts/forge.py describe ./skills/my-skill --out evals/evals.json\npython3 scripts/forge.py package ./skills/my-skill --out ./dist\n```\n\n## 与 extension-forge 的分工\n\n本技能只负责**单个 skill**。若要创建插件、斜杠命令、子代理、hooks、MCP 配置、\n输出风格、市场清单，或批量产出模板库，转 `extension-forge`；它会调用本技能的校验器\n保证插件内每个 skill 也合格。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/SKILL.md.tpl` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/csv-profile/SKILL.md` — 输入输出对照，需要对齐格式时读取\n- `references/anatomy.md` — 参考文档，需要细则时读取\n- `references/frontmatter.md` — 参考文档，需要细则时读取\n- `scripts/forge.py` — 可执行脚本，需要确定性步骤时运行\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","resources":{"assets/SKILL.md.tpl":"---\nname: {{NAME}}\ndescription: {{DESCRIPTION_SENTENCE_WITH_WHEN_TO_USE}}\nwhen_to_use: {{TRIGGER_PHRASES}}\npaths:\n  - \"{{PATH_GLOB}}\"\nallowed-tools: {{TOOLS}}\n---\n\n# {{TITLE}}\n\n{{ONE_PARAGRAPH_PURPOSE}}\n\n## 何时加载\n\n{{TRIGGER_CONDITIONS}}\n\n## 工作流\n\n1. {{STEP_1}}\n2. {{STEP_2}}\n3. {{STEP_3}}\n\n## 按需资源\n\n- 需要细则 → `references/{{DOC}}.md`\n- 需要确定性执行 → `scripts/{{SCRIPT}}.py`\n- 需要输出模板 → `assets/{{TEMPLATE}}`\n\n## 通用约束\n\n{{CONSTRAINTS}}\n","evals/evals.json":"{\n  \"skill\": \"skill-forge\",\n  \"cases\": [\n    {\n      \"query\": \"我想把这套重复流程做成一个技能\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"检查一下这个 skill 合不合格，顺便打包\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"今天几号\",\n      \"should_trigger\": false\n    }\n  ]\n}\n","examples/csv-profile/SKILL.md":"---\nname: csv-profile\ndescription: 对 CSV 做列类型推断、缺失值统计并生成可预览的画像报告。当用户上传 CSV 并要数据概览、字段质量检查或清洗建议时使用。\nwhen_to_use: CSV 概览、列类型、缺失值统计、数据画像、字段质量检查\n---\n\n# CSV 画像\n\n读取 `/workspace/**` 下的 CSV，输出 Markdown 画像报告并用 `preview` 登记。\n\n## 工作流\n\n1. `read` 或 `extract` 拿到 CSV 内容。\n2. 执行 `scripts/profile.py` 得到列类型与缺失率（确定性步骤，不重写）。\n3. 按 `assets/report.tpl.md` 渲染报告写入 `/workspace/report.md`。\n4. `preview` 登记产物。\n\n## 按需资源\n\n- 统计口径 → `references/statistics.md`\n- 可执行脚本 → `scripts/profile.py`\n- 报告模板 → `assets/report.tpl.md`\n","references/anatomy.md":"# Skill 结构解剖\n\n## 1. 物理结构\n\n一个 skill 就是「一个文件夹 + 一个 SKILL.md」。其余目录都是可选的，\n并且**只有正文里链接到才会被加载**。\n\n| 目录 | 放什么 | 加载时机 |\n| --- | --- | --- |\n| `scripts/` | Python / Bash 等可执行代码 | 需要确定性步骤时执行 |\n| `references/` | 规范、API 手册、领域知识 | 需要细则时读取 |\n| `assets/` | 模板、字体、图标、样例数据 | 生成输出物时取用 |\n| `examples/` | 输入 / 输出对照 | 需要对齐格式时读取 |\n| `evals/` | 触发回归用例 | CI / 发布前运行，不分发 |\n\n## 2. 逻辑结构\n\nfrontmatter 控制「何时用、谁能用、怎么用」，正文写「参考型」或「任务型」指令。\n正文一旦加载就常驻上下文，因此宜精简，把 bulky 内容外置。\n\n## 3. 三层加载\n\n1. frontmatter 常驻系统提示，只给最小触发信息；\n2. 命中后把 SKILL.md 正文载入；\n3. 正文里链接的 scripts / references / assets 只在需要时探索。\n\n装几十个技能也几乎不占上下文，原因就在第 3 步是**懒加载**。\n\n## 4. 常见反模式\n\n- 把参考手册、脚本源码整篇粘进 SKILL.md；\n- 正文里写了 `references/x.md` 但文件不存在（链接空洞）；\n- description 写成功能清单而不是使用场景；\n- 文件第一行不是 `---`，导致 frontmatter 被当成正文；\n- 用 `context: fork` 却没声明需要的工具。\n\n## 5. 丰满度底线\n\n除 SKILL.md 外至少 3 个文件；至少 2 类非空 L3 目录；正文 ≥40 行且 ≥2 个二级标题；\n至少 1 个可执行脚本且语法通过；至少 1 份 references 文档 ≥15 行；evals 或 examples 至少一处。\n","references/frontmatter.md":"# Frontmatter 字段口径\n\n## 严格口径（claude.ai / API 侧，跨端复用按这套写）\n\n| 字段 | 约束 |\n| --- | --- |\n| `name` | **必填**，≤64 字符，`^[a-z0-9]+(-[a-z0-9]+)*$`，禁含 `anthropic` / `claude` |\n| `description` | **必填**，≤1024 字符，必须同时写清「功能 + 使用时机」 |\n\n默认 `name` 取目录名。Claude Code 官方文档把字段都设为可选，仅 `description`\n强烈建议写；但写跨端复用的技能时按严格口径最稳妥。\n\n## 识别与触发\n\n- `description`：唯一的自动触发入口，写「什么场景该用」，不罗列功能列表；\n- `when_to_use`：触发短语，便于回归用例与人工检索；\n- `paths`：按文件 glob 限定激活范围，例如 `**/SKILL.md`。\n\n## 调用权限\n\n- `disable-model-invocation`：禁止模型自动调用，只能 `@command:name` 手动；\n- `user-invocable`：从 `/` 菜单隐藏；\n- `allowed-tools`：本轮免确认的工具。\n\n## 运行方式\n\n- `context: fork`：在隔离子 agent 里跑；\n- `agent`：指定子 agent 类型；\n- `model`：临时换模型；\n- `hooks`：会话级钩子。\n\n## 参数\n\n- `argument-hint`、`arguments`：支持 `$name` 占位替换。\n\n## 易踩的坑\n\n只有开头第一行是 `---` 时 frontmatter 才会被识别，否则整份文件会被当成普通正文。\n注意 YAML 里的英文冒号加空格、未加引号的 glob 与保留字。\n","scripts/forge.py":"#!/usr/bin/env python3\n\"\"\"skill-forge：init / check / describe / package 的薄封装。\"\"\"\nimport argparse\nimport sys\n\nTEMPLATE = \"\"\"---\nname: {name}\ndescription: {description}\nwhen_to_use: {when_to_use}\n---\n\n# {title}\n\n{purpose}\n\n## 何时加载\n\n{{TRIGGER_CONDITIONS}}\n\n## 工作流\n\n1. {{STEP_1}}\n2. {{STEP_2}}\n\n## 按需资源\n\n- 参考文档 -> `references/main.md`\n- 可执行脚本 -> `scripts/run.py`\n- 输出模板 -> `assets/template.md`\n\n## 通用约束\n\n- 正文精简，细则外置；只报告工具真实返回的结果。\n\"\"\"\n\ndef cmd_init(a):\n    import os\n    base = os.path.join(a.out, a.name)\n    files = {\n        \"SKILL.md\": TEMPLATE.format(name=a.name, description=a.description,\n                                    when_to_use=a.when_to_use, title=a.title, purpose=a.purpose),\n        \"scripts/run.py\": \"#!/usr/bin/env python3\\nprint('replace with deterministic steps')\\n\",\n        \"references/main.md\": \"# 参考文档\\n\\n\" + \"\\n\".join(f\"{i}. 细则 {i}\" for i in range(1, 20)),\n        \"assets/template.md\": \"# 输出模板\\n\\n{{CONTENT}}\\n\",\n        \"examples/basic.md\": \"# 例\\n\\n输入 -> 输出对照。\\n\",\n        \"evals/evals.json\": '{\"skill\": \"' + a.name + '\", \"cases\": []}\\n',\n    }\n    for rel, content in files.items():\n        p = os.path.join(base, rel)\n        os.makedirs(os.path.dirname(p), exist_ok=True)\n        with open(p, \"w\", encoding=\"utf-8\") as f:\n            f.write(content)\n    print(\"created\", base)\n    return 0\n\ndef cmd_check(a):\n    # 复用项目发布门禁：从 tools/check.py 动态加载，避免依赖安装包路径\n    import importlib.util\n    import os\n    here = os.path.abspath(__file__)\n    candidates = [\n        os.path.normpath(os.path.join(os.path.dirname(here), \"..\", \"..\", \"..\", \"tools\", \"check.py\")),\n        os.path.normpath(os.path.join(os.getcwd(), \"tools\", \"check.py\")),\n    ]\n    target = next((c for c in candidates if os.path.exists(c)), None)\n    if not target:\n        print(\"找不到 tools/check.py；请直接运行 python3 tools/check.py <skill-dir>\")\n        return 2\n    spec = importlib.util.spec_from_file_location(\"pi_check\", target)\n    mod = importlib.util.module_from_spec(spec)\n    spec.loader.exec_module(mod)\n    ok, report = mod.audit(a.path)\n    if a.json:\n        import json\n        print(json.dumps(report, ensure_ascii=False, indent=2))\n    else:\n        for line in report[\"messages\"]:\n            print(line)\n        print(\"PASS\" if ok else \"FAIL\")\n    return 0 if ok else 1\n\ndef cmd_describe(a):\n    import json, os\n    cases = [{\"query\": q, \"should_trigger\": True} for q in a.queries] or [\n        {\"query\": \"帮我新建一个技能\", \"should_trigger\": True},\n        {\"query\": \"今天天气怎么样\", \"should_trigger\": False},\n    ]\n    out = a.out or os.path.join(a.path, \"evals\", \"evals.json\")\n    os.makedirs(os.path.dirname(out), exist_ok=True)\n    with open(out, \"w\", encoding=\"utf-8\") as f:\n        json.dump({\"skill\": os.path.basename(a.path), \"cases\": cases}, f, ensure_ascii=False, indent=2)\n    print(\"wrote\", out)\n    return 0\n\ndef cmd_package(a):\n    import os, zipfile\n    os.makedirs(a.out, exist_ok=True)\n    name = os.path.basename(os.path.normpath(a.path))\n    dest = os.path.join(a.out, name + \".skill\")\n    skip = {\"evals\", \"__pycache__\", \".git\"}\n    with zipfile.ZipFile(dest, \"w\", zipfile.ZIP_DEFLATED) as z:\n        for root, dirs, files in os.walk(a.path):\n            dirs[:] = [d for d in dirs if d not in skip]\n            for fn in files:\n                if fn.endswith((\".pyc\", \".DS_Store\")):\n                    continue\n                full = os.path.join(root, fn)\n                z.write(full, os.path.relpath(full, a.path))\n    print(\"packaged\", dest)\n    return 0\n\ndef main():\n    import os\n    p = argparse.ArgumentParser(description=\"skill-forge 工具箱\")\n    sub = p.add_subparsers(dest=\"cmd\", required=True)\n    i = sub.add_parser(\"init\", help=\"生成技能骨架\")\n    i.add_argument(\"name\"); i.add_argument(\"--out\", default=\"./skills\")\n    i.add_argument(\"--profile\", choices=[\"minimal\", \"standard\", \"full\"], default=\"standard\")\n    i.add_argument(\"--description\", default=\"当用户需要本技能时使用。\")\n    i.add_argument(\"--when-to-use\", dest=\"when_to_use\", default=\"触发短语\")\n    i.add_argument(\"--title\", default=\"新技能\"); i.add_argument(\"--purpose\", default=\"一句话说明目的。\")\n    i.set_defaults(func=cmd_init)\n    c = sub.add_parser(\"check\", help=\"发布门禁\")\n    c.add_argument(\"path\"); c.add_argument(\"--json\", action=\"store_true\")\n    c.set_defaults(func=cmd_check)\n    d = sub.add_parser(\"describe\", help=\"生成触发评测集\")\n    d.add_argument(\"path\"); d.add_argument(\"--out\"); d.add_argument(\"--queries\", nargs=\"*\", default=[])\n    d.set_defaults(func=cmd_describe)\n    k = sub.add_parser(\"package\", help=\"打包为 .skill\")\n    k.add_argument(\"path\"); k.add_argument(\"--out\", default=\"./dist\")\n    k.set_defaults(func=cmd_package)\n    a = p.parse_args()\n    return a.func(a)\n\nif __name__ == \"__main__\":\n    import os\n    raise SystemExit(main())\n"},"resourceIndex":[{"path":"assets/SKILL.md.tpl","kind":"assets","bytes":495,"chars":425},{"path":"evals/evals.json","kind":"evals","bytes":339,"chars":271},{"path":"examples/csv-profile/SKILL.md","kind":"examples","bytes":810,"chars":492},{"path":"references/anatomy.md","kind":"references","bytes":1732,"chars":908},{"path":"references/frontmatter.md","kind":"references","bytes":1422,"chars":816},{"path":"scripts/forge.py","kind":"scripts","bytes":5052,"chars":4706}]},{"id":"web-crawler","name":"web-crawler","enabled":true,"location":"/skills/web-crawler/SKILL.md","frontmatter":{"name":"web-crawler","description":"抓取外部 https 网页并在 agent 循环里多轮回灌。当任务需要真实网页内容、提取链接/标题/正文、或运行爬虫脚本时加载；模型可直接调用 crawl 工具，不要再让用户粘贴网页或手工贴脚本。","when_to_use":"爬虫、抓取网页、爬网页、crawl、外部网页内容、提取链接/标题、多轮分批、/api/proxy、运行爬虫脚本","paths":[],"allowed-tools":"crawl, read, list, grep, find, shell","user-invocable":"true"},"body":"# web-crawler · 在 agent 循环里运行爬虫\n\n## 何时用\n\n需要**真实外部网页内容**（标题、链接、正文、抓取结果）、要跑爬虫或验证某站点可访问时，\n直接调用 `crawl` 工具。**不要**再让用户粘贴网页 / 上传附件，也不要声称「本环境无法联网」。\n\n## 工具：crawl\n\n| 参数 | 说明 |\n|---|---|\n| `urls` | 必填，`string[]`，起始 https URL，最多 8 条 |\n| `depth` | `0..2`，默认 `0`；按页面链接继续抓取的轮数 |\n| `maxPages` | `1..8`，默认 `4`；每轮最多页数 |\n| `sameHost` | 默认 `true`；下一批链接是否限定同主机 |\n| `selector` | 可选 CSS 选择器，只抽取匹配元素文本 |\n\n返回每轮每页的 URL / 状态 / 字节 / 标题 / 链接数 / 摘要，以及原文落盘路径\n`/workspace/crawl/r<轮>_<序号>.html`。原文可用 `read` 读全文，或用 `shell`（Pyodide）写解析脚本处理。\n失败页单独标记 `SKIP` 并给出原因，**不会拖垮整轮**。\n\n## 循环重试（重要）\n\n一次没拿到目标内容时不要立刻下结论，按观察结果改参数再调用：\n\n- `403 / 401 / 404` → 换 URL 或路径；403 常见于站点 JS 挑战（纯 HTTP 取不到），换可公开访问的页面验证链路；\n- 链接数为 0 → 该页没有 `<a>`，改用 `selector` 或换目标；\n- 想要更深内容 → 加大 `depth` / `maxPages`，或放宽 `sameHost`；\n- 某主机整体失败 → 换另一台公开站点验证是不是目标站点自身的限制。\n\n每轮把工具返回的状态当作事实；只报告工具真实取回的内容，**不伪造抓取结果**。\n\n## 安全边界\n\n- 只走同源 `/api/proxy`（内置 https 白名单 + SSRF 防护）：仅 https，禁私网 / DNS 重绑定 / 管理路径 / URL 密钥参数，重定向逐跳 ≤3；\n- **不要**在 `shell` 里写 `fetch(...)` / `window.*` / `XMLHttpRequest`，静态预检会拦截；\n- 工具只执行系统内置实现，**不执行模型生成的任意 JS** —— `apiKey` 始终留在宿主 realm；\n- 原文是 `r.text()` 结果，非 UTF-8 / 二进制会损坏；`Set-Cookie` 不透传（无会话）。\n\n## 与 WebContainer 的关系\n\n`container.html` 的 `d.fetches` / `fetchInto()` 仍可供用户手动使用（见 `webcontainer-runtime`），\n但模型侧无需通过它出网：`crawl` 已封装宿主代取 + 多轮回灌；容器内 `crawler.cjs` 只做零网络解析。\n","content":"# web-crawler · 在 agent 循环里运行爬虫\n\n## 何时用\n\n需要**真实外部网页内容**（标题、链接、正文、抓取结果）、要跑爬虫或验证某站点可访问时，\n直接调用 `crawl` 工具。**不要**再让用户粘贴网页 / 上传附件，也不要声称「本环境无法联网」。\n\n## 工具：crawl\n\n| 参数 | 说明 |\n|---|---|\n| `urls` | 必填，`string[]`，起始 https URL，最多 8 条 |\n| `depth` | `0..2`，默认 `0`；按页面链接继续抓取的轮数 |\n| `maxPages` | `1..8`，默认 `4`；每轮最多页数 |\n| `sameHost` | 默认 `true`；下一批链接是否限定同主机 |\n| `selector` | 可选 CSS 选择器，只抽取匹配元素文本 |\n\n返回每轮每页的 URL / 状态 / 字节 / 标题 / 链接数 / 摘要，以及原文落盘路径\n`/workspace/crawl/r<轮>_<序号>.html`。原文可用 `read` 读全文，或用 `shell`（Pyodide）写解析脚本处理。\n失败页单独标记 `SKIP` 并给出原因，**不会拖垮整轮**。\n\n## 循环重试（重要）\n\n一次没拿到目标内容时不要立刻下结论，按观察结果改参数再调用：\n\n- `403 / 401 / 404` → 换 URL 或路径；403 常见于站点 JS 挑战（纯 HTTP 取不到），换可公开访问的页面验证链路；\n- 链接数为 0 → 该页没有 `<a>`，改用 `selector` 或换目标；\n- 想要更深内容 → 加大 `depth` / `maxPages`，或放宽 `sameHost`；\n- 某主机整体失败 → 换另一台公开站点验证是不是目标站点自身的限制。\n\n每轮把工具返回的状态当作事实；只报告工具真实取回的内容，**不伪造抓取结果**。\n\n## 安全边界\n\n- 只走同源 `/api/proxy`（内置 https 白名单 + SSRF 防护）：仅 https，禁私网 / DNS 重绑定 / 管理路径 / URL 密钥参数，重定向逐跳 ≤3；\n- **不要**在 `shell` 里写 `fetch(...)` / `window.*` / `XMLHttpRequest`，静态预检会拦截；\n- 工具只执行系统内置实现，**不执行模型生成的任意 JS** —— `apiKey` 始终留在宿主 realm；\n- 原文是 `r.text()` 结果，非 UTF-8 / 二进制会损坏；`Set-Cookie` 不透传（无会话）。\n\n## 与 WebContainer 的关系\n\n`container.html` 的 `d.fetches` / `fetchInto()` 仍可供用户手动使用（见 `webcontainer-runtime`），\n但模型侧无需通过它出网：`crawl` 已封装宿主代取 + 多轮回灌；容器内 `crawler.cjs` 只做零网络解析。\n","resources":{"references/crawl-contract.md":"# crawl 工具契约（v14）\n\n执行主体是**宿主页面 realm**（`agent.stickland.top` 同源），不是模型侧 shell，也不是容器 Node 进程。\n\n```\ncrawl({ urls, depth, maxPages, sameHost, selector })\n  -> for each round:\n       safeUrl(url)                      // 与 worker assertSafeUrl 对齐\n       POST /api/proxy {url, headers}    // 同源，Worker 侧再做一次 assertSafeUrl\n       DOMParser -> title / a[href] / 摘要\n       ne(sessionId, {path:'/workspace/crawl/...', content:html})   // 原文落盘\n       next = 本轮链接经 safeUrl + sameHost + 去重 + cap 过滤\n  -> de(摘要, {pages, rounds, saved})\n```\n\n- 失败页单独 `SKIP`，`fetchInto` 的 `Promise.all` 整轮挂问题已由宿主侧预检 + 逐页 try/catch 规避。\n- 工具不接收也不执行脚本文本；模型若需自定义解析，用 `read` 取回落盘原文后交给 `shell`（Pyodide）处理。\n- 出站边界完全复用 v10.1 的 SSRF 补丁，未新增任何通道、未改 CSP、未改 Worker。\n","examples/crawl-call.json":"{\n  \"name\": \"crawl\",\n  \"arguments\": {\n    \"urls\": [\n      \"https://example.com/\",\n      \"https://news.ycombinator.com/\"\n    ],\n    \"depth\": 1,\n    \"maxPages\": 3,\n    \"sameHost\": true\n  },\n  \"note\": \"模型直接发起工具调用；返回值含每页状态与落盘路径，可据此改参重试。\"\n}"},"resourceIndex":[{"path":"examples/crawl-call.json","kind":"examples","bytes":301,"chars":235},{"path":"references/crawl-contract.md","kind":"references","bytes":1021,"chars":719}]},{"id":"webcontainer-runtime","name":"webcontainer-runtime","enabled":true,"location":"/skills/webcontainer-runtime/SKILL.md","frontmatter":{"name":"webcontainer-runtime","description":"说明浏览器内 Node.js 运行时 /container 的能力与限制，供用户手动使用。当任务涉及 npm 依赖、多文件 Node 工程或构建工具，需要判断能否在浏览器里完成时查阅；模型通过 deploy 工具间接使用，不要为了运行 Node 而手工试探。 需要外部网页数据请改用 web-crawler 技能的 crawl 工具。","when_to_use":"WebContainer、/container、npm 工程、多文件 Node、vite build、Node CLI、跨源隔离检测、外部数据取回 / 爬虫 / d.fetches / proxy_fetch / invalid JSON / 多轮分批","paths":["**/package.json","**/vite.config.*","**/tsconfig.json"],"allowed-tools":"read, list, grep, find","user-invocable":"true"},"body":"# webcontainer-runtime · /container 页面功能说明（模型不可调用）\n\n## 重要边界\n\n本技能描述的是页面里一个**供用户手动使用**的 Node.js 运行时（`/container`）及其宿主函数\n`window.__piContainerRun`。你的工具集通过 deploy 工具间接使用 WebContainer / `__piContainerRun`，\nshell 沙箱里也够不到 `window`，因此**不能直接触发容器运行**。\n\n**需要抓取外部网页时不要降级到让用户粘贴内容**：v14 起模型工具集里已有 `crawl` 工具\n（见 `web-crawler` 技能），可直接调用它经同源 `/api/proxy` 取回网页并多轮回灌。\n\n不要把下面的示例代码当作可执行调用；不要写 `window.__piContainerRun(...)`、\n`fetch(...)`、`parent.*`、`XMLHttpRequest`，静态预检会拦截。\n\n## 能力\n\n- 浏览器标签页内的 Node.js，能跑 `npm install` / `spawn` / 构建工具；\n- 容器无真实 TCP 网络栈，`curl` / `wget` 抓不到外部 API；\n- 需要外部数据走同源 `/api/proxy`（内置 https 白名单与 SSRF 防护），\n  把结果 mount 成文件再交给 node 处理；\n- 需要 COOP/COEP 跨源隔离且 `boot` 只能一次。\n\n## 外部数据取回（容器手动契约；模型侧请用 crawl 工具）\n\n容器里的 Node 进程**不能**自己出网：没有真 TCP 栈，且它属于 `*.webcontainer.io` 跨域 realm，\n直接打 `/api/proxy` 会被 `sameOrigin()` 403；`/preview` iframe 的 CSP 更是 `connect-src 'none'`。\n唯一可信出口是**宿主页面**（`agent.stickland.top` 同源）。\n\n宿主通过 `__piContainerRun(spec)` 传 `fetches` 或 `files`：`container.html` 的 `fetchInto()`\n用同源 POST `/api/proxy` 把外部 https 页面取成文本，`wc.mount()` 挂成虚拟文件，再 `spawn` 脚本；\n脚本只读文件、不写网络调用。爬取中发现的新链接用**多轮分批**：脚本写 `/workspace/next.json`，\n宿主经回传的 `files` 取回后发起下一轮 spec。\n\n契约要点（完整版见 `references/fetches-contract.md`）：\n\n- `/api/proxy` 只认 **POST JSON body** `{\"url\",\"headers\"}`；`GET /api/proxy?url=…` 返回 400 `invalid JSON`。\n- 上游仅 https，禁私网 / DNS 重绑定 / 管理路径 / `?token=` 等密钥参数；逐跳重定向 ≤3。\n- `Set-Cookie` 不透传（无会话）、响应经 `r.text()`（非 UTF-8 / 二进制会损坏）。\n- `fetchInto` 用 `Promise.all`，任一 URL 被拒会整轮失败 → 宿主侧先按同一白名单预检、失败单独跳过。\n- `wc.mount()` 每轮重建文件树，需重新带上脚本与 `meta.json`。\n\n**模型侧边界**：工具集里仍没有 `__piContainerRun`，shell 静态预检也拦 `fetch(...)`；\n但**可以直接调用 `crawl` 工具**完成外部数据取回（v14），不必把 spec 交给用户手工执行，也不能伪造结果。\n\n## 降级\n\n遇到需要真实 Node 工程的请求：如实告知用户可在页面手动打开 `/container?standalone=1`，\n模型侧退回 `shell` 做等价可完成的纯计算部分，并在最终回答里写明降级原因。\n能力检测失败（`isolated=false` / `sab=false`）时不要反复重试。\n\n隔离与检测细则见 `references/isolation.md`，自检清单见 `assets/container-check.md`。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/container-check.md` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/node-project.md` — 输入输出对照，需要对齐格式时读取\n- `references/isolation.md` — 参考文档，需要细则时读取\n- `scripts/proxy_fetch.mjs` — 可执行脚本（POST JSON body 契约），需要确定性步骤时运行\n- `references/fetches-contract.md` — `d.fetches` / `/api/proxy` 完整契约与多轮分批模板\n- `examples/crawler-fetches.json` — 可直接传给宿主 `__piContainerRun` 的 spec 样例\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","content":"# webcontainer-runtime · /container 页面功能说明（模型不可调用）\n\n## 重要边界\n\n本技能描述的是页面里一个**供用户手动使用**的 Node.js 运行时（`/container`）及其宿主函数\n`window.__piContainerRun`。你的工具集通过 deploy 工具间接使用 WebContainer / `__piContainerRun`，\nshell 沙箱里也够不到 `window`，因此**不能直接触发容器运行**。\n\n**需要抓取外部网页时不要降级到让用户粘贴内容**：v14 起模型工具集里已有 `crawl` 工具\n（见 `web-crawler` 技能），可直接调用它经同源 `/api/proxy` 取回网页并多轮回灌。\n\n不要把下面的示例代码当作可执行调用；不要写 `window.__piContainerRun(...)`、\n`fetch(...)`、`parent.*`、`XMLHttpRequest`，静态预检会拦截。\n\n## 能力\n\n- 浏览器标签页内的 Node.js，能跑 `npm install` / `spawn` / 构建工具；\n- 容器无真实 TCP 网络栈，`curl` / `wget` 抓不到外部 API；\n- 需要外部数据走同源 `/api/proxy`（内置 https 白名单与 SSRF 防护），\n  把结果 mount 成文件再交给 node 处理；\n- 需要 COOP/COEP 跨源隔离且 `boot` 只能一次。\n\n## 外部数据取回（容器手动契约；模型侧请用 crawl 工具）\n\n容器里的 Node 进程**不能**自己出网：没有真 TCP 栈，且它属于 `*.webcontainer.io` 跨域 realm，\n直接打 `/api/proxy` 会被 `sameOrigin()` 403；`/preview` iframe 的 CSP 更是 `connect-src 'none'`。\n唯一可信出口是**宿主页面**（`agent.stickland.top` 同源）。\n\n宿主通过 `__piContainerRun(spec)` 传 `fetches` 或 `files`：`container.html` 的 `fetchInto()`\n用同源 POST `/api/proxy` 把外部 https 页面取成文本，`wc.mount()` 挂成虚拟文件，再 `spawn` 脚本；\n脚本只读文件、不写网络调用。爬取中发现的新链接用**多轮分批**：脚本写 `/workspace/next.json`，\n宿主经回传的 `files` 取回后发起下一轮 spec。\n\n契约要点（完整版见 `references/fetches-contract.md`）：\n\n- `/api/proxy` 只认 **POST JSON body** `{\"url\",\"headers\"}`；`GET /api/proxy?url=…` 返回 400 `invalid JSON`。\n- 上游仅 https，禁私网 / DNS 重绑定 / 管理路径 / `?token=` 等密钥参数；逐跳重定向 ≤3。\n- `Set-Cookie` 不透传（无会话）、响应经 `r.text()`（非 UTF-8 / 二进制会损坏）。\n- `fetchInto` 用 `Promise.all`，任一 URL 被拒会整轮失败 → 宿主侧先按同一白名单预检、失败单独跳过。\n- `wc.mount()` 每轮重建文件树，需重新带上脚本与 `meta.json`。\n\n**模型侧边界**：工具集里仍没有 `__piContainerRun`，shell 静态预检也拦 `fetch(...)`；\n但**可以直接调用 `crawl` 工具**完成外部数据取回（v14），不必把 spec 交给用户手工执行，也不能伪造结果。\n\n## 降级\n\n遇到需要真实 Node 工程的请求：如实告知用户可在页面手动打开 `/container?standalone=1`，\n模型侧退回 `shell` 做等价可完成的纯计算部分，并在最终回答里写明降级原因。\n能力检测失败（`isolated=false` / `sab=false`）时不要反复重试。\n\n隔离与检测细则见 `references/isolation.md`，自检清单见 `assets/container-check.md`。\n\n## 按需资源\n\n以下是 L3 文件，只在当前步骤真正需要时用 `read` 取，不要一次性展开：\n\n- `assets/container-check.md` — 模板 / 样例数据，生成输出物时取用\n- `evals/evals.json` — 触发回归用例，发布前运行\n- `examples/node-project.md` — 输入输出对照，需要对齐格式时读取\n- `references/isolation.md` — 参考文档，需要细则时读取\n- `scripts/proxy_fetch.mjs` — 可执行脚本（POST JSON body 契约），需要确定性步骤时运行\n- `references/fetches-contract.md` — `d.fetches` / `/api/proxy` 完整契约与多轮分批模板\n- `examples/crawler-fetches.json` — 可直接传给宿主 `__piContainerRun` 的 spec 样例\n\n## 通用约束\n\n- 正文一旦被加载就常驻本轮上下文，**不要**在这里堆参考手册或脚本源码；细则一律指向 `references/` 与 `scripts/`。\n- 需要确定性步骤时优先执行 `scripts/` 里的脚本，不要让模型每次重写等价代码。\n- 只报告工具真实返回的结果；沙箱内没有的能力如实说明，不伪造运行结果。\n- 产物写入 `/workspace/**`；共享只读资源在 `/skills/**` 与 `/AGENTS.md`。\n\n","resources":{"assets/container-check.md":"# /container 自检清单\n\n- [ ] 打开 `https://<host>/container?standalone=1`\n- [ ] DevTools 里 `crossOriginIsolated === true`\n- [ ] `SharedArrayBuffer` 存在\n- [ ] 控制台无 COEP 资源拦截报错\n- [ ] `package.json` 与源码已 mount 进容器\n- [ ] 外部数据已通过 `/api/proxy` mount 成文件\n- [ ] `/api/proxy` 用 **POST JSON body** `{\"url\",\"headers\"}`，不是 `GET ?url=`\n- [ ] spec 里每个 URL 先按 `assertSafeUrl` 同规则预检（避免 `Promise.all` 整轮失败）\n- [ ] 请求带 User-Agent；429 有退避；URL 不含 `?token=` / `/admin/` / `http://`\n- [ ] 容器内脚本零网络调用；`wc.mount()` 每轮重建树，已重新带上脚本与 `meta.json`\n- [ ] 只 boot 一次；刷新页面后再 boot 属于新页面\n\n任一项失败：记录原因并退回 `shell`，不要伪造运行结果。\n","evals/evals.json":"{\n  \"skill\": \"webcontainer-runtime\",\n  \"cases\": [\n    {\n      \"query\": \"这个 vite 工程能在浏览器里跑吗\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"npm install 之后怎么 build\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"帮我生成一个落地页\",\n      \"should_trigger\": false\n    },\n    {\n      \"query\": \"爬虫脚本怎么抓外部网页 / d.fetches spec 怎么写\",\n      \"should_trigger\": true\n    },\n    {\n      \"query\": \"proxy_fetch.mjs 为什么返回 400 invalid JSON\",\n      \"should_trigger\": true\n    }\n  ]\n}\n","examples/node-project.md":"# 例：用户手动运行 Vite 工程\n\n- 输入：用户上传的多文件 Node 工程\n- 说明：模型侧没有容器工具，只能给出 `/container` 手动运行步骤\n- 步骤：打开 `/container?standalone=1` → mount 工程 → `npm install` →\n  `npm run build` → 产物写回 `/workspace/**`\n- 降级：若 `isolated=false`，用 `shell(python)` 完成等价纯计算并说明原因\n","references/isolation.md":"# WebContainer 跨源隔离说明\n\n## 必要条件\n\n- 响应头 `Cross-Origin-Opener-Policy: same-origin`\n- 响应头 `Cross-Origin-Embedder-Policy: require-corp`\n- `crossOriginIsolated === true`，且 `SharedArrayBuffer` 可用\n\n三者缺一，WebContainer 无法 boot。站点已在 `/container` 的响应里设置 COOP/COEP。\n\n## 能力检测顺序\n\n1. `window.crossOriginIsolated`\n2. `typeof SharedArrayBuffer !== 'undefined'`\n3. `navigator.serviceWorker` / 浏览器版本\n4. 以上都通过才调用 `WebContainer.boot({ workdirName })`\n\n## 限制\n\n- `boot()` 每个页面只能一次；重复调用要复用实例。\n- 容器没有真实网络栈，`curl` / `wget` 不可用。\n- 外部数据必须经 `/api/proxy` 取回后 mount 成文件。\n- 容器内 `fetch` 属于页面宿主逻辑，不是 agent 工具。\n\n## 降级路径\n\n`isolated=false` → 提示用户换浏览器或检查 COOP/COEP；\n模型侧退回 `shell({language:'javascript'})` 完成纯计算部分，\n或 `shell({language:'python'})` 用 Pyodide 的等价库，并如实说明。\n","scripts/proxy_fetch.mjs":"// 示例（供 /container 页面宿主使用，模型不可调用；不要在 shell 里执行）\n// 通过同源 POST /api/proxy 取外部数据，再 mount 成文件交给 node。\n// worker 的 handleProxy 只从 POST 的 JSON body 读 payload.url；\n// 旧版 GET /api/proxy?url=... 实测返回 400 {\"error\":{\"message\":\"invalid JSON\"}}。\nexport const UA = 'Mozilla/5.0 (compatible; one-agent-crawler/1.0)';\n\nexport async function fetchViaProxy(target, headers = {}, endpoint = '/api/proxy') {\n  const res = await fetch(endpoint, {\n    method: 'POST',\n    headers: { 'content-type': 'application/json' },\n    body: JSON.stringify({ url: target, headers: Object.assign({ 'User-Agent': UA }, headers) })\n  });\n  if (!res.ok) throw new Error(`proxy failed: ${res.status} ${(await res.text()).slice(0, 200)}`);\n  return await res.text();\n}\n\n// 交给 WebContainer（宿主侧，__piContainerRun 会原样透传 spec 字段）：\n// 取回 html 后放进 spec.files 的虚拟路径，或改用 spec.fetches 让 container 自己代取。\n","references/fetches-contract.md":"# /container 的 `d.fetches` 契约（宿主页面侧，模型不可调用）\n\n## 边界（先读）\n\n本文件描述 `container.html` 内联页接受的 spec 字段。执行主体是**宿主页面**\n（`agent.stickland.top` 同源），不是模型侧 shell。模型工具集里没有\n`__piContainerRun` / `fetch`，shell 静态预检会拦 `fetch(...)`，因此模型不能自己触发 `__piContainerRun`；但 v14 起**可直接调用 `crawl` 工具**取回外部网页，\n无需把 spec 交给用户手工执行，也不得伪造结果。\n\n## 谁能出网（线上 worker v58 核实）\n\n| realm | 打 `/api/proxy` | 直连外部 | 依据 |\n|---|---|---|---|\n| 宿主页面 / `/container` 内联页 | ✅ 同源 | ❌ | `CONTAINER_CSP` connect-src `'self'` + 白名单 CDN |\n| WebContainer 的 Node 进程 | ❌ 403 | ❌ | origin 为 `*.webcontainer.io`（跨域），`sameOrigin()` 拒绝；无真 TCP 栈 |\n| `/preview` iframe | ❌ | ❌ | `PREVIEW_CSP` connect-src `'none'` |\n| `/sandbox` Pyodide 页 | ✅ 同源（仅此 realm） | ❌ | `SANDBOX_CSP` connect-src `'self'` + pypi |\n\n实测：`POST /api/proxy` 带 `Origin: https://abc.webcontainer.io` →\n`403 {\"error\":{\"message\":\"cross-origin denied\"}}`；`OPTIONS` 预检同样 403，\nworker 不处理 CORS preflight、不返回 `Access-Control-Allow-*`。\n所以**容器内的 Node 代码不能直接 fetch `/api/proxy`**，必须由宿主页面代发。\n\n## spec 字段（`run(d)`，worker 行 1150-1198）\n\n`window.__piContainerRun(spec)` 用 `Object.assign({}, spec, {...})` 原样透传所有字段，\n`container.html` 的消息入口把整个 `e.data` 交给 `run(d)`：\n\n| 字段 | 说明 |\n|---|---|\n| `__piContainer: 'run'` | 固定；`token` 用于匹配 `pi-container-result` |\n| `files` | 扁平 `{ '/workspace/a.js': '文本' }` → `toTree()` → `wc.mount()` |\n| `fetches` | 取回后同样作为文件 mount（见下） |\n| `command` / `args` / `cwd` | 默认 `node` / `['/workspace/main.js']` / `/workspace` |\n\n结束由 `readBack(wc)` 把 `/workspace` 全部文件回传为 `{path, content}[]`，\n结果消息 `pi-container-result` 含 `logs` / `files` / `exitCode` / `durationMs`。\n\n## `fetches[i]` 契约（`fetchInto`，行 1119-1135）\n\n| 字段 | 说明 |\n|---|---|\n| `url` | 必填，外部 https URL |\n| `path` | 虚拟路径；默认 `/workspace/<URL 末段去 query>` |\n| `headers` | 透传给上游（**建议带 User-Agent**，否则部分站点 403） |\n| `viaProxy` | 默认 `true` → 同源 POST `/api/proxy`；设 `false` 走直连 `mode:'cors'`，但任意外部域会被 CSP 拦，**不要用** |\n\n结果经 `r.text()` 存成文本：非 UTF-8（GBK）会乱码，图片/PDF 等二进制会损坏。\n`Promise.all(fetches)` 中**任一 URL 失败会整轮 reject**，因此宿主侧必须先按同一白名单预检、\n失败单独跳过，或改用 `files` 模式先抓取再注入。\n\n## 唯一可信出口：POST `/api/proxy`（`handleProxy`，行 670-728）\n\n```json\n{ \"url\": \"https://example.com/\", \"headers\": { \"User-Agent\": \"...\" } }\n```\n\n- 只认 **POST JSON body** 的 `payload.url`；`GET /api/proxy?url=…` 实测 `400 invalid JSON`。\n- `body` 存在时 method=POST，否则 GET；不支持 PUT / DELETE / 二进制 body。\n- 上游限制（`assertSafeUrl`）：仅 https、禁私网 / DNS 重绑定后缀 / 管理路径 /\n  `?token=` `?api_key=` 等密钥参数 / URL 带凭据。\n- `redirect:\"manual\"` 逐跳重新校验，最多 3 跳，跨协议降级与 opaque redirect 拒绝。\n- 请求体 2MB 上限；限流按 `cf-connecting-ip`，429 需退避。\n- 响应头只透传 `content-type` / `retry-after` / `x-request-id` / `x-ratelimit-*` / `x-ms-*`；\n  **`Set-Cookie` 被丢弃 → 无法维持会话，按无状态抓取设计**。\n\n## 正确用法：预取 → mount → 纯解析 → 多轮分批\n\n容器内脚本**不写任何网络调用**，只读 `files` 里的 HTML：\n\n1. 宿主把外部 URL 经 `/api/proxy` 取成文本，放进 `files`（或用 `fetches`）。\n2. `wc.mount()` 挂成虚拟文件，`spawn` 脚本解析，产出结果文件与 `/workspace/next.json`。\n3. `readBack()` 回传 `files`；宿主读 `next.json` 得到下一批 URL，发起下一轮 spec。\n4. `wc.mount()` **每轮重建整棵树**，下一轮 `files` 必须重新带上脚本与 `meta.json`；\n   同时别让大 HTML 长期堆积（回传会读 `/workspace` 全部文件）。\n\n最小 spec 见 `examples/crawler-fetches.json`；自检项见 `assets/container-check.md`。\n\n## 常见错误\n\n- `GET /api/proxy?url=…` → 400 `invalid JSON`（用 POST JSON body）。\n- 在 WC Node 进程里 `fetch('https://…')` 或 `fetch('/api/proxy')` → 403 / 无网络栈。\n- URL 带 `?token=` / 路径含 `/admin/` / 用 `http://` → 400 `upstream rejected`。\n- 依赖 302 到非白名单地址、或依赖 Cookie 会话 → 被逐跳校验 / 头过滤拦下。\n- 以为 `connect-src` / CSP 能替代 CORS 或白名单 → 不能；CSP 只是额外限制层。\n","examples/crawler-fetches.json":"{\n  \"_comment\": \"可直接传给 window.__piContainerRun(spec)，或在 /container?standalone=1 窗口里 postMessage。宿主页面（同源）是唯一可出网 realm；容器内 crawler.cjs 零网络调用，只解析已 mount 的 HTML 并写出 next.json 供下一轮。\",\n  \"__piContainer\": \"run\",\n  \"token\": \"crawl-demo-0\",\n  \"fetches\": [\n    {\n      \"url\": \"https://example.com/\",\n      \"path\": \"/workspace/pages/0_0.html\",\n      \"headers\": { \"User-Agent\": \"Mozilla/5.0 (compatible; one-agent-crawler/1.0)\" }\n    },\n    {\n      \"url\": \"https://news.ycombinator.com/\",\n      \"path\": \"/workspace/pages/0_1.html\",\n      \"headers\": { \"User-Agent\": \"Mozilla/5.0 (compatible; one-agent-crawler/1.0)\" }\n    }\n  ],\n  \"files\": {\n    \"/workspace/crawler.cjs\": \"<解析脚本源码：读 pages/*.html -> 写 out.json 与 next.json；不写 fetch>\",\n    \"/workspace/meta.json\": \"{\\\"depth\\\":0,\\\"allowHost\\\":null,\\\"seen\\\":[],\\\"pages\\\":{\\\"0_0.html\\\":\\\"https://example.com/\\\",\\\"0_1.html\\\":\\\"https://news.ycombinator.com/\\\"}}\"\n  },\n  \"command\": \"node\",\n  \"args\": [\"/workspace/crawler.cjs\"]\n}\n"},"resourceIndex":[{"path":"assets/container-check.md","kind":"assets","bytes":839,"chars":577},{"path":"evals/evals.json","kind":"evals","bytes":568,"chars":480},{"path":"examples/crawler-fetches.json","kind":"examples","bytes":1082,"chars":958},{"path":"examples/node-project.md","kind":"examples","bytes":399,"chars":241},{"path":"references/fetches-contract.md","kind":"references","bytes":4970,"chars":3416},{"path":"references/isolation.md","kind":"references","bytes":1061,"chars":727},{"path":"scripts/proxy_fetch.mjs","kind":"scripts","bytes":1036,"chars":854}]}],"budget":{"skills":8,"l1_chars":1289,"l2_all_chars":18191,"l2_largest_chars":4252,"l3_chars":58414,"l3_files":49,"conventional_chars":77894,"progressive_chars":5541,"saving_ratio":0.9289,"note":"conventional = L1 + 全部 L2 + 全部 L3 一次性内联；progressive = L1 常驻 + 命中 1 个技能的 L2"}};
/*
 * progressive-skills.js — one agent / Skills 三层渐进式披露运行时
 *
 *   L1  frontmatter  → 常驻系统提示，只给「何时该用」的最小信息
 *   L2  SKILL.md 正文 → 命中后加载，精简，末尾只列资源路径不列内容
 *   L3  scripts/ references/ assets/ examples/ evals/ → 按需由 read/shell 取用
 *
 * 纯 JS、零依赖、UMD：Node 用 require()，浏览器用 <script>，也可整段内联进 bundle。
 * 所有函数都不修改入参，便于在 IndexedDB / 状态管理之间安全传递。
 */
(function (root, factory) {
  if (false) module.exports = factory();
  else root.ProgressiveSkills = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var LAYER = Object.freeze({ L1: "frontmatter", L2: "SKILL.md", L3: "resources" });
  var L3_DIRS = ["scripts", "references", "assets", "examples", "evals"];
  var RESERVED = ["anthropic", "claude"];
  var OPTIONAL_FIELDS = [
    "when_to_use", "when-to-use", "paths", "allowed-tools", "allowed_tools",
    "disable-model-invocation", "user-invocable", "argument-hint", "arguments",
    "context", "agent", "model", "hooks", "license", "version"
  ];

  /* ---------------- 通用小工具 ---------------- */

  function norm(text) {
    return String(text == null ? "" : text).replace(/\r\n?/g, "\n");
  }

  function mimeOf(rel) {
    if (/\.(py|sh|js|mjs)$/i.test(rel)) return "text/x-script";
    if (/\.json$/i.test(rel)) return "application/json";
    if (/\.(md|mdx|txt)$/i.test(rel)) return "text/markdown";
    if (/\.(html|htm)$/i.test(rel)) return "text/html";
    if (/\.css$/i.test(rel)) return "text/css";
    return "text/plain";
  }

  /* -------- YAML frontmatter 的最小可用解析 --------
   * 只支持 SKILL.md 需要的子集：key: value、- 列表项、单行引号、布尔。
   * 不支持块标量/嵌套对象——刻意保持简单，避免引入 yaml 依赖。
   */
  function parseFrontmatter(raw) {
    var text = norm(raw);
    var lines = text.split("\n");
    var errors = [];
    if (lines[0].trim() !== "---") {
      errors.push("frontmatter 缺失：文件第一行必须是 ---（否则整份会被当成普通正文）");
      return { frontmatter: {}, body: text, errors: errors, hasFrontmatter: false };
    }
    var end = -1;
    for (var i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") { end = i; break; }
    }
    if (end < 0) {
      errors.push("frontmatter 未闭合：缺少第二个 --- 分隔行");
      return { frontmatter: {}, body: text, errors: errors, hasFrontmatter: false };
    }
    var fm = {};
    var currentList = null;
    for (var j = 1; j < end; j++) {
      var line = lines[j];
      if (!line.trim() || /^\s*#/.test(line)) continue;
      var item = line.match(/^\s*-\s+(.+?)\s*$/);
      if (item && currentList) {
        fm[currentList].push(unquote(item[1]));
        continue;
      }
      var kv = line.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
      if (!kv) { errors.push("第 " + (j + 1) + " 行无法解析：" + line); continue; }
      var key = kv[1];
      var val = kv[2].trim();
      if (val === "") {
        fm[key] = [];
        currentList = key;
      } else {
        fm[key] = coerce(unquote(val));
        currentList = null;
      }
    }
    var body = lines.slice(end + 1).join("\n").replace(/^\n+/, "");
    return { frontmatter: fm, body: body, errors: errors, hasFrontmatter: true };
  }

  function unquote(v) {
    return String(v).replace(/^['"]|['"]$/g, "").trim();
  }

  function coerce(v) {
    if (v === "true") return true;
    if (v === "false") return false;
    if (/^-?\d+$/.test(v)) return Number(v);
    return v;
  }

  /* -------- 严格口径校验（claude.ai / API 侧规范） -------- */
  function validateFrontmatter(fm, opts) {
    var errors = [];
    var warnings = [];
    opts = opts || {};
    var name = fm && fm.name;
    var desc = fm && fm.description;

    if (!name || typeof name !== "string") errors.push("name 必填");
    else {
      if (name.length > 64) errors.push("name 超过 64 字符：" + name.length);
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
        errors.push("name 只允许小写字母、数字、连字符，且不得以连字符开头/结尾：" + name);
      for (var r = 0; r < RESERVED.length; r++) {
        if (name.indexOf(RESERVED[r]) >= 0) errors.push("name 含保留词：" + RESERVED[r]);
      }
    }
    if (!desc || typeof desc !== "string") errors.push("description 必填");
    else {
      if (desc.length > 1024) errors.push("description 超过 1024 字符：" + desc.length);
      // 必须写「什么场景该用」，而不是功能清单
      if (!/(当|时|若|需|场景|使用|应该|请先|遇到|先加载|when|use |should|if )/i.test(desc))
        errors.push("description 缺少「使用时机」，应写成『当用户……时使用』而不是罗列功能");
      if (/关键词[:：]/.test(desc))
        warnings.push("description 里出现『关键词：』清单，建议改为使用场景描述");
    }
    Object.keys(fm || {}).forEach(function (k) {
      if (k !== "name" && k !== "description" && OPTIONAL_FIELDS.indexOf(k) < 0)
        warnings.push("未知 frontmatter 字段（将被忽略）：" + k);
    });
    if (opts.dirName && name && opts.dirName !== name)
      errors.push("name 与目录名不一致：" + opts.dirName + " != " + name);
    return { ok: errors.length === 0, errors: errors, warnings: warnings };
  }

  /* ---------------- Claude Code 完整兼容 ---------------- */

  /** glob -> RegExp：支持 **（跨目录）、*（单段）、?，用于 frontmatter.paths */
  function globToRegExp(glob) {
    var g = String(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&");
    // 先把通配符换成占位符，最后再展开，避免展开结果里的 * 被二次替换
    g = g.replace(/\*\*\//g, "\u0001").replace(/\*\*/g, "\u0002")
         .replace(/\*/g, "\u0003").replace(/\?/g, "\u0004");
    g = g.replace(/\u0001/g, "(?:.*/)?").replace(/\u0002/g, ".*")
         .replace(/\u0003/g, "[^/]*").replace(/\u0004/g, "[^/]");
    return new RegExp("^" + g + "$");
  }

  function pathGlobs(skill) {
    var v = (skill.frontmatter || {}).paths;
    if (!v) return [];
    if (Array.isArray(v)) return v.map(String);
    return String(v).split(",").map(function (x) { return x.trim(); }).filter(Boolean);
  }

  /** paths 为空 = 不受限；否则当前文件路径命中任一 glob 才激活 */
  function isActiveForPath(skill, filePath) {
    var globs = pathGlobs(skill);
    if (!globs.length || !filePath) return true;
    var path = norm(filePath);
    return globs.some(function (g) {
      try { return globToRegExp(g).test(path); } catch (e) { return false; }
    });
  }

  /** name 默认取目录名（Claude Code 口径），补齐 location / resources / body */
  function normalizeSkill(skill, opts) {
    opts = opts || {};
    var fm = Object.assign({}, skill.frontmatter || {});
    var name = fm.name || opts.dirName || skill.name || "skill";
    if (!fm.name) fm.name = name;
    if (!fm.description) fm.description = skill.description || "";
    var merged = Object.assign({}, skill, { name: name });
    return Object.assign({}, merged, {
      frontmatter: fm,
      location: locationOf(merged),
      resources: skill.resources || {},
      body: norm(skill.body != null ? skill.body : skill.content || "")
    });
  }

  /** allowed-tools：本轮免确认的工具，兼容字符串 / 数组 / 连字符与下划线写法 */
  function allowedTools(skill) {
    var fm = skill.frontmatter || {};
    var v = fm["allowed-tools"] || fm.allowed_tools;
    if (!v) return [];
    if (Array.isArray(v)) return v.map(String);
    return String(v).split(/[\s,]+/).map(function (x) { return x.trim(); }).filter(Boolean);
  }

  /** 运行方式：context: fork / agent / model / hooks + 调用权限 */
  function executionProfile(skill) {
    var fm = skill.frontmatter || {};
    return {
      context: fm.context || null,
      agent: fm.agent || null,
      model: fm.model || null,
      hooks: fm.hooks || null,
      allowedTools: allowedTools(skill),
      disableModelInvocation:
        fm["disable-model-invocation"] === true || fm.disable_model_invocation === true || fm.disableModelInvocation === true,
      userInvocable: fm["user-invocable"] !== false && fm.user_invocable !== false
    };
  }

  /** 存放位置决定生效范围：个人全局 / 项目共享 / 插件或企业托管 */
  function resolveScope(skill) {
    var loc = locationOf(skill);
    if (/^~\//.test(loc) || /^\/personal\//.test(loc)) return "personal";
    if (/(^|\/)plugins?\//i.test(loc) || /\.claude-plugin\//i.test(loc)) return "plugin";
    if (/^\/skills\//.test(loc) || /\.claude\/skills\//.test(loc)) return "project";
    return "project";
  }

  function argumentHint(skill) {
    var fm = skill.frontmatter || {};
    return fm["argument-hint"] || fm.argument_hint || fm.arguments || "";
  }

  /** "/" 菜单：user-invocable: false 的技能隐藏（不影响模型按 description 自动调用） */
  function renderSlashMenu(skills) {
    return (skills || []).filter(function (s) {
      return s.enabled !== false && executionProfile(s).userInvocable;
    }).map(function (s) {
      return {
        name: s.name,
        description: (s.frontmatter || {}).description || "",
        argumentHint: argumentHint(s),
        scope: resolveScope(s)
      };
    });
  }

  /** arguments / $name 占位替换（Claude Code 参数口径） */
  function applyArguments(skill, args) {
    var body = norm(skill.body != null ? skill.body : skill.content);
    var map = args || {};
    return body.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, function (m, k) {
      return Object.prototype.hasOwnProperty.call(map, k) ? String(map[k]) : m;
    });
  }

  /* ---------------- L1 ---------------- */

  function isInvocable(skill) {
    var fm = skill.frontmatter || {};
    return skill.enabled !== false && fm["disable-model-invocation"] !== true;
  }

  function locationOf(skill) {
    return skill.location || skill.path || "/skills/" + skill.name + "/SKILL.md";
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[<>&]/g, function (c) {
      return { "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c];
    });
  }

  /** L1：只输出「何时该用」的最小信息，常驻系统提示 */
  function renderL1Index(skills, opts) {
    opts = opts || {};
    var list = (skills || []).filter(function (s) {
      return isInvocable(s) && (!opts.activePath || isActiveForPath(s, opts.activePath));
    });
    if (!list.length)
      return "（无）当前没有已启用的 skill：禁止调用 skill 工具，禁止编造 skill 名称；请直接用 read/write/edit/shell/preview 完成任务。";
    return list.map(function (s) {
      return "<skill><name>" + esc(s.name) + "</name>" +
        "<description>" + esc((s.frontmatter || {}).description || s.description || "") + "</description>" +
        "<location>" + esc(locationOf(s)) + "</location></skill>";
    }).join("\n");
  }

  /** 配合 L1 注入的一段加载策略（一次性、极短） */
  function renderL1Policy() {
    return [
      "<skill_loading_policy>",
      "技能分三层，禁止一次性展开全部内容：",
      "1) 上方 <available_skills> 只是 L1 索引，常驻；按 description 判断是否命中，只用确切 <name> 调用 skill 工具。",
      "2) skill 工具返回 L2（SKILL.md 正文）与资源清单，正文常驻本轮对话。",
      "3) 只有正文里明确链接、且当前步骤真正需要的 resources，才用 read('/skills/<name>/<相对路径>') 取 L3；",
      "   scripts/ 下的脚本用 shell({language:'python', code: open('/skills/<name>/scripts/x.py').read() ...}) 执行，",
      "   不要把 L3 内容整篇复制进回答，也不要预读未用到的参考文档。",
      "</skill_loading_policy>"
    ].join("\n");
  }

  /* ---------------- L2 ---------------- */

  function resourceIndex(skill) {
    var res = skill.resources || {};
    return Object.keys(res).sort().map(function (rel) {
      var text = norm(res[rel]);
      var bytes = typeof TextEncoder !== "undefined"
        ? new TextEncoder().encode(text).length : text.length;
      return { path: rel, kind: rel.split("/")[0], chars: text.length, bytes: bytes };
    });
  }

  /** L2：命中后返回正文 + 资源清单（清单里只有路径，没有内容） */
  function loadL2(skill, opts) {
    opts = opts || {};
    if (!skill) return { ok: false, error: "未找到 skill" };
    var idx = resourceIndex(skill);
    var body = norm(skill.body != null ? skill.body : skill.content);
    if (body.length > 0 && /\s+$/.test(body) === false) body += "\n";
    var manifest = "";
    if (!opts.omitManifest && idx.length) {
      manifest = "\n\n<skill_resources skill=\"" + esc(skill.name) + "\">\n" +
        "以下文件不在本消息里，需要哪一份再用 read('/skills/" + esc(skill.name) + "/<相对路径>') 读取：\n" +
        idx.map(function (r) { return "- " + r.path + "  (" + r.kind + ", " + r.bytes + " 字符)"; }).join("\n") +
        "\n</skill_resources>";
    }
    return {
      ok: true,
      name: skill.name,
      layer: LAYER.L2,
      text: "<skill name=\"" + esc(skill.name) + "\">\n" + body + "</skill>" + manifest,
      body: body,
      resourceIndex: idx
    };
  }

  /* ---------------- L3 ---------------- */

  function safeRel(rel) {
    var p = norm(rel).trim().replace(/^\/+/, "");
    if (!p) return null;
    if (p.split("/").some(function (seg) { return seg === ".." || seg === "." || seg === ""; })) return null;
    if (/^[A-Za-z]:/.test(p) || /\\/.test(p)) return null;
    return p;
  }

  /** L3：按需读取单个资源，做路径穿越防护 */
  function loadL3(skill, rel) {
    var p = safeRel(rel);
    if (!p) return { ok: false, error: "非法资源路径：" + rel };
    if (!skill || !skill.resources) return { ok: false, error: "该 skill 没有 L3 资源" };
    var res = skill.resources;
    if (!Object.prototype.hasOwnProperty.call(res, p)) {
      // 容错：允许省略 /skills/<name>/ 前缀
      var prefix = "/skills/" + skill.name + "/";
      if (norm(rel).indexOf(prefix) === 0) {
        var stripped = safeRel(norm(rel).slice(prefix.length));
        if (stripped && Object.prototype.hasOwnProperty.call(res, stripped)) p = stripped;
        else return { ok: false, error: "资源不存在：" + p };
      } else return { ok: false, error: "资源不存在：" + p };
    }
    return { ok: true, path: "/skills/" + skill.name + "/" + p, content: res[p], mime: mimeOf(p) };
  }

  /**
   * 把 L1/L2/L3 展开成 VFS 共享只读文件。
   * 这是接入 one agent 的关键：项目已有 lt('/skills/**') → __global__ 的 fallback，
   * 以及 shell 执行前「共享技能文件全量同步进沙箱」的机制，无需新增工具。
   * 返回 [{path, content, mime, updated, shared, layer}]
   */
  function materializeL3(skills, opts) {
    opts = opts || {};
    var now = opts.now || Date.now();
    var out = [];
    (skills || []).forEach(function (s) {
      var base = "/skills/" + s.name;
      var fm = s.frontmatter || {};
      var head = "---\nname: " + s.name + "\ndescription: " + (fm.description || "") + "\n";
      // 完整回写 frontmatter，保证 VFS 里的 SKILL.md 与源技能包字段一致
      Object.keys(fm).forEach(function (k) {
        if (k === "name" || k === "description") return;
        var v = fm[k];
        if (v == null) return;
        if (Array.isArray(v)) {
          head += k + ":\n" + v.map(function (x) {
            return '  - "' + String(x).replace(/"/g, '\\"') + '"';
          }).join("\n") + "\n";
        } else if (typeof v === "object") {
          head += k + ": " + JSON.stringify(v) + "\n";
        } else head += k + ": " + String(v) + "\n";
      });
      head += "---\n\n";
      out.push({
        path: base + "/SKILL.md", content: head + norm(s.body != null ? s.body : s.content),
        mime: "text/markdown", updated: now, shared: true, layer: LAYER.L2
      });
      var res = s.resources || {};
      Object.keys(res).sort().forEach(function (rel) {
        var p = safeRel(rel);
        if (!p) return;
        out.push({
          path: base + "/" + p, content: norm(res[p]), mime: mimeOf(p),
          updated: now, shared: true, layer: LAYER.L3
        });
      });
    });
    return out;
  }

  /* ---------------- 预算 / 触发 / 兼容 ---------------- */

  function chars(o) { return norm(o).length; }

  /** 上下文占用估算（中文按 ~1.6 字符/token 粗估，仅用于对比，不是精确计费） */
  function contextBudget(skills) {
    var list = skills || [];
    var l1 = renderL1Index(list);
    var l2Total = 0, l3Total = 0, l3Files = 0, l2Max = 0;
    list.forEach(function (s) {
      var b = chars(s.body != null ? s.body : s.content);
      l2Total += b;
      if (b > l2Max) l2Max = b;
      var res = s.resources || {};
      Object.keys(res).forEach(function (k) { l3Total += chars(res[k]); l3Files++; });
    });
    var tok = function (c) { return Math.ceil(c / 1.6); };
    return {
      skills: list.length,
      l1_chars: chars(l1), l1_tokens: tok(chars(l1)),
      l2_all_chars: l2Total, l2_one_chars: l2Max,
      l3_all_chars: l3Total, l3_files: l3Files,
      conventional_chars: chars(l1) + l2Total + l3Total,
      progressive_chars: chars(l1) + l2Max,
      progressive_tokens: tok(chars(l1) + l2Max),
      saving_ratio: l2Total + l3Total > 0
        ? (1 - (chars(l1) + l2Max) / Math.max(1, chars(l1) + l2Total + l3Total)) : 0,
      note: "progressive = L1 常驻 + 命中 1 个技能的 L2；conventional = L1 + 全部 L2 + 全部 L3 一次性内联"
    };
  }

  /** 按 description 做粗粒度触发匹配（演示/回归用；线上由模型自行判断） */
  function matchByDescription(skills, query) {
    var q = norm(query).toLowerCase();
    function score(s) {
      var d = norm((s.frontmatter && s.frontmatter.description) || s.description || "").toLowerCase();
      var w = norm((s.frontmatter && s.frontmatter.when_to_use) || "").toLowerCase();
      var grams = [];
      for (var i = 0; i < q.length - 1; i++) grams.push(q.slice(i, i + 2));
      var hit = 0;
      grams.forEach(function (g) { if (d.indexOf(g) >= 0) hit++; if (w.indexOf(g) >= 0) hit += 2; });
      return hit / Math.max(1, grams.length);
    }
    return (skills || []).filter(isInvocable).map(function (s) {
      return { name: s.name, score: +score(s).toFixed(3) };
    }).sort(function (a, b) { return b.score - a.score; });
  }

  /** 把旧的单文件 skill 对象转成新结构，并标记 legacy 供审计 */
  function fromLegacySkill(obj) {
    var parsed = parseFrontmatter(obj.content || "");
    return {
      id: obj.id,
      name: obj.name,
      enabled: obj.enabled !== false,
      location: obj.path || "/skills/" + obj.name + "/SKILL.md",
      frontmatter: parsed.hasFrontmatter
        ? Object.assign({ name: obj.name, description: obj.description || "" }, parsed.frontmatter)
        : { name: obj.name, description: obj.description || "" },
      body: parsed.hasFrontmatter ? parsed.body : norm(obj.content),
      resources: {},
      legacy: true,
      legacyBytes: chars(obj.content)
    };
  }

  return {
    LAYER: LAYER,
    L3_DIRS: L3_DIRS,
    parseFrontmatter: parseFrontmatter,
    validateFrontmatter: validateFrontmatter,
    isInvocable: isInvocable,
    locationOf: locationOf,
    renderL1Index: renderL1Index,
    renderL1Policy: renderL1Policy,
    loadL2: loadL2,
    loadL3: loadL3,
    resourceIndex: resourceIndex,
    materializeL3: materializeL3,
    contextBudget: contextBudget,
    matchByDescription: matchByDescription,
    fromLegacySkill: fromLegacySkill,
    safeRel: safeRel,
    mimeOf: mimeOf,
    globToRegExp: globToRegExp,
    pathGlobs: pathGlobs,
    isActiveForPath: isActiveForPath,
    normalizeSkill: normalizeSkill,
    allowedTools: allowedTools,
    executionProfile: executionProfile,
    resolveScope: resolveScope,
    argumentHint: argumentHint,
    renderSlashMenu: renderSlashMenu,
    applyArguments: applyArguments
  };
});

/*
 * one-agent-skills-v2.js — 接入适配层
 *
 * 把「三层运行时 + registry.json」接到 one agent 现有的 4 个位置：
 *   Us()/__piSkills()  →  getSkillsV2()
 *   lp()               →  renderAvailableSkills()
 *   skill 工具 execute →  executeSkillTool()
 *   VFS 初始化循环     →  seedSkillFiles()
 *
 * 依赖：先加载 ../progressive-skills.js（UMD，挂 globalThis.ProgressiveSkills）。
 * 浏览器：<script src="progressive-skills.js"></script> 再加载本文件。
 * Node：const V2 = require("./one-agent-skills-v2.js")
 *
 * 不改 Worker、不改 /skills/** 静态目录；L3 走项目已有的 VFS 共享只读区。
 */
(function (root, factory) {
  var PS;
  if (false) {
    PS = require("../progressive-skills.js");
    module.exports = factory(PS);
  } else {
    PS = root.ProgressiveSkills;
    if (!PS) throw new Error("one-agent-skills-v2.js 需要先加载 progressive-skills.js");
    root.OneAgentSkillsV2 = factory(PS);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (PS) {
  "use strict";

  var GLOBAL_SESSION = "__global__";
  var KEEP_LEGACY_IDS = [];   // 对齐线上 __PI_KEEP_SKILL_IDS = []，防御 anthropic-* 老数据回流

  /**
   * 把 registry.json 的 skills 转成项目现有的 skill 对象。
   * 保留 content / path 字段以兼容旧 UI 与旧代码，新增 frontmatter / body / resources。
   */
  function getSkillsV2(registry, legacySkills, opts) {
    opts = opts || {};
    var out = (registry.skills || []).map(function (s) {
      return {
        id: s.id,
        name: s.name,
        description: (s.frontmatter && s.frontmatter.description) || s.description || "",
        enabled: s.enabled !== false,
        disableModelInvocation: s.frontmatter && s.frontmatter["disable-model-invocation"] === true,
        path: s.location,
        location: s.location,
        content: s.body,              // 兼容：旧 UI 直接读 content 展示
        body: s.body,                 // L2
        frontmatter: s.frontmatter,   // L1
        resources: s.resources || {},// L3
        resourceIndex: s.resourceIndex || [],
        layer: "v2"
      };
    });
    if (opts.mergeLegacy !== false && Array.isArray(legacySkills)) {
      legacySkills.forEach(function (old) {
        var id = String(old.id || "");
        if (id.indexOf("anthropic-") === 0 && KEEP_LEGACY_IDS.indexOf(id) < 0) return;
        if (out.some(function (s) { return s.name === old.name; })) return;
        var converted = PS.fromLegacySkill(old);
        converted.path = converted.location;
        converted.content = converted.body;
        out.push(converted);
      });
    }
    return out;
  }

  /** 替换 lp()：L1 索引，只含 name / description / location */
  function renderAvailableSkills(skills) {
    return "<available_skills>\n" + PS.renderL1Index(skills) + "\n</available_skills>";
  }

  /** 一次性注入的加载策略（放进 system prompt 的 runtime 段） */
  function renderPolicy() {
    return PS.renderL1Policy();
  }

  /**
   * 替换 skill 工具 execute：命中后只返回 L2 + 资源清单。
   * 返回 { ok, text, meta }；调用方按 ok 决定用 de() 还是 X()。
   */
  function executeSkillTool(skills, rawName, opts) {
    opts = opts || {};
    var raw = String(rawName || "").trim();
    // disable-model-invocation 只禁止「模型自动调用」，用户手动 @command / 斜杠命令仍可触发
    var manual = opts.manual === true || /^(?:\/skill:|@command:|\/)/.test(raw);
    // Claude Code 的三种手动调用写法：/skill:name、@command:name、/name
    var name = raw.replace(/^\/skill:/, "").replace(/^@command:/, "").replace(/^\//, "");
    var hit = (skills || []).find(function (s) {
      return s.name === name || s.name === "skill-" + name;
    });
    if (!hit || (!manual && !PS.isInvocable(hit))) {
      var available = (skills || []).filter(PS.isInvocable).map(function (s) { return s.name; }).join(", ") || "（无）";
      return {
        ok: false,
        text: "未找到 skill：" + name + "。请勿编造名称；直接用 read/write/edit/shell/preview 完成任务。可用：" + available,
        meta: {}
      };
    }
    // paths：按文件 glob 限定激活范围
    if (opts.activePath && !PS.isActiveForPath(hit, opts.activePath)) {
      return {
        ok: false,
        text: "技能 " + hit.name + " 的 paths 未覆盖当前文件（" + opts.activePath + "），本次不加载。",
        meta: { skill: hit.name, pathsSkipped: true }
      };
    }
    var profile = PS.executionProfile(hit);
    var original = norm(hit.body != null ? hit.body : hit.content);
    var argsApplied = false;
    if (opts.args && Object.keys(opts.args).length) {
      var substituted = PS.applyArguments(hit, opts.args);
      if (substituted !== original) {
        hit = Object.assign({}, hit, { body: substituted, content: substituted });
        argsApplied = true;
      }
    }
    var loaded = PS.loadL2(hit);
    return {
      ok: true,
      text: loaded.text,
      meta: {
        skill: hit.name, layer: "L2", resources: loaded.resourceIndex.length,
        location: PS.locationOf(hit), scope: PS.resolveScope(hit),
        allowedTools: profile.allowedTools, context: profile.context,
        agent: profile.agent, model: profile.model, hooks: profile.hooks,
        argumentHint: PS.argumentHint(hit), argumentsApplied: argsApplied
      }
    };
  }

  function norm(x) { return String(x == null ? "" : x).replace(/\r\n?/g, "\n"); }

  /**
   * 替换 VFS 初始化循环：把 SKILL.md + 全部 L3 展开成 /skills/** 共享只读文件。
   * 返回可直接 s.put(...) 的记录（已带 sessionId = __global__）。
   */
  function seedSkillFiles(skills, opts) {
    opts = opts || {};
    return PS.materializeL3(skills, { now: opts.now || Date.now() }).map(function (f) {
      return {
        path: f.path,
        content: f.content,
        mime: f.mime,
        updated: f.updated,
        sessionId: GLOBAL_SESSION,
        shared: true
      };
    });
  }

  /** 需要清理的旧文件：线上 DEL 列表里的 anthropic-* 技能路径 */
  function obsoletePaths() {
    // 与线上 Xa() 的 DEL 列表一致：清理老版本残留的单个 md 技能文件
    return [
      "/skills/landing-page/SKILL.md", "/skills/novel/SKILL.md",
      "/skills/snake-game/SKILL.md", "/skills/debug/SKILL.md",
      "/skills/docx/SKILL.md", "/skills/xlsx/SKILL.md",
      "/skills/pptx/SKILL.md", "/skills/pdf/SKILL.md",
      "/skills/academy-guide/SKILL.md", "/skills/algorithmic-art/SKILL.md",
      "/skills/brand-guidelines/SKILL.md", "/skills/canvas-design/SKILL.md",
      "/skills/discernment-nudge/SKILL.md", "/skills/doc-coauthoring/SKILL.md",
      "/skills/frontend-design/SKILL.md", "/skills/internal-comms/SKILL.md",
      "/skills/mcp-builder/SKILL.md", "/skills/skill-creator/SKILL.md",
      "/skills/slack-gif-creator/SKILL.md", "/skills/theme-factory/SKILL.md",
      "/skills/web-artifacts-builder/SKILL.md", "/skills/webapp-testing/SKILL.md",
      "/skills/file-docx/SKILL.md", "/skills/file-xlsx/SKILL.md",
      "/skills/file-pptx/SKILL.md", "/skills/file-text/SKILL.md",
      "/skills/file-image/SKILL.md"
    ];
  }

  /** 审计：还有多少 legacy 单文件技能 */
  function audit(skills) {
    var legacy = (skills || []).filter(function (s) { return s.legacy; });
    return {
      total: (skills || []).length,
      legacy: legacy.length,
      l3Files: (skills || []).reduce(function (n, s) { return n + Object.keys(s.resources || {}).length; }, 0),
      budget: PS.contextBudget(skills)
    };
  }

  return {
    GLOBAL_SESSION: GLOBAL_SESSION,
    getSkillsV2: getSkillsV2,
    renderAvailableSkills: renderAvailableSkills,
    renderPolicy: renderPolicy,
    executeSkillTool: executeSkillTool,
    seedSkillFiles: seedSkillFiles,
    obsoletePaths: obsoletePaths,
    audit: audit,
    renderSlashMenu: function (skills) { return PS.renderSlashMenu(skills); },
    activeSkills: function (skills, path) {
      return (skills || []).filter(function (s) { return PS.isActiveForPath(s, path); });
    },
    executionProfileOf: function (skills, name) {
      var hit = (skills || []).find(function (s) { return s.name === name; });
      return hit ? PS.executionProfile(hit) : null;
    },
    normalizeSkill: function (skill, opts) { return PS.normalizeSkill(skill, opts); }
  };
});

var __PI_PS = globalThis.ProgressiveSkills;
var __PI_V2 = globalThis.OneAgentSkillsV2;
/* === end skills v2 === */
window.__piPreviewMount = function (f, h) {
  if (!f) return;
  f.__piHtml = h;
  var fire = function () {
    try {
      f.contentWindow && f.contentWindow.postMessage({ __piPreviewSet: 1, html: f.__piHtml }, "*");
    } catch (e) {}
  };
  if (f.__piReady) {
    fire();
    return;
  }
  if (!f.__piBound) {
    f.__piBound = 1;
    f.addEventListener("load", function () {
      f.__piReady = 1;
      fire();
    });
  }
  f.src = "/preview";
};
(function () {
  const e = document.createElement("link").relList;
  if (e && e.supports && e.supports("modulepreload")) return;
  for (const i of document.querySelectorAll('link[rel="modulepreload"]')) s(i);
  new MutationObserver((i) => {
    for (const r of i)
      if (r.type === "childList")
        for (const o of r.addedNodes) o.tagName === "LINK" && o.rel === "modulepreload" && s(o);
  }).observe(document, { childList: !0, subtree: !0 });
  function n(i) {
    const r = {};
    return (
      i.integrity && (r.integrity = i.integrity),
      i.referrerPolicy && (r.referrerPolicy = i.referrerPolicy),
      i.crossOrigin === "use-credentials"
        ? (r.credentials = "include")
        : i.crossOrigin === "anonymous"
          ? (r.credentials = "omit")
          : (r.credentials = "same-origin"),
      r
    );
  }
  function s(i) {
    if (i.ep) return;
    i.ep = !0;
    const r = n(i);
    fetch(i.href, r);
  }
})();
const va = {
  xmlns: "http://www.w3.org/2000/svg",
  width: 24,
  height: 24,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": 2,
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
};
const Ta = ([t, e, n]) => {
    const s = document.createElementNS("http://www.w3.org/2000/svg", t);
    return (
      Object.keys(e).forEach((i) => {
        s.setAttribute(i, String(e[i]));
      }),
      n?.length &&
        n.forEach((i) => {
          const r = Ta(i);
          s.appendChild(r);
        }),
      s
    );
  },
  Zc = (t, e = {}) => {
    const s = { ...va, ...e };
    return Ta(["svg", s, t]);
  };
const ed = (t) => {
  for (const e in t) if (e.startsWith("aria-") || e === "role" || e === "title") return !0;
  return !1;
};
const td = (...t) =>
  t
    .filter((e, n, s) => !!e && e.trim() !== "" && s.indexOf(e) === n)
    .join(" ")
    .trim();
const nd = (t) =>
  t.replace(/^([A-Z])|[\s-_]+(\w)/g, (e, n, s) => (s ? s.toUpperCase() : n.toLowerCase()));
const sd = (t) => {
  const e = nd(t);
  return e.charAt(0).toUpperCase() + e.slice(1);
};
const id = (t) => Array.from(t.attributes).reduce((e, n) => ((e[n.name] = n.value), e), {}),
  yo = (t) =>
    typeof t == "string"
      ? t
      : !t || !t.class
        ? ""
        : t.class && typeof t.class == "string"
          ? t.class.split(" ")
          : t.class && Array.isArray(t.class)
            ? t.class
            : "",
  wo = (t, { nameAttr: e, icons: n, attrs: s }) => {
    const i = t.getAttribute(e);
    if (i == null) return;
    const r = sd(i),
      o = n[r];
    if (!o)
      return console.warn(`${t.outerHTML} icon name was not found in the provided icons object.`);
    const l = id(t),
      a = ed(l) ? {} : { "aria-hidden": "true" },
      c = { ...va, "data-lucide": i, ...a, ...s, ...l },
      d = yo(l),
      u = yo(s),
      h = td("lucide", `lucide-${i}`, ...d, ...u);
    h && Object.assign(c, { class: h });
    const g = Zc(o, c);
    return t.parentNode?.replaceChild(g, t);
  };
const rd = [
  [
    "path",
    {
      d: "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2",
    },
  ],
];
const od = [
  ["path", { d: "M5 12h14" }],
  ["path", { d: "m12 5 7 7-7 7" }],
];
const ad = [
  ["path", { d: "m5 12 7-7 7 7" }],
  ["path", { d: "M12 19V5" }],
];
const ld = [
  ["path", { d: "M12 7v14" }],
  [
    "path",
    {
      d: "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
    },
  ],
];
const cd = [["path", { d: "M20 6 9 17l-5-5" }]];
const dd = [["path", { d: "m6 9 6 6 6-6" }]];
const ud = [
  ["circle", { cx: "12", cy: "12", r: "10" }],
  ["path", { d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" }],
  ["path", { d: "M12 17h.01" }],
];
const pd = [
  ["path", { d: "m16 18 6-6-6-6" }],
  ["path", { d: "m8 6-6 6 6 6" }],
];
const hd = [
  ["rect", { width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" }],
  ["path", { d: "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" }],
];
const fd = [
  ["path", { d: "M12 15V3" }],
  ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }],
  ["path", { d: "m7 10 5 5 5-5" }],
];
const md = [
  [
    "path",
    {
      d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
    },
  ],
  ["path", { d: "M14 2v5a1 1 0 0 0 1 1h5" }],
  ["path", { d: "M10 9H8" }],
  ["path", { d: "M16 13H8" }],
  ["path", { d: "M16 17H8" }],
];
const gd = [
  [
    "path",
    {
      d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
    },
  ],
];
const yd = [
  ["path", { d: "m12 14 4-4" }],
  ["path", { d: "M3.34 19a10 10 0 1 1 17.32 0" }],
];
const wd = [
  ["path", { d: "M15 6a9 9 0 0 0-9 9V3" }],
  ["circle", { cx: "18", cy: "6", r: "3" }],
  ["circle", { cx: "6", cy: "18", r: "3" }],
];
const bd = [
  ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2", ry: "2" }],
  ["circle", { cx: "9", cy: "9", r: "2" }],
  ["path", { d: "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" }],
];
const kd = [
  [
    "path",
    {
      d: "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z",
    },
  ],
  ["path", { d: "M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12" }],
  ["path", { d: "M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17" }],
];
const xd = [
  ["path", { d: "M4 5h16" }],
  ["path", { d: "M4 12h16" }],
  ["path", { d: "M4 19h16" }],
];
const vd = [
  [
    "path",
    {
      d: "M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401",
    },
  ],
];
const Td = [
  ["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }],
  ["path", { d: "M15 3v18" }],
  ["path", { d: "m8 9 3 3-3 3" }],
];
const Sd = [
  [
    "path",
    {
      d: "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
    },
  ],
  ["path", { d: "m15 5 4 4" }],
];
const Ad = [
  [
    "path",
    { d: "M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" },
  ],
];
const Id = [
  ["path", { d: "M5 12h14" }],
  ["path", { d: "M12 5v14" }],
];
const _d = [
  ["path", { d: "M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" }],
  ["path", { d: "M21 3v5h-5" }],
  ["path", { d: "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" }],
  ["path", { d: "M8 16H3v5" }],
];
const Ed = [
  ["path", { d: "M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" }],
  ["path", { d: "M3 3v5h5" }],
];
const Cd = [
  ["path", { d: "m21 21-4.34-4.34" }],
  ["circle", { cx: "11", cy: "11", r: "8" }],
];
const Pd = [
  ["rect", { width: "20", height: "8", x: "2", y: "2", rx: "2", ry: "2" }],
  ["rect", { width: "20", height: "8", x: "2", y: "14", rx: "2", ry: "2" }],
  ["line", { x1: "6", x2: "6.01", y1: "6", y2: "6" }],
  ["line", { x1: "6", x2: "6.01", y1: "18", y2: "18" }],
];
const Rd = [
  [
    "path",
    {
      d: "M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915",
    },
  ],
  ["circle", { cx: "12", cy: "12", r: "3" }],
];
const $d = [
  [
    "path",
    {
      d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
    },
  ],
];
const Od = [
  ["path", { d: "M10 5H3" }],
  ["path", { d: "M12 19H3" }],
  ["path", { d: "M14 3v4" }],
  ["path", { d: "M16 17v4" }],
  ["path", { d: "M21 12h-9" }],
  ["path", { d: "M21 19h-5" }],
  ["path", { d: "M21 5h-7" }],
  ["path", { d: "M8 10v4" }],
  ["path", { d: "M8 12H3" }],
];
const Ld = [
  [
    "path",
    {
      d: "M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z",
    },
  ],
  ["path", { d: "M20 2v4" }],
  ["path", { d: "M22 4h-4" }],
  ["circle", { cx: "4", cy: "20", r: "2" }],
];
const Md = [["rect", { width: "18", height: "18", x: "3", y: "3", rx: "2" }]];
const Nd = [
  ["circle", { cx: "12", cy: "12", r: "4" }],
  ["path", { d: "M12 2v2" }],
  ["path", { d: "M12 20v2" }],
  ["path", { d: "m4.93 4.93 1.41 1.41" }],
  ["path", { d: "m17.66 17.66 1.41 1.41" }],
  ["path", { d: "M2 12h2" }],
  ["path", { d: "M20 12h2" }],
  ["path", { d: "m6.34 17.66-1.41 1.41" }],
  ["path", { d: "m19.07 4.93-1.41 1.41" }],
];
const Dd = [
  ["path", { d: "M12 19h8" }],
  ["path", { d: "m4 17 6-6-6-6" }],
];
const jd = [
  ["path", { d: "M10 11v6" }],
  ["path", { d: "M14 11v6" }],
  ["path", { d: "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" }],
  ["path", { d: "M3 6h18" }],
  ["path", { d: "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" }],
];
const Fd = [
  ["path", { d: "M12 3v12" }],
  ["path", { d: "m17 8-5-5-5 5" }],
  ["path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" }],
];
const Ud = [
  ["path", { d: "M18 6 6 18" }],
  ["path", { d: "m6 6 12 12" }],
];
const zd = [
  [
    "path",
    {
      d: "M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z",
    },
  ],
];
const Sa = ({
  icons: t = {},
  nameAttr: e = "data-lucide",
  attrs: n = {},
  root: s = document,
  inTemplates: i,
} = {}) => {
  if (!Object.values(t).length)
    throw new Error(`Please provide an icons object.
If you want to use all the icons you can import it like:
 \`import { createIcons, icons } from 'lucide';
lucide.createIcons({icons});\``);
  if (typeof s > "u") throw new Error("`createIcons()` only works in a browser environment.");
  if (
    (Array.from(s.querySelectorAll(`[${e}]`)).forEach((o) =>
      wo(o, { nameAttr: e, icons: t, attrs: n }),
    ),
    i &&
      Array.from(s.querySelectorAll("template")).forEach((l) =>
        Sa({ icons: t, nameAttr: e, attrs: n, root: l.content, inTemplates: i }),
      ),
    e === "data-lucide")
  ) {
    const o = s.querySelectorAll("[icon-name]");
    o.length > 0 &&
      (console.warn(
        "[Lucide] Some icons were found with the now deprecated icon-name attribute. These will still be replaced for backwards compatibility, but will no longer be supported in v1.0 and you should switch to data-lucide",
      ),
      Array.from(o).forEach((l) => wo(l, { nameAttr: "icon-name", icons: t, attrs: n })));
  }
};
function dr() {
  return {
    async: !1,
    breaks: !1,
    extensions: null,
    gfm: !0,
    hooks: null,
    pedantic: !1,
    renderer: null,
    silent: !1,
    tokenizer: null,
    walkTokens: null,
  };
}
var Nt = dr();
function Aa(t) {
  Nt = t;
}
var At = { exec: () => null };
function z(t, e = "") {
  let n = typeof t == "string" ? t : t.source,
    s = {
      replace: (i, r) => {
        let o = typeof r == "string" ? r : r.source;
        return (o = o.replace(he.caret, "$1")), (n = n.replace(i, o)), s;
      },
      getRegex: () => new RegExp(n, e),
    };
  return s;
}
var qd = (() => {
    try {
      return !!new RegExp("(?<=1)(?<!1)");
    } catch {
      return !1;
    }
  })(),
  he = {
    codeRemoveIndent: /^(?: {1,4}| {0,3}\t)/gm,
    outputLinkReplace: /\\([\[\]])/g,
    indentCodeCompensation: /^(\s+)(?:```)/,
    beginningSpace: /^\s+/,
    endingHash: /#$/,
    startingSpaceChar: /^ /,
    endingSpaceChar: / $/,
    nonSpaceChar: /[^ ]/,
    newLineCharGlobal: /\n/g,
    tabCharGlobal: /\t/g,
    multipleSpaceGlobal: /\s+/g,
    blankLine: /^[ \t]*$/,
    doubleBlankLine: /\n[ \t]*\n[ \t]*$/,
    blockquoteStart: /^ {0,3}>/,
    blockquoteSetextReplace: /\n {0,3}((?:=+|-+) *)(?=\n|$)/g,
    blockquoteSetextReplace2: /^ {0,3}>[ \t]?/gm,
    listReplaceNesting: /^ {1,4}(?=( {4})*[^ ])/g,
    listIsTask: /^\[[ xX]\] +\S/,
    listReplaceTask: /^\[[ xX]\] +/,
    listTaskCheckbox: /\[[ xX]\]/,
    anyLine: /\n.*\n/,
    hrefBrackets: /^<(.*)>$/,
    tableDelimiter: /[:|]/,
    tableAlignChars: /^\||\| *$/g,
    tableRowBlankLine: /\n[ \t]*$/,
    tableAlignRight: /^ *-+: *$/,
    tableAlignCenter: /^ *:-+: *$/,
    tableAlignLeft: /^ *:-+ *$/,
    startATag: /^<a /i,
    endATag: /^<\/a>/i,
    startPreScriptTag: /^<(pre|code|kbd|script)(\s|>)/i,
    endPreScriptTag: /^<\/(pre|code|kbd|script)(\s|>)/i,
    startAngleBracket: /^</,
    endAngleBracket: />$/,
    pedanticHrefTitle: /^([^'"]*[^\s])\s+(['"])(.*)\2/,
    unicodeAlphaNumeric: /[\p{L}\p{N}]/u,
    escapeTest: /[&<>"']/,
    escapeReplace: /[&<>"']/g,
    escapeTestNoEncode: /[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/,
    escapeReplaceNoEncode: /[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/g,
    caret: /(^|[^\[])\^/g,
    percentDecode: /%25/g,
    findPipe: /\|/g,
    splitPipe: / \|/,
    slashPipe: /\\\|/g,
    carriageReturn: /\r\n|\r/g,
    spaceLine: /^ +$/gm,
    notSpaceStart: /^\S*/,
    endingNewline: /\n$/,
    listItemRegex: (t) => new RegExp(`^( {0,3}${t})((?:[	 ][^\\n]*)?(?:\\n|$))`),
    nextBulletRegex: (t) =>
      new RegExp(`^ {0,${Math.min(3, t - 1)}}(?:[*+-]|\\d{1,9}[.)])((?:[ 	][^\\n]*)?(?:\\n|$))`),
    hrRegex: (t) =>
      new RegExp(`^ {0,${Math.min(3, t - 1)}}((?:- *){3,}|(?:_ *){3,}|(?:\\* *){3,})(?:\\n+|$)`),
    fencesBeginRegex: (t) => new RegExp(`^ {0,${Math.min(3, t - 1)}}(?:\`\`\`|~~~)`),
    headingBeginRegex: (t) => new RegExp(`^ {0,${Math.min(3, t - 1)}}#`),
    htmlBeginRegex: (t) => new RegExp(`^ {0,${Math.min(3, t - 1)}}<(?:[a-z].*>|!--)`, "i"),
    blockquoteBeginRegex: (t) => new RegExp(`^ {0,${Math.min(3, t - 1)}}>`),
  },
  Bd = /^(?:[ \t]*(?:\n|$))+/,
  Wd = /^((?: {4}| {0,3}\t)[^\n]+(?:\n(?:[ \t]*(?:\n|$))*)?)+/,
  Hd =
    /^ {0,3}(`{3,}(?=[^`\n]*(?:\n|$))|~{3,})([^\n]*)(?:\n|$)(?:|([\s\S]*?)(?:\n|$))(?: {0,3}\1[~`]* *(?=\n|$)|$)/,
  Zn = /^ {0,3}((?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)/,
  Gd = /^ {0,3}(#{1,6})(?=\s|$)(.*)(?:\n+|$)/,
  ur = / {0,3}(?:[*+-]|\d{1,9}[.)])/,
  Ia =
    /^(?!bull |blockCode|fences|blockquote|heading|html|table)((?:.|\n(?!\s*?\n|bull |blockCode|fences|blockquote|heading|html|table))+?)\n {0,3}(=+|-+) *(?:\n+|$)/,
  _a = z(Ia)
    .replace(/bull/g, ur)
    .replace(/blockCode/g, /(?: {4}| {0,3}\t)/)
    .replace(/fences/g, / {0,3}(?:`{3,}|~{3,})/)
    .replace(/blockquote/g, / {0,3}>/)
    .replace(/heading/g, / {0,3}#{1,6}/)
    .replace(/html/g, / {0,3}<[^\n>]+>\n/)
    .replace(/\|table/g, "")
    .getRegex(),
  Kd = z(Ia)
    .replace(/bull/g, ur)
    .replace(/blockCode/g, /(?: {4}| {0,3}\t)/)
    .replace(/fences/g, / {0,3}(?:`{3,}|~{3,})/)
    .replace(/blockquote/g, / {0,3}>/)
    .replace(/heading/g, / {0,3}#{1,6}/)
    .replace(/html/g, / {0,3}<[^\n>]+>\n/)
    .replace(/table/g, / {0,3}\|?(?:[:\- ]*\|)+[\:\- ]*\n/)
    .getRegex(),
  pr = /^([^\n]+(?:\n(?!hr|heading|lheading|blockquote|fences|list|html|table| +\n)[^\n]+)*)/,
  Vd = /^[^\n]+/,
  hr = /(?!\s*\])(?:\\[\s\S]|[^\[\]\\])+/,
  Yd = z(
    /^ {0,3}\[(label)\]: *(?:\n[ \t]*)?([^<\s][^\s]*|<.*?>)(?:(?: +(?:\n[ \t]*)?| *\n[ \t]*)(title))? *(?:\n+|$)/,
  )
    .replace("label", hr)
    .replace("title", /(?:"(?:\\"?|[^"\\])*"|'[^'\n]*(?:\n[^'\n]+)*\n?'|\([^()]*\))/)
    .getRegex(),
  Jd = z(/^(bull)([ \t][^\n]+?)?(?:\n|$)/)
    .replace(/bull/g, ur)
    .getRegex(),
  Ks =
    "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul",
  fr = /<!--(?:-?>|[\s\S]*?(?:-->|$))/,
  Qd = z(
    "^ {0,3}(?:<(script|pre|style|textarea)[\\s>][\\s\\S]*?(?:</\\1>[^\\n]*\\n+|$)|comment[^\\n]*(\\n+|$)|<\\?[\\s\\S]*?(?:\\?>\\n*|$)|<![A-Z][\\s\\S]*?(?:>\\n*|$)|<!\\[CDATA\\[[\\s\\S]*?(?:\\]\\]>\\n*|$)|</?(tag)(?: +|\\n|/?>)[\\s\\S]*?(?:(?:\\n[ 	]*)+\\n|$)|<(?!script|pre|style|textarea)([a-z][\\w-]*)(?:attribute)*? */?>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n[ 	]*)+\\n|$)|</(?!script|pre|style|textarea)[a-z][\\w-]*\\s*>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n[ 	]*)+\\n|$))",
    "i",
  )
    .replace("comment", fr)
    .replace("tag", Ks)
    .replace(
      "attribute",
      / +[a-zA-Z:_][\w.:-]*(?: *= *"[^"\n]*"| *= *'[^'\n]*'| *= *[^\s"'=<>`]+)?/,
    )
    .getRegex(),
  Ea = z(pr)
    .replace("hr", Zn)
    .replace("heading", " {0,3}#{1,6}(?:\\s|$)")
    .replace("|lheading", "")
    .replace("|table", "")
    .replace("blockquote", " {0,3}>")
    .replace("fences", " {0,3}(?:`{3,}(?=[^`\\n]*\\n)|~{3,})[^\\n]*\\n")
    .replace("list", " {0,3}(?:[*+-]|1[.)])[ \\t]")
    .replace("html", "</?(?:tag)(?: +|\\n|/?>)|<(?:script|pre|style|textarea|!--)")
    .replace("tag", Ks)
    .getRegex(),
  Xd = z(/^( {0,3}> ?(paragraph|[^\n]*)(?:\n|$))+/)
    .replace("paragraph", Ea)
    .getRegex(),
  mr = {
    blockquote: Xd,
    code: Wd,
    def: Yd,
    fences: Hd,
    heading: Gd,
    hr: Zn,
    html: Qd,
    lheading: _a,
    list: Jd,
    newline: Bd,
    paragraph: Ea,
    table: At,
    text: Vd,
  },
  bo = z(
    "^ *([^\\n ].*)\\n {0,3}((?:\\| *)?:?-+:? *(?:\\| *:?-+:? *)*(?:\\| *)?)(?:\\n((?:(?! *\\n|hr|heading|blockquote|code|fences|list|html).*(?:\\n|$))*)\\n*|$)",
  )
    .replace("hr", Zn)
    .replace("heading", " {0,3}#{1,6}(?:\\s|$)")
    .replace("blockquote", " {0,3}>")
    .replace("code", "(?: {4}| {0,3}	)[^\\n]")
    .replace("fences", " {0,3}(?:`{3,}(?=[^`\\n]*\\n)|~{3,})[^\\n]*\\n")
    .replace("list", " {0,3}(?:[*+-]|1[.)])[ \\t]")
    .replace("html", "</?(?:tag)(?: +|\\n|/?>)|<(?:script|pre|style|textarea|!--)")
    .replace("tag", Ks)
    .getRegex(),
  Zd = {
    ...mr,
    lheading: Kd,
    table: bo,
    paragraph: z(pr)
      .replace("hr", Zn)
      .replace("heading", " {0,3}#{1,6}(?:\\s|$)")
      .replace("|lheading", "")
      .replace("table", bo)
      .replace("blockquote", " {0,3}>")
      .replace("fences", " {0,3}(?:`{3,}(?=[^`\\n]*\\n)|~{3,})[^\\n]*\\n")
      .replace("list", " {0,3}(?:[*+-]|1[.)])[ \\t]")
      .replace("html", "</?(?:tag)(?: +|\\n|/?>)|<(?:script|pre|style|textarea|!--)")
      .replace("tag", Ks)
      .getRegex(),
  },
  eu = {
    ...mr,
    html: z(
      `^ *(?:comment *(?:\\n|\\s*$)|<(tag)[\\s\\S]+?</\\1> *(?:\\n{2,}|\\s*$)|<tag(?:"[^"]*"|'[^']*'|\\s[^'"/>\\s]*)*?/?> *(?:\\n{2,}|\\s*$))`,
    )
      .replace("comment", fr)
      .replace(
        /tag/g,
        "(?!(?:a|em|strong|small|s|cite|q|dfn|abbr|data|time|code|var|samp|kbd|sub|sup|i|b|u|mark|ruby|rt|rp|bdi|bdo|span|br|wbr|ins|del|img)\\b)\\w+(?!:|[^\\w\\s@]*@)\\b",
      )
      .getRegex(),
    def: /^ *\[([^\]]+)\]: *<?([^\s>]+)>?(?: +(["(][^\n]+[")]))? *(?:\n+|$)/,
    heading: /^(#{1,6})(.*)(?:\n+|$)/,
    fences: At,
    lheading: /^(.+?)\n {0,3}(=+|-+) *(?:\n+|$)/,
    paragraph: z(pr)
      .replace("hr", Zn)
      .replace(
        "heading",
        ` *#{1,6} *[^
]`,
      )
      .replace("lheading", _a)
      .replace("|table", "")
      .replace("blockquote", " {0,3}>")
      .replace("|fences", "")
      .replace("|list", "")
      .replace("|html", "")
      .replace("|tag", "")
      .getRegex(),
  },
  tu = /^\\([!"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~])/,
  nu = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/,
  Ca = /^( {2,}|\\)\n(?!\s*$)/,
  su = /^(`+|[^`])(?:(?= {2,}\n)|[\s\S]*?(?:(?=[\\<!\[`*_]|\b_|$)|[^ ](?= {2,}\n)))/,
  pn = /[\p{P}\p{S}]/u,
  Vs = /[\s\p{P}\p{S}]/u,
  gr = /[^\s\p{P}\p{S}]/u,
  iu = z(/^((?![*_])punctSpace)/, "u")
    .replace(/punctSpace/g, Vs)
    .getRegex(),
  Pa = /(?!~)[\p{P}\p{S}]/u,
  ru = /(?!~)[\s\p{P}\p{S}]/u,
  ou = /(?:[^\s\p{P}\p{S}]|~)/u,
  au = z(/link|precode-code|html/, "g")
    .replace(
      "link",
      /\[(?:[^\[\]`]|(?<a>`+)[^`]+\k<a>(?!`))*?\]\((?:\\[\s\S]|[^\\\(\)]|\((?:\\[\s\S]|[^\\\(\)])*\))*\)/,
    )
    .replace("precode-", qd ? "(?<!`)()" : "(^^|[^`])")
    .replace("code", /(?<b>`+)[^`]+\k<b>(?!`)/)
    .replace("html", /<(?! )[^<>]*?>/)
    .getRegex(),
  Ra = /^(?:\*+(?:((?!\*)punct)|([^\s*]))?)|^_+(?:((?!_)punct)|([^\s_]))?/,
  lu = z(Ra, "u").replace(/punct/g, pn).getRegex(),
  cu = z(Ra, "u").replace(/punct/g, Pa).getRegex(),
  $a =
    "^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)|[^*]+(?=[^*])|(?!\\*)punct(\\*+)(?=[\\s]|$)|notPunctSpace(\\*+)(?!\\*)(?=punctSpace|$)|(?!\\*)punctSpace(\\*+)(?=notPunctSpace)|[\\s](\\*+)(?!\\*)(?=punct)|(?!\\*)punct(\\*+)(?!\\*)(?=punct)|notPunctSpace(\\*+)(?=notPunctSpace)",
  du = z($a, "gu")
    .replace(/notPunctSpace/g, gr)
    .replace(/punctSpace/g, Vs)
    .replace(/punct/g, pn)
    .getRegex(),
  uu = z($a, "gu")
    .replace(/notPunctSpace/g, ou)
    .replace(/punctSpace/g, ru)
    .replace(/punct/g, Pa)
    .getRegex(),
  pu = z(
    "^[^_*]*?\\*\\*[^_*]*?_[^_*]*?(?=\\*\\*)|[^_]+(?=[^_])|(?!_)punct(_+)(?=[\\s]|$)|notPunctSpace(_+)(?!_)(?=punctSpace|$)|(?!_)punctSpace(_+)(?=notPunctSpace)|[\\s](_+)(?!_)(?=punct)|(?!_)punct(_+)(?!_)(?=punct)",
    "gu",
  )
    .replace(/notPunctSpace/g, gr)
    .replace(/punctSpace/g, Vs)
    .replace(/punct/g, pn)
    .getRegex(),
  hu = z(/^~~?(?:((?!~)punct)|[^\s~])/, "u")
    .replace(/punct/g, pn)
    .getRegex(),
  fu =
    "^[^~]+(?=[^~])|(?!~)punct(~~?)(?=[\\s]|$)|notPunctSpace(~~?)(?!~)(?=punctSpace|$)|(?!~)punctSpace(~~?)(?=notPunctSpace)|[\\s](~~?)(?!~)(?=punct)|(?!~)punct(~~?)(?!~)(?=punct)|notPunctSpace(~~?)(?=notPunctSpace)",
  mu = z(fu, "gu")
    .replace(/notPunctSpace/g, gr)
    .replace(/punctSpace/g, Vs)
    .replace(/punct/g, pn)
    .getRegex(),
  gu = z(/\\(punct)/, "gu")
    .replace(/punct/g, pn)
    .getRegex(),
  yu = z(/^<(scheme:[^\s\x00-\x1f<>]*|email)>/)
    .replace("scheme", /[a-zA-Z][a-zA-Z0-9+.-]{1,31}/)
    .replace(
      "email",
      /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+(@)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+(?![-_])/,
    )
    .getRegex(),
  wu = z(fr).replace("(?:-->|$)", "-->").getRegex(),
  bu = z(
    "^comment|^</[a-zA-Z][\\w:-]*\\s*>|^<[a-zA-Z][\\w-]*(?:attribute)*?\\s*/?>|^<\\?[\\s\\S]*?\\?>|^<![a-zA-Z]+\\s[\\s\\S]*?>|^<!\\[CDATA\\[[\\s\\S]*?\\]\\]>",
  )
    .replace("comment", wu)
    .replace(
      "attribute",
      /\s+[a-zA-Z:_][\w.:-]*(?:\s*=\s*"[^"]*"|\s*=\s*'[^']*'|\s*=\s*[^\s"'=<>`]+)?/,
    )
    .getRegex(),
  Ns = /(?:\[(?:\\[\s\S]|[^\[\]\\])*\]|\\[\s\S]|`+(?!`)[^`]*?`+(?!`)|``+(?=\])|[^\[\]\\`])*?/,
  ku = z(/^!?\[(label)\]\(\s*(href)(?:(?:[ \t]+(?:\n[ \t]*)?|\n[ \t]*)(title))?\s*\)/)
    .replace("label", Ns)
    .replace("href", /<(?:\\.|[^\n<>\\])+>|[^ \t\n\x00-\x1f]*/)
    .replace("title", /"(?:\\"?|[^"\\])*"|'(?:\\'?|[^'\\])*'|\((?:\\\)?|[^)\\])*\)/)
    .getRegex(),
  Oa = z(/^!?\[(label)\]\[(ref)\]/)
    .replace("label", Ns)
    .replace("ref", hr)
    .getRegex(),
  La = z(/^!?\[(ref)\](?:\[\])?/)
    .replace("ref", hr)
    .getRegex(),
  xu = z("reflink|nolink(?!\\()", "g").replace("reflink", Oa).replace("nolink", La).getRegex(),
  ko = /[hH][tT][tT][pP][sS]?|[fF][tT][pP]/,
  yr = {
    _backpedal: At,
    anyPunctuation: gu,
    autolink: yu,
    blockSkip: au,
    br: Ca,
    code: nu,
    del: At,
    delLDelim: At,
    delRDelim: At,
    emStrongLDelim: lu,
    emStrongRDelimAst: du,
    emStrongRDelimUnd: pu,
    escape: tu,
    link: ku,
    nolink: La,
    punctuation: iu,
    reflink: Oa,
    reflinkSearch: xu,
    tag: bu,
    text: su,
    url: At,
  },
  vu = {
    ...yr,
    link: z(/^!?\[(label)\]\((.*?)\)/)
      .replace("label", Ns)
      .getRegex(),
    reflink: z(/^!?\[(label)\]\s*\[([^\]]*)\]/)
      .replace("label", Ns)
      .getRegex(),
  },
  Qi = {
    ...yr,
    emStrongRDelimAst: uu,
    emStrongLDelim: cu,
    delLDelim: hu,
    delRDelim: mu,
    url: z(/^((?:protocol):\/\/|www\.)(?:[a-zA-Z0-9\-]+\.?)+[^\s<]*|^email/)
      .replace("protocol", ko)
      .replace("email", /[A-Za-z0-9._+-]+(@)[a-zA-Z0-9-_]+(?:\.[a-zA-Z0-9-_]*[a-zA-Z0-9])+(?![-_])/)
      .getRegex(),
    _backpedal: /(?:[^?!.,:;*_'"~()&]+|\([^)]*\)|&(?![a-zA-Z0-9]+;$)|[?!.,:;*_'"~)]+(?!$))+/,
    del: /^(~~?)(?=[^\s~])((?:\\[\s\S]|[^\\])*?(?:\\[\s\S]|[^\s~\\]))\1(?=[^~]|$)/,
    text: z(
      /^([`~]+|[^`~])(?:(?= {2,}\n)|(?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)|[\s\S]*?(?:(?=[\\<!\[`*~_]|\b_|protocol:\/\/|www\.|$)|[^ ](?= {2,}\n)|[^a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-](?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)))/,
    )
      .replace("protocol", ko)
      .getRegex(),
  },
  Tu = {
    ...Qi,
    br: z(Ca).replace("{2,}", "*").getRegex(),
    text: z(Qi.text)
      .replace("\\b_", "\\b_| {2,}\\n")
      .replace(/\{2,\}/g, "*")
      .getRegex(),
  },
  ms = { normal: mr, gfm: Zd, pedantic: eu },
  xn = { normal: yr, gfm: Qi, breaks: Tu, pedantic: vu },
  Su = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" },
  xo = (t) => Su[t];
function qe(t, e) {
  if (e) {
    if (he.escapeTest.test(t)) return t.replace(he.escapeReplace, xo);
  } else if (he.escapeTestNoEncode.test(t)) return t.replace(he.escapeReplaceNoEncode, xo);
  return t;
}
function vo(t) {
  try {
    t = encodeURI(t).replace(he.percentDecode, "%");
  } catch {
    return null;
  }
  return t;
}
function To(t, e) {
  let n = t.replace(he.findPipe, (r, o, l) => {
      let a = !1,
        c = o;
      for (; --c >= 0 && l[c] === "\\"; ) a = !a;
      return a ? "|" : " |";
    }),
    s = n.split(he.splitPipe),
    i = 0;
  if ((s[0].trim() || s.shift(), s.length > 0 && !s.at(-1)?.trim() && s.pop(), e))
    if (s.length > e) s.splice(e);
    else for (; s.length < e; ) s.push("");
  for (; i < s.length; i++) s[i] = s[i].trim().replace(he.slashPipe, "|");
  return s;
}
function vn(t, e, n) {
  let s = t.length;
  if (s === 0) return "";
  let i = 0;
  for (; i < s && t.charAt(s - i - 1) === e; ) i++;
  return t.slice(0, s - i);
}
function Au(t, e) {
  if (t.indexOf(e[1]) === -1) return -1;
  let n = 0;
  for (let s = 0; s < t.length; s++)
    if (t[s] === "\\") s++;
    else if (t[s] === e[0]) n++;
    else if (t[s] === e[1] && (n--, n < 0)) return s;
  return n > 0 ? -2 : -1;
}
function Iu(t, e = 0) {
  let n = e,
    s = "";
  for (let i of t)
    if (i === "	") {
      let r = 4 - (n % 4);
      (s += " ".repeat(r)), (n += r);
    } else (s += i), n++;
  return s;
}
function So(t, e, n, s, i) {
  let r = e.href,
    o = e.title || null,
    l = t[1].replace(i.other.outputLinkReplace, "$1");
  s.state.inLink = !0;
  let a = {
    type: t[0].charAt(0) === "!" ? "image" : "link",
    raw: n,
    href: r,
    title: o,
    text: l,
    tokens: s.inlineTokens(l),
  };
  return (s.state.inLink = !1), a;
}
function _u(t, e, n) {
  let s = t.match(n.other.indentCodeCompensation);
  if (s === null) return e;
  let i = s[1];
  return e
    .split(
      `
`,
    )
    .map((r) => {
      let o = r.match(n.other.beginningSpace);
      if (o === null) return r;
      let [l] = o;
      return l.length >= i.length ? r.slice(i.length) : r;
    }).join(`
`);
}
var Ds = class {
    options;
    rules;
    lexer;
    constructor(t) {
      this.options = t || Nt;
    }
    space(t) {
      let e = this.rules.block.newline.exec(t);
      if (e && e[0].length > 0) return { type: "space", raw: e[0] };
    }
    code(t) {
      let e = this.rules.block.code.exec(t);
      if (e) {
        let n = e[0].replace(this.rules.other.codeRemoveIndent, "");
        return {
          type: "code",
          raw: e[0],
          codeBlockStyle: "indented",
          text: this.options.pedantic
            ? n
            : vn(
                n,
                `
`,
              ),
        };
      }
    }
    fences(t) {
      let e = this.rules.block.fences.exec(t);
      if (e) {
        let n = e[0],
          s = _u(n, e[3] || "", this.rules);
        return {
          type: "code",
          raw: n,
          lang: e[2] ? e[2].trim().replace(this.rules.inline.anyPunctuation, "$1") : e[2],
          text: s,
        };
      }
    }
    heading(t) {
      let e = this.rules.block.heading.exec(t);
      if (e) {
        let n = e[2].trim();
        if (this.rules.other.endingHash.test(n)) {
          let s = vn(n, "#");
          (this.options.pedantic || !s || this.rules.other.endingSpaceChar.test(s)) &&
            (n = s.trim());
        }
        return {
          type: "heading",
          raw: e[0],
          depth: e[1].length,
          text: n,
          tokens: this.lexer.inline(n),
        };
      }
    }
    hr(t) {
      let e = this.rules.block.hr.exec(t);
      if (e)
        return {
          type: "hr",
          raw: vn(
            e[0],
            `
`,
          ),
        };
    }
    blockquote(t) {
      let e = this.rules.block.blockquote.exec(t);
      if (e) {
        let n = vn(
            e[0],
            `
`,
          ).split(`
`),
          s = "",
          i = "",
          r = [];
        for (; n.length > 0; ) {
          let o = !1,
            l = [],
            a;
          for (a = 0; a < n.length; a++)
            if (this.rules.other.blockquoteStart.test(n[a])) l.push(n[a]), (o = !0);
            else if (!o) l.push(n[a]);
            else break;
          n = n.slice(a);
          let c = l.join(`
`),
            d = c
              .replace(
                this.rules.other.blockquoteSetextReplace,
                `
    $1`,
              )
              .replace(this.rules.other.blockquoteSetextReplace2, "");
          (s = s
            ? `${s}
${c}`
            : c),
            (i = i
              ? `${i}
${d}`
              : d);
          let u = this.lexer.state.top;
          if (
            ((this.lexer.state.top = !0),
            this.lexer.blockTokens(d, r, !0),
            (this.lexer.state.top = u),
            n.length === 0)
          )
            break;
          let h = r.at(-1);
          if (h?.type === "code") break;
          if (h?.type === "blockquote") {
            let g = h,
              b =
                g.raw +
                `
` +
                n.join(`
`),
              y = this.blockquote(b);
            (r[r.length - 1] = y),
              (s = s.substring(0, s.length - g.raw.length) + y.raw),
              (i = i.substring(0, i.length - g.text.length) + y.text);
            break;
          } else if (h?.type === "list") {
            let g = h,
              b =
                g.raw +
                `
` +
                n.join(`
`),
              y = this.list(b);
            (r[r.length - 1] = y),
              (s = s.substring(0, s.length - h.raw.length) + y.raw),
              (i = i.substring(0, i.length - g.raw.length) + y.raw),
              (n = b.substring(r.at(-1).raw.length).split(`
`));
            continue;
          }
        }
        return { type: "blockquote", raw: s, tokens: r, text: i };
      }
    }
    list(t) {
      let e = this.rules.block.list.exec(t);
      if (e) {
        let n = e[1].trim(),
          s = n.length > 1,
          i = {
            type: "list",
            raw: "",
            ordered: s,
            start: s ? +n.slice(0, -1) : "",
            loose: !1,
            items: [],
          };
        (n = s ? `\\d{1,9}\\${n.slice(-1)}` : `\\${n}`),
          this.options.pedantic && (n = s ? n : "[*+-]");
        let r = this.rules.other.listItemRegex(n),
          o = !1;
        for (; t; ) {
          let a = !1,
            c = "",
            d = "";
          if (!(e = r.exec(t)) || this.rules.block.hr.test(t)) break;
          (c = e[0]), (t = t.substring(c.length));
          let u = Iu(
              e[2].split(
                `
`,
                1,
              )[0],
              e[1].length,
            ),
            h = t.split(
              `
`,
              1,
            )[0],
            g = !u.trim(),
            b = 0;
          if (
            (this.options.pedantic
              ? ((b = 2), (d = u.trimStart()))
              : g
                ? (b = e[1].length + 1)
                : ((b = u.search(this.rules.other.nonSpaceChar)),
                  (b = b > 4 ? 1 : b),
                  (d = u.slice(b)),
                  (b += e[1].length)),
            g &&
              this.rules.other.blankLine.test(h) &&
              ((c +=
                h +
                `
`),
              (t = t.substring(h.length + 1)),
              (a = !0)),
            !a)
          ) {
            let y = this.rules.other.nextBulletRegex(b),
              f = this.rules.other.hrRegex(b),
              k = this.rules.other.fencesBeginRegex(b),
              T = this.rules.other.headingBeginRegex(b),
              _ = this.rules.other.htmlBeginRegex(b),
              P = this.rules.other.blockquoteBeginRegex(b);
            for (; t; ) {
              let R = t.split(
                  `
`,
                  1,
                )[0],
                D;
              if (
                ((h = R),
                this.options.pedantic
                  ? ((h = h.replace(this.rules.other.listReplaceNesting, "  ")), (D = h))
                  : (D = h.replace(this.rules.other.tabCharGlobal, "    ")),
                k.test(h) || T.test(h) || _.test(h) || P.test(h) || y.test(h) || f.test(h))
              )
                break;
              if (D.search(this.rules.other.nonSpaceChar) >= b || !h.trim())
                d +=
                  `
` + D.slice(b);
              else {
                if (
                  g ||
                  u
                    .replace(this.rules.other.tabCharGlobal, "    ")
                    .search(this.rules.other.nonSpaceChar) >= 4 ||
                  k.test(u) ||
                  T.test(u) ||
                  f.test(u)
                )
                  break;
                d +=
                  `
` + h;
              }
              (g = !h.trim()),
                (c +=
                  R +
                  `
`),
                (t = t.substring(R.length + 1)),
                (u = D.slice(b));
            }
          }
          i.loose || (o ? (i.loose = !0) : this.rules.other.doubleBlankLine.test(c) && (o = !0)),
            i.items.push({
              type: "list_item",
              raw: c,
              task: !!this.options.gfm && this.rules.other.listIsTask.test(d),
              loose: !1,
              text: d,
              tokens: [],
            }),
            (i.raw += c);
        }
        let l = i.items.at(-1);
        if (l) (l.raw = l.raw.trimEnd()), (l.text = l.text.trimEnd());
        else return;
        i.raw = i.raw.trimEnd();
        for (let a of i.items) {
          if (
            ((this.lexer.state.top = !1), (a.tokens = this.lexer.blockTokens(a.text, [])), a.task)
          ) {
            if (
              ((a.text = a.text.replace(this.rules.other.listReplaceTask, "")),
              a.tokens[0]?.type === "text" || a.tokens[0]?.type === "paragraph")
            ) {
              (a.tokens[0].raw = a.tokens[0].raw.replace(this.rules.other.listReplaceTask, "")),
                (a.tokens[0].text = a.tokens[0].text.replace(this.rules.other.listReplaceTask, ""));
              for (let d = this.lexer.inlineQueue.length - 1; d >= 0; d--)
                if (this.rules.other.listIsTask.test(this.lexer.inlineQueue[d].src)) {
                  this.lexer.inlineQueue[d].src = this.lexer.inlineQueue[d].src.replace(
                    this.rules.other.listReplaceTask,
                    "",
                  );
                  break;
                }
            }
            let c = this.rules.other.listTaskCheckbox.exec(a.raw);
            if (c) {
              let d = { type: "checkbox", raw: c[0] + " ", checked: c[0] !== "[ ]" };
              (a.checked = d.checked),
                i.loose
                  ? a.tokens[0] &&
                    ["paragraph", "text"].includes(a.tokens[0].type) &&
                    "tokens" in a.tokens[0] &&
                    a.tokens[0].tokens
                    ? ((a.tokens[0].raw = d.raw + a.tokens[0].raw),
                      (a.tokens[0].text = d.raw + a.tokens[0].text),
                      a.tokens[0].tokens.unshift(d))
                    : a.tokens.unshift({ type: "paragraph", raw: d.raw, text: d.raw, tokens: [d] })
                  : a.tokens.unshift(d);
            }
          }
          if (!i.loose) {
            let c = a.tokens.filter((u) => u.type === "space"),
              d = c.length > 0 && c.some((u) => this.rules.other.anyLine.test(u.raw));
            i.loose = d;
          }
        }
        if (i.loose)
          for (let a of i.items) {
            a.loose = !0;
            for (let c of a.tokens) c.type === "text" && (c.type = "paragraph");
          }
        return i;
      }
    }
    html(t) {
      let e = this.rules.block.html.exec(t);
      if (e)
        return {
          type: "html",
          block: !0,
          raw: e[0],
          pre: e[1] === "pre" || e[1] === "script" || e[1] === "style",
          text: e[0],
        };
    }
    def(t) {
      let e = this.rules.block.def.exec(t);
      if (e) {
        let n = e[1].toLowerCase().replace(this.rules.other.multipleSpaceGlobal, " "),
          s = e[2]
            ? e[2]
                .replace(this.rules.other.hrefBrackets, "$1")
                .replace(this.rules.inline.anyPunctuation, "$1")
            : "",
          i = e[3]
            ? e[3].substring(1, e[3].length - 1).replace(this.rules.inline.anyPunctuation, "$1")
            : e[3];
        return { type: "def", tag: n, raw: e[0], href: s, title: i };
      }
    }
    table(t) {
      let e = this.rules.block.table.exec(t);
      if (!e || !this.rules.other.tableDelimiter.test(e[2])) return;
      let n = To(e[1]),
        s = e[2].replace(this.rules.other.tableAlignChars, "").split("|"),
        i = e[3]?.trim()
          ? e[3].replace(this.rules.other.tableRowBlankLine, "").split(`
`)
          : [],
        r = { type: "table", raw: e[0], header: [], align: [], rows: [] };
      if (n.length === s.length) {
        for (let o of s)
          this.rules.other.tableAlignRight.test(o)
            ? r.align.push("right")
            : this.rules.other.tableAlignCenter.test(o)
              ? r.align.push("center")
              : this.rules.other.tableAlignLeft.test(o)
                ? r.align.push("left")
                : r.align.push(null);
        for (let o = 0; o < n.length; o++)
          r.header.push({
            text: n[o],
            tokens: this.lexer.inline(n[o]),
            header: !0,
            align: r.align[o],
          });
        for (let o of i)
          r.rows.push(
            To(o, r.header.length).map((l, a) => ({
              text: l,
              tokens: this.lexer.inline(l),
              header: !1,
              align: r.align[a],
            })),
          );
        return r;
      }
    }
    lheading(t) {
      let e = this.rules.block.lheading.exec(t);
      if (e) {
        let n = e[1].trim();
        return {
          type: "heading",
          raw: e[0],
          depth: e[2].charAt(0) === "=" ? 1 : 2,
          text: n,
          tokens: this.lexer.inline(n),
        };
      }
    }
    paragraph(t) {
      let e = this.rules.block.paragraph.exec(t);
      if (e) {
        let n =
          e[1].charAt(e[1].length - 1) ===
          `
`
            ? e[1].slice(0, -1)
            : e[1];
        return { type: "paragraph", raw: e[0], text: n, tokens: this.lexer.inline(n) };
      }
    }
    text(t) {
      let e = this.rules.block.text.exec(t);
      if (e) return { type: "text", raw: e[0], text: e[0], tokens: this.lexer.inline(e[0]) };
    }
    escape(t) {
      let e = this.rules.inline.escape.exec(t);
      if (e) return { type: "escape", raw: e[0], text: e[1] };
    }
    tag(t) {
      let e = this.rules.inline.tag.exec(t);
      if (e)
        return (
          !this.lexer.state.inLink && this.rules.other.startATag.test(e[0])
            ? (this.lexer.state.inLink = !0)
            : this.lexer.state.inLink &&
              this.rules.other.endATag.test(e[0]) &&
              (this.lexer.state.inLink = !1),
          !this.lexer.state.inRawBlock && this.rules.other.startPreScriptTag.test(e[0])
            ? (this.lexer.state.inRawBlock = !0)
            : this.lexer.state.inRawBlock &&
              this.rules.other.endPreScriptTag.test(e[0]) &&
              (this.lexer.state.inRawBlock = !1),
          {
            type: "html",
            raw: e[0],
            inLink: this.lexer.state.inLink,
            inRawBlock: this.lexer.state.inRawBlock,
            block: !1,
            text: e[0],
          }
        );
    }
    link(t) {
      let e = this.rules.inline.link.exec(t);
      if (e) {
        let n = e[2].trim();
        if (!this.options.pedantic && this.rules.other.startAngleBracket.test(n)) {
          if (!this.rules.other.endAngleBracket.test(n)) return;
          let r = vn(n.slice(0, -1), "\\");
          if ((n.length - r.length) % 2 === 0) return;
        } else {
          let r = Au(e[2], "()");
          if (r === -2) return;
          if (r > -1) {
            let o = (e[0].indexOf("!") === 0 ? 5 : 4) + e[1].length + r;
            (e[2] = e[2].substring(0, r)), (e[0] = e[0].substring(0, o).trim()), (e[3] = "");
          }
        }
        let s = e[2],
          i = "";
        if (this.options.pedantic) {
          let r = this.rules.other.pedanticHrefTitle.exec(s);
          r && ((s = r[1]), (i = r[3]));
        } else i = e[3] ? e[3].slice(1, -1) : "";
        return (
          (s = s.trim()),
          this.rules.other.startAngleBracket.test(s) &&
            (this.options.pedantic && !this.rules.other.endAngleBracket.test(n)
              ? (s = s.slice(1))
              : (s = s.slice(1, -1))),
          So(
            e,
            {
              href: s && s.replace(this.rules.inline.anyPunctuation, "$1"),
              title: i && i.replace(this.rules.inline.anyPunctuation, "$1"),
            },
            e[0],
            this.lexer,
            this.rules,
          )
        );
      }
    }
    reflink(t, e) {
      let n;
      if ((n = this.rules.inline.reflink.exec(t)) || (n = this.rules.inline.nolink.exec(t))) {
        let s = (n[2] || n[1]).replace(this.rules.other.multipleSpaceGlobal, " "),
          i = e[s.toLowerCase()];
        if (!i) {
          let r = n[0].charAt(0);
          return { type: "text", raw: r, text: r };
        }
        return So(n, i, n[0], this.lexer, this.rules);
      }
    }
    emStrong(t, e, n = "") {
      let s = this.rules.inline.emStrongLDelim.exec(t);
      if (
        !(
          !s ||
          (!s[1] && !s[2] && !s[3] && !s[4]) ||
          (s[4] && n.match(this.rules.other.unicodeAlphaNumeric))
        ) &&
        (!(s[1] || s[3]) || !n || this.rules.inline.punctuation.exec(n))
      ) {
        let i = [...s[0]].length - 1,
          r,
          o,
          l = i,
          a = 0,
          c =
            s[0][0] === "*"
              ? this.rules.inline.emStrongRDelimAst
              : this.rules.inline.emStrongRDelimUnd;
        for (c.lastIndex = 0, e = e.slice(-1 * t.length + i); (s = c.exec(e)) !== null; ) {
          if (((r = s[1] || s[2] || s[3] || s[4] || s[5] || s[6]), !r)) continue;
          if (((o = [...r].length), s[3] || s[4])) {
            l += o;
            continue;
          } else if ((s[5] || s[6]) && i % 3 && !((i + o) % 3)) {
            a += o;
            continue;
          }
          if (((l -= o), l > 0)) continue;
          o = Math.min(o, o + l + a);
          let d = [...s[0]][0].length,
            u = t.slice(0, i + s.index + d + o);
          if (Math.min(i, o) % 2) {
            let g = u.slice(1, -1);
            return { type: "em", raw: u, text: g, tokens: this.lexer.inlineTokens(g) };
          }
          let h = u.slice(2, -2);
          return { type: "strong", raw: u, text: h, tokens: this.lexer.inlineTokens(h) };
        }
      }
    }
    codespan(t) {
      let e = this.rules.inline.code.exec(t);
      if (e) {
        let n = e[2].replace(this.rules.other.newLineCharGlobal, " "),
          s = this.rules.other.nonSpaceChar.test(n),
          i =
            this.rules.other.startingSpaceChar.test(n) && this.rules.other.endingSpaceChar.test(n);
        return (
          s && i && (n = n.substring(1, n.length - 1)), { type: "codespan", raw: e[0], text: n }
        );
      }
    }
    br(t) {
      let e = this.rules.inline.br.exec(t);
      if (e) return { type: "br", raw: e[0] };
    }
    del(t, e, n = "") {
      let s = this.rules.inline.delLDelim.exec(t);
      if (s && (!s[1] || !n || this.rules.inline.punctuation.exec(n))) {
        let i = [...s[0]].length - 1,
          r,
          o,
          l = i,
          a = this.rules.inline.delRDelim;
        for (a.lastIndex = 0, e = e.slice(-1 * t.length + i); (s = a.exec(e)) !== null; ) {
          if (
            ((r = s[1] || s[2] || s[3] || s[4] || s[5] || s[6]),
            !r || ((o = [...r].length), o !== i))
          )
            continue;
          if (s[3] || s[4]) {
            l += o;
            continue;
          }
          if (((l -= o), l > 0)) continue;
          o = Math.min(o, o + l);
          let c = [...s[0]][0].length,
            d = t.slice(0, i + s.index + c + o),
            u = d.slice(i, -i);
          return { type: "del", raw: d, text: u, tokens: this.lexer.inlineTokens(u) };
        }
      }
    }
    autolink(t) {
      let e = this.rules.inline.autolink.exec(t);
      if (e) {
        let n, s;
        return (
          e[2] === "@" ? ((n = e[1]), (s = "mailto:" + n)) : ((n = e[1]), (s = n)),
          { type: "link", raw: e[0], text: n, href: s, tokens: [{ type: "text", raw: n, text: n }] }
        );
      }
    }
    url(t) {
      let e;
      if ((e = this.rules.inline.url.exec(t))) {
        let n, s;
        if (e[2] === "@") (n = e[0]), (s = "mailto:" + n);
        else {
          let i;
          do (i = e[0]), (e[0] = this.rules.inline._backpedal.exec(e[0])?.[0] ?? "");
          while (i !== e[0]);
          (n = e[0]), e[1] === "www." ? (s = "http://" + e[0]) : (s = e[0]);
        }
        return {
          type: "link",
          raw: e[0],
          text: n,
          href: s,
          tokens: [{ type: "text", raw: n, text: n }],
        };
      }
    }
    inlineText(t) {
      let e = this.rules.inline.text.exec(t);
      if (e) {
        let n = this.lexer.state.inRawBlock;
        return { type: "text", raw: e[0], text: e[0], escaped: n };
      }
    }
  },
  $e = class Xi {
    tokens;
    options;
    state;
    inlineQueue;
    tokenizer;
    constructor(e) {
      (this.tokens = []),
        (this.tokens.links = Object.create(null)),
        (this.options = e || Nt),
        (this.options.tokenizer = this.options.tokenizer || new Ds()),
        (this.tokenizer = this.options.tokenizer),
        (this.tokenizer.options = this.options),
        (this.tokenizer.lexer = this),
        (this.inlineQueue = []),
        (this.state = { inLink: !1, inRawBlock: !1, top: !0 });
      let n = { other: he, block: ms.normal, inline: xn.normal };
      this.options.pedantic
        ? ((n.block = ms.pedantic), (n.inline = xn.pedantic))
        : this.options.gfm &&
          ((n.block = ms.gfm), this.options.breaks ? (n.inline = xn.breaks) : (n.inline = xn.gfm)),
        (this.tokenizer.rules = n);
    }
    static get rules() {
      return { block: ms, inline: xn };
    }
    static lex(e, n) {
      return new Xi(n).lex(e);
    }
    static lexInline(e, n) {
      return new Xi(n).inlineTokens(e);
    }
    lex(e) {
      (e = e.replace(
        he.carriageReturn,
        `
`,
      )),
        this.blockTokens(e, this.tokens);
      for (let n = 0; n < this.inlineQueue.length; n++) {
        let s = this.inlineQueue[n];
        this.inlineTokens(s.src, s.tokens);
      }
      return (this.inlineQueue = []), this.tokens;
    }
    blockTokens(e, n = [], s = !1) {
      for (
        this.tokenizer.lexer = this,
          this.options.pedantic &&
            (e = e.replace(he.tabCharGlobal, "    ").replace(he.spaceLine, ""));
        e;

      ) {
        let i;
        if (
          this.options.extensions?.block?.some((o) =>
            (i = o.call({ lexer: this }, e, n))
              ? ((e = e.substring(i.raw.length)), n.push(i), !0)
              : !1,
          )
        )
          continue;
        if ((i = this.tokenizer.space(e))) {
          e = e.substring(i.raw.length);
          let o = n.at(-1);
          i.raw.length === 1 && o !== void 0
            ? (o.raw += `
`)
            : n.push(i);
          continue;
        }
        if ((i = this.tokenizer.code(e))) {
          e = e.substring(i.raw.length);
          let o = n.at(-1);
          o?.type === "paragraph" || o?.type === "text"
            ? ((o.raw +=
                (o.raw.endsWith(`
`)
                  ? ""
                  : `
`) + i.raw),
              (o.text +=
                `
` + i.text),
              (this.inlineQueue.at(-1).src = o.text))
            : n.push(i);
          continue;
        }
        if ((i = this.tokenizer.fences(e))) {
          (e = e.substring(i.raw.length)), n.push(i);
          continue;
        }
        if ((i = this.tokenizer.heading(e))) {
          (e = e.substring(i.raw.length)), n.push(i);
          continue;
        }
        if ((i = this.tokenizer.hr(e))) {
          (e = e.substring(i.raw.length)), n.push(i);
          continue;
        }
        if ((i = this.tokenizer.blockquote(e))) {
          (e = e.substring(i.raw.length)), n.push(i);
          continue;
        }
        if ((i = this.tokenizer.list(e))) {
          (e = e.substring(i.raw.length)), n.push(i);
          continue;
        }
        if ((i = this.tokenizer.html(e))) {
          (e = e.substring(i.raw.length)), n.push(i);
          continue;
        }
        if ((i = this.tokenizer.def(e))) {
          e = e.substring(i.raw.length);
          let o = n.at(-1);
          o?.type === "paragraph" || o?.type === "text"
            ? ((o.raw +=
                (o.raw.endsWith(`
`)
                  ? ""
                  : `
`) + i.raw),
              (o.text +=
                `
` + i.raw),
              (this.inlineQueue.at(-1).src = o.text))
            : this.tokens.links[i.tag] ||
              ((this.tokens.links[i.tag] = { href: i.href, title: i.title }), n.push(i));
          continue;
        }
        if ((i = this.tokenizer.table(e))) {
          (e = e.substring(i.raw.length)), n.push(i);
          continue;
        }
        if ((i = this.tokenizer.lheading(e))) {
          (e = e.substring(i.raw.length)), n.push(i);
          continue;
        }
        let r = e;
        if (this.options.extensions?.startBlock) {
          let o = 1 / 0,
            l = e.slice(1),
            a;
          this.options.extensions.startBlock.forEach((c) => {
            (a = c.call({ lexer: this }, l)),
              typeof a == "number" && a >= 0 && (o = Math.min(o, a));
          }),
            o < 1 / 0 && o >= 0 && (r = e.substring(0, o + 1));
        }
        if (this.state.top && (i = this.tokenizer.paragraph(r))) {
          let o = n.at(-1);
          s && o?.type === "paragraph"
            ? ((o.raw +=
                (o.raw.endsWith(`
`)
                  ? ""
                  : `
`) + i.raw),
              (o.text +=
                `
` + i.text),
              this.inlineQueue.pop(),
              (this.inlineQueue.at(-1).src = o.text))
            : n.push(i),
            (s = r.length !== e.length),
            (e = e.substring(i.raw.length));
          continue;
        }
        if ((i = this.tokenizer.text(e))) {
          e = e.substring(i.raw.length);
          let o = n.at(-1);
          o?.type === "text"
            ? ((o.raw +=
                (o.raw.endsWith(`
`)
                  ? ""
                  : `
`) + i.raw),
              (o.text +=
                `
` + i.text),
              this.inlineQueue.pop(),
              (this.inlineQueue.at(-1).src = o.text))
            : n.push(i);
          continue;
        }
        if (e) {
          let o = "Infinite loop on byte: " + e.charCodeAt(0);
          if (this.options.silent) {
            console.error(o);
            break;
          } else throw new Error(o);
        }
      }
      return (this.state.top = !0), n;
    }
    inline(e, n = []) {
      return this.inlineQueue.push({ src: e, tokens: n }), n;
    }
    inlineTokens(e, n = []) {
      this.tokenizer.lexer = this;
      let s = e,
        i = null;
      if (this.tokens.links) {
        let a = Object.keys(this.tokens.links);
        if (a.length > 0)
          for (; (i = this.tokenizer.rules.inline.reflinkSearch.exec(s)) !== null; )
            a.includes(i[0].slice(i[0].lastIndexOf("[") + 1, -1)) &&
              (s =
                s.slice(0, i.index) +
                "[" +
                "a".repeat(i[0].length - 2) +
                "]" +
                s.slice(this.tokenizer.rules.inline.reflinkSearch.lastIndex));
      }
      for (; (i = this.tokenizer.rules.inline.anyPunctuation.exec(s)) !== null; )
        s =
          s.slice(0, i.index) +
          "++" +
          s.slice(this.tokenizer.rules.inline.anyPunctuation.lastIndex);
      let r;
      for (; (i = this.tokenizer.rules.inline.blockSkip.exec(s)) !== null; )
        (r = i[2] ? i[2].length : 0),
          (s =
            s.slice(0, i.index + r) +
            "[" +
            "a".repeat(i[0].length - r - 2) +
            "]" +
            s.slice(this.tokenizer.rules.inline.blockSkip.lastIndex));
      s = this.options.hooks?.emStrongMask?.call({ lexer: this }, s) ?? s;
      let o = !1,
        l = "";
      for (; e; ) {
        o || (l = ""), (o = !1);
        let a;
        if (
          this.options.extensions?.inline?.some((d) =>
            (a = d.call({ lexer: this }, e, n))
              ? ((e = e.substring(a.raw.length)), n.push(a), !0)
              : !1,
          )
        )
          continue;
        if ((a = this.tokenizer.escape(e))) {
          (e = e.substring(a.raw.length)), n.push(a);
          continue;
        }
        if ((a = this.tokenizer.tag(e))) {
          (e = e.substring(a.raw.length)), n.push(a);
          continue;
        }
        if ((a = this.tokenizer.link(e))) {
          (e = e.substring(a.raw.length)), n.push(a);
          continue;
        }
        if ((a = this.tokenizer.reflink(e, this.tokens.links))) {
          e = e.substring(a.raw.length);
          let d = n.at(-1);
          a.type === "text" && d?.type === "text"
            ? ((d.raw += a.raw), (d.text += a.text))
            : n.push(a);
          continue;
        }
        if ((a = this.tokenizer.emStrong(e, s, l))) {
          (e = e.substring(a.raw.length)), n.push(a);
          continue;
        }
        if ((a = this.tokenizer.codespan(e))) {
          (e = e.substring(a.raw.length)), n.push(a);
          continue;
        }
        if ((a = this.tokenizer.br(e))) {
          (e = e.substring(a.raw.length)), n.push(a);
          continue;
        }
        if ((a = this.tokenizer.del(e, s, l))) {
          (e = e.substring(a.raw.length)), n.push(a);
          continue;
        }
        if ((a = this.tokenizer.autolink(e))) {
          (e = e.substring(a.raw.length)), n.push(a);
          continue;
        }
        if (!this.state.inLink && (a = this.tokenizer.url(e))) {
          (e = e.substring(a.raw.length)), n.push(a);
          continue;
        }
        let c = e;
        if (this.options.extensions?.startInline) {
          let d = 1 / 0,
            u = e.slice(1),
            h;
          this.options.extensions.startInline.forEach((g) => {
            (h = g.call({ lexer: this }, u)),
              typeof h == "number" && h >= 0 && (d = Math.min(d, h));
          }),
            d < 1 / 0 && d >= 0 && (c = e.substring(0, d + 1));
        }
        if ((a = this.tokenizer.inlineText(c))) {
          (e = e.substring(a.raw.length)),
            a.raw.slice(-1) !== "_" && (l = a.raw.slice(-1)),
            (o = !0);
          let d = n.at(-1);
          d?.type === "text" ? ((d.raw += a.raw), (d.text += a.text)) : n.push(a);
          continue;
        }
        if (e) {
          let d = "Infinite loop on byte: " + e.charCodeAt(0);
          if (this.options.silent) {
            console.error(d);
            break;
          } else throw new Error(d);
        }
      }
      return n;
    }
  },
  js = class {
    options;
    parser;
    constructor(t) {
      this.options = t || Nt;
    }
    space(t) {
      return "";
    }
    code({ text: t, lang: e, escaped: n }) {
      let s = (e || "").match(he.notSpaceStart)?.[0],
        i =
          t.replace(he.endingNewline, "") +
          `
`;
      return s
        ? '<pre><code class="language-' +
            qe(s) +
            '">' +
            (n ? i : qe(i, !0)) +
            `</code></pre>
`
        : "<pre><code>" +
            (n ? i : qe(i, !0)) +
            `</code></pre>
`;
    }
    blockquote({ tokens: t }) {
      return `<blockquote>
${this.parser.parse(t)}</blockquote>
`;
    }
    html({ text: t }) {
      return t;
    }
    def(t) {
      return "";
    }
    heading({ tokens: t, depth: e }) {
      return `<h${e}>${this.parser.parseInline(t)}</h${e}>
`;
    }
    hr(t) {
      return `<hr>
`;
    }
    list(t) {
      let e = t.ordered,
        n = t.start,
        s = "";
      for (let o = 0; o < t.items.length; o++) {
        let l = t.items[o];
        s += this.listitem(l);
      }
      let i = e ? "ol" : "ul",
        r = e && n !== 1 ? ' start="' + n + '"' : "";
      return (
        "<" +
        i +
        r +
        `>
` +
        s +
        "</" +
        i +
        `>
`
      );
    }
    listitem(t) {
      return `<li>${this.parser.parse(t.tokens)}</li>
`;
    }
    checkbox({ checked: t }) {
      return "<input " + (t ? 'checked="" ' : "") + 'disabled="" type="checkbox"> ';
    }
    paragraph({ tokens: t }) {
      return `<p>${this.parser.parseInline(t)}</p>
`;
    }
    table(t) {
      let e = "",
        n = "";
      for (let i = 0; i < t.header.length; i++) n += this.tablecell(t.header[i]);
      e += this.tablerow({ text: n });
      let s = "";
      for (let i = 0; i < t.rows.length; i++) {
        let r = t.rows[i];
        n = "";
        for (let o = 0; o < r.length; o++) n += this.tablecell(r[o]);
        s += this.tablerow({ text: n });
      }
      return (
        s && (s = `<tbody>${s}</tbody>`),
        `<table>
<thead>
` +
          e +
          `</thead>
` +
          s +
          `</table>
`
      );
    }
    tablerow({ text: t }) {
      return `<tr>
${t}</tr>
`;
    }
    tablecell(t) {
      let e = this.parser.parseInline(t.tokens),
        n = t.header ? "th" : "td";
      return (
        (t.align ? `<${n} align="${t.align}">` : `<${n}>`) +
        e +
        `</${n}>
`
      );
    }
    strong({ tokens: t }) {
      return `<strong>${this.parser.parseInline(t)}</strong>`;
    }
    em({ tokens: t }) {
      return `<em>${this.parser.parseInline(t)}</em>`;
    }
    codespan({ text: t }) {
      return `<code>${qe(t, !0)}</code>`;
    }
    br(t) {
      return "<br>";
    }
    del({ tokens: t }) {
      return `<del>${this.parser.parseInline(t)}</del>`;
    }
    link({ href: t, title: e, tokens: n }) {
      let s = this.parser.parseInline(n),
        i = vo(t);
      if (i === null) return s;
      t = i;
      let r = '<a href="' + t + '"';
      return e && (r += ' title="' + qe(e) + '"'), (r += ">" + s + "</a>"), r;
    }
    image({ href: t, title: e, text: n, tokens: s }) {
      s && (n = this.parser.parseInline(s, this.parser.textRenderer));
      let i = vo(t);
      if (i === null) return qe(n);
      t = i;
      let r = `<img src="${t}" alt="${qe(n)}"`;
      return e && (r += ` title="${qe(e)}"`), (r += ">"), r;
    }
    text(t) {
      return "tokens" in t && t.tokens
        ? this.parser.parseInline(t.tokens)
        : "escaped" in t && t.escaped
          ? t.text
          : qe(t.text);
    }
  },
  wr = class {
    strong({ text: e }) {
      return e;
    }
    em({ text: e }) {
      return e;
    }
    codespan({ text: e }) {
      return e;
    }
    del({ text: e }) {
      return e;
    }
    html({ text: e }) {
      return e;
    }
    text({ text: e }) {
      return e;
    }
    link({ text: e }) {
      return "" + e;
    }
    image({ text: e }) {
      return "" + e;
    }
    br() {
      return "";
    }
    checkbox({ raw: e }) {
      return e;
    }
  },
  Oe = class Zi {
    options;
    renderer;
    textRenderer;
    constructor(e) {
      (this.options = e || Nt),
        (this.options.renderer = this.options.renderer || new js()),
        (this.renderer = this.options.renderer),
        (this.renderer.options = this.options),
        (this.renderer.parser = this),
        (this.textRenderer = new wr());
    }
    static parse(e, n) {
      return new Zi(n).parse(e);
    }
    static parseInline(e, n) {
      return new Zi(n).parseInline(e);
    }
    parse(e) {
      this.renderer.parser = this;
      let n = "";
      for (let s = 0; s < e.length; s++) {
        let i = e[s];
        if (this.options.extensions?.renderers?.[i.type]) {
          let o = i,
            l = this.options.extensions.renderers[o.type].call({ parser: this }, o);
          if (
            l !== !1 ||
            ![
              "space",
              "hr",
              "heading",
              "code",
              "table",
              "blockquote",
              "list",
              "html",
              "def",
              "paragraph",
              "text",
            ].includes(o.type)
          ) {
            n += l || "";
            continue;
          }
        }
        let r = i;
        switch (r.type) {
          case "space": {
            n += this.renderer.space(r);
            break;
          }
          case "hr": {
            n += this.renderer.hr(r);
            break;
          }
          case "heading": {
            n += this.renderer.heading(r);
            break;
          }
          case "code": {
            n += this.renderer.code(r);
            break;
          }
          case "table": {
            n += this.renderer.table(r);
            break;
          }
          case "blockquote": {
            n += this.renderer.blockquote(r);
            break;
          }
          case "list": {
            n += this.renderer.list(r);
            break;
          }
          case "checkbox": {
            n += this.renderer.checkbox(r);
            break;
          }
          case "html": {
            n += this.renderer.html(r);
            break;
          }
          case "def": {
            n += this.renderer.def(r);
            break;
          }
          case "paragraph": {
            n += this.renderer.paragraph(r);
            break;
          }
          case "text": {
            n += this.renderer.text(r);
            break;
          }
          default: {
            let o = 'Token with "' + r.type + '" type was not found.';
            if (this.options.silent) return console.error(o), "";
            throw new Error(o);
          }
        }
      }
      return n;
    }
    parseInline(e, n = this.renderer) {
      this.renderer.parser = this;
      let s = "";
      for (let i = 0; i < e.length; i++) {
        let r = e[i];
        if (this.options.extensions?.renderers?.[r.type]) {
          let l = this.options.extensions.renderers[r.type].call({ parser: this }, r);
          if (
            l !== !1 ||
            ![
              "escape",
              "html",
              "link",
              "image",
              "strong",
              "em",
              "codespan",
              "br",
              "del",
              "text",
            ].includes(r.type)
          ) {
            s += l || "";
            continue;
          }
        }
        let o = r;
        switch (o.type) {
          case "escape": {
            s += n.text(o);
            break;
          }
          case "html": {
            s += n.html(o);
            break;
          }
          case "link": {
            s += n.link(o);
            break;
          }
          case "image": {
            s += n.image(o);
            break;
          }
          case "checkbox": {
            s += n.checkbox(o);
            break;
          }
          case "strong": {
            s += n.strong(o);
            break;
          }
          case "em": {
            s += n.em(o);
            break;
          }
          case "codespan": {
            s += n.codespan(o);
            break;
          }
          case "br": {
            s += n.br(o);
            break;
          }
          case "del": {
            s += n.del(o);
            break;
          }
          case "text": {
            s += n.text(o);
            break;
          }
          default: {
            let l = 'Token with "' + o.type + '" type was not found.';
            if (this.options.silent) return console.error(l), "";
            throw new Error(l);
          }
        }
      }
      return s;
    }
  },
  Pn = class {
    options;
    block;
    constructor(t) {
      this.options = t || Nt;
    }
    static passThroughHooks = new Set([
      "preprocess",
      "postprocess",
      "processAllTokens",
      "emStrongMask",
    ]);
    static passThroughHooksRespectAsync = new Set([
      "preprocess",
      "postprocess",
      "processAllTokens",
    ]);
    preprocess(t) {
      return t;
    }
    postprocess(t) {
      return t;
    }
    processAllTokens(t) {
      return t;
    }
    emStrongMask(t) {
      return t;
    }
    provideLexer(t = this.block) {
      return t ? $e.lex : $e.lexInline;
    }
    provideParser(t = this.block) {
      return t ? Oe.parse : Oe.parseInline;
    }
  },
  Eu = class {
    defaults = dr();
    options = this.setOptions;
    parse = this.parseMarkdown(!0);
    parseInline = this.parseMarkdown(!1);
    Parser = Oe;
    Renderer = js;
    TextRenderer = wr;
    Lexer = $e;
    Tokenizer = Ds;
    Hooks = Pn;
    constructor(...t) {
      this.use(...t);
    }
    walkTokens(t, e) {
      let n = [];
      for (let s of t)
        switch (((n = n.concat(e.call(this, s))), s.type)) {
          case "table": {
            let i = s;
            for (let r of i.header) n = n.concat(this.walkTokens(r.tokens, e));
            for (let r of i.rows) for (let o of r) n = n.concat(this.walkTokens(o.tokens, e));
            break;
          }
          case "list": {
            let i = s;
            n = n.concat(this.walkTokens(i.items, e));
            break;
          }
          default: {
            let i = s;
            this.defaults.extensions?.childTokens?.[i.type]
              ? this.defaults.extensions.childTokens[i.type].forEach((r) => {
                  let o = i[r].flat(1 / 0);
                  n = n.concat(this.walkTokens(o, e));
                })
              : i.tokens && (n = n.concat(this.walkTokens(i.tokens, e)));
          }
        }
      return n;
    }
    use(...t) {
      let e = this.defaults.extensions || { renderers: {}, childTokens: {} };
      return (
        t.forEach((n) => {
          let s = { ...n };
          if (
            ((s.async = this.defaults.async || s.async || !1),
            n.extensions &&
              (n.extensions.forEach((i) => {
                if (!i.name) throw new Error("extension name required");
                if ("renderer" in i) {
                  let r = e.renderers[i.name];
                  r
                    ? (e.renderers[i.name] = function (...o) {
                        let l = i.renderer.apply(this, o);
                        return l === !1 && (l = r.apply(this, o)), l;
                      })
                    : (e.renderers[i.name] = i.renderer);
                }
                if ("tokenizer" in i) {
                  if (!i.level || (i.level !== "block" && i.level !== "inline"))
                    throw new Error("extension level must be 'block' or 'inline'");
                  let r = e[i.level];
                  r ? r.unshift(i.tokenizer) : (e[i.level] = [i.tokenizer]),
                    i.start &&
                      (i.level === "block"
                        ? e.startBlock
                          ? e.startBlock.push(i.start)
                          : (e.startBlock = [i.start])
                        : i.level === "inline" &&
                          (e.startInline
                            ? e.startInline.push(i.start)
                            : (e.startInline = [i.start])));
                }
                "childTokens" in i && i.childTokens && (e.childTokens[i.name] = i.childTokens);
              }),
              (s.extensions = e)),
            n.renderer)
          ) {
            let i = this.defaults.renderer || new js(this.defaults);
            for (let r in n.renderer) {
              if (!(r in i)) throw new Error(`renderer '${r}' does not exist`);
              if (["options", "parser"].includes(r)) continue;
              let o = r,
                l = n.renderer[o],
                a = i[o];
              i[o] = (...c) => {
                let d = l.apply(i, c);
                return d === !1 && (d = a.apply(i, c)), d || "";
              };
            }
            s.renderer = i;
          }
          if (n.tokenizer) {
            let i = this.defaults.tokenizer || new Ds(this.defaults);
            for (let r in n.tokenizer) {
              if (!(r in i)) throw new Error(`tokenizer '${r}' does not exist`);
              if (["options", "rules", "lexer"].includes(r)) continue;
              let o = r,
                l = n.tokenizer[o],
                a = i[o];
              i[o] = (...c) => {
                let d = l.apply(i, c);
                return d === !1 && (d = a.apply(i, c)), d;
              };
            }
            s.tokenizer = i;
          }
          if (n.hooks) {
            let i = this.defaults.hooks || new Pn();
            for (let r in n.hooks) {
              if (!(r in i)) throw new Error(`hook '${r}' does not exist`);
              if (["options", "block"].includes(r)) continue;
              let o = r,
                l = n.hooks[o],
                a = i[o];
              Pn.passThroughHooks.has(r)
                ? (i[o] = (c) => {
                    if (this.defaults.async && Pn.passThroughHooksRespectAsync.has(r))
                      return (async () => {
                        let u = await l.call(i, c);
                        return a.call(i, u);
                      })();
                    let d = l.call(i, c);
                    return a.call(i, d);
                  })
                : (i[o] = (...c) => {
                    if (this.defaults.async)
                      return (async () => {
                        let u = await l.apply(i, c);
                        return u === !1 && (u = await a.apply(i, c)), u;
                      })();
                    let d = l.apply(i, c);
                    return d === !1 && (d = a.apply(i, c)), d;
                  });
            }
            s.hooks = i;
          }
          if (n.walkTokens) {
            let i = this.defaults.walkTokens,
              r = n.walkTokens;
            s.walkTokens = function (o) {
              let l = [];
              return l.push(r.call(this, o)), i && (l = l.concat(i.call(this, o))), l;
            };
          }
          this.defaults = { ...this.defaults, ...s };
        }),
        this
      );
    }
    setOptions(t) {
      return (this.defaults = { ...this.defaults, ...t }), this;
    }
    lexer(t, e) {
      return $e.lex(t, e ?? this.defaults);
    }
    parser(t, e) {
      return Oe.parse(t, e ?? this.defaults);
    }
    parseMarkdown(t) {
      return (e, n) => {
        let s = { ...n },
          i = { ...this.defaults, ...s },
          r = this.onError(!!i.silent, !!i.async);
        if (this.defaults.async === !0 && s.async === !1)
          return r(
            new Error(
              "marked(): The async option was set to true by an extension. Remove async: false from the parse options object to return a Promise.",
            ),
          );
        if (typeof e > "u" || e === null)
          return r(new Error("marked(): input parameter is undefined or null"));
        if (typeof e != "string")
          return r(
            new Error(
              "marked(): input parameter is of type " +
                Object.prototype.toString.call(e) +
                ", string expected",
            ),
          );
        if ((i.hooks && ((i.hooks.options = i), (i.hooks.block = t)), i.async))
          return (async () => {
            let o = i.hooks ? await i.hooks.preprocess(e) : e,
              l = await (i.hooks ? await i.hooks.provideLexer(t) : t ? $e.lex : $e.lexInline)(o, i),
              a = i.hooks ? await i.hooks.processAllTokens(l) : l;
            i.walkTokens && (await Promise.all(this.walkTokens(a, i.walkTokens)));
            let c = await (
              i.hooks ? await i.hooks.provideParser(t) : t ? Oe.parse : Oe.parseInline
            )(a, i);
            return i.hooks ? await i.hooks.postprocess(c) : c;
          })().catch(r);
        try {
          i.hooks && (e = i.hooks.preprocess(e));
          let o = (i.hooks ? i.hooks.provideLexer(t) : t ? $e.lex : $e.lexInline)(e, i);
          i.hooks && (o = i.hooks.processAllTokens(o)),
            i.walkTokens && this.walkTokens(o, i.walkTokens);
          let l = (i.hooks ? i.hooks.provideParser(t) : t ? Oe.parse : Oe.parseInline)(o, i);
          return i.hooks && (l = i.hooks.postprocess(l)), l;
        } catch (o) {
          return r(o);
        }
      };
    }
    onError(t, e) {
      return (n) => {
        if (
          ((n.message += `
Please report this to https://github.com/markedjs/marked.`),
          t)
        ) {
          let s = "<p>An error occurred:</p><pre>" + qe(n.message + "", !0) + "</pre>";
          return e ? Promise.resolve(s) : s;
        }
        if (e) return Promise.reject(n);
        throw n;
      };
    }
  },
  $t = new Eu();
function B(t, e) {
  return $t.parse(t, e);
}
B.options = B.setOptions = function (t) {
  return $t.setOptions(t), (B.defaults = $t.defaults), Aa(B.defaults), B;
};
B.getDefaults = dr;
B.defaults = Nt;
B.use = function (...t) {
  return $t.use(...t), (B.defaults = $t.defaults), Aa(B.defaults), B;
};
B.walkTokens = function (t, e) {
  return $t.walkTokens(t, e);
};
B.parseInline = $t.parseInline;
B.Parser = Oe;
B.parser = Oe.parse;
B.Renderer = js;
B.TextRenderer = wr;
B.Lexer = $e;
B.lexer = $e.lex;
B.Tokenizer = Ds;
B.Hooks = Pn;
B.parse = B;
B.options;
B.setOptions;
B.use;
B.walkTokens;
B.parseInline;
Oe.parse;
$e.lex;
function Ao(t, e) {
  (e == null || e > t.length) && (e = t.length);
  for (var n = 0, s = Array(e); n < e; n++) s[n] = t[n];
  return s;
}
function Cu(t) {
  if (Array.isArray(t)) return t;
}
function Pu(t, e) {
  var n = t == null ? null : (typeof Symbol < "u" && t[Symbol.iterator]) || t["@@iterator"];
  if (n != null) {
    var s,
      i,
      r,
      o,
      l = [],
      a = !0,
      c = !1;
    try {
      if (((r = (n = n.call(t)).next), e !== 0))
        for (; !(a = (s = r.call(n)).done) && (l.push(s.value), l.length !== e); a = !0);
    } catch (d) {
      (c = !0), (i = d);
    } finally {
      try {
        if (!a && n.return != null && ((o = n.return()), Object(o) !== o)) return;
      } finally {
        if (c) throw i;
      }
    }
    return l;
  }
}
function Ru() {
  throw new TypeError(`Invalid attempt to destructure non-iterable instance.
In order to be iterable, non-array objects must have a [Symbol.iterator]() method.`);
}
function $u(t, e) {
  return Cu(t) || Pu(t, e) || Ou(t, e) || Ru();
}
function Ou(t, e) {
  if (t) {
    if (typeof t == "string") return Ao(t, e);
    var n = {}.toString.call(t).slice(8, -1);
    return (
      n === "Object" && t.constructor && (n = t.constructor.name),
      n === "Map" || n === "Set"
        ? Array.from(t)
        : n === "Arguments" || /^(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array$/.test(n)
          ? Ao(t, e)
          : void 0
    );
  }
}
const Ma = Object.entries,
  Io = Object.setPrototypeOf,
  Lu = Object.isFrozen,
  Na = Object.getPrototypeOf,
  Da = Object.getOwnPropertyDescriptor;
let se = Object.freeze,
  oe = Object.seal,
  Yt = Object.create,
  ja = typeof Reflect < "u" && Reflect,
  er = ja.apply,
  tr = ja.construct;
se ||
  (se = function (e) {
    return e;
  });
oe ||
  (oe = function (e) {
    return e;
  });
er ||
  (er = function (e, n) {
    for (var s = arguments.length, i = new Array(s > 2 ? s - 2 : 0), r = 2; r < s; r++)
      i[r - 2] = arguments[r];
    return e.apply(n, i);
  });
tr ||
  (tr = function (e) {
    for (var n = arguments.length, s = new Array(n > 1 ? n - 1 : 0), i = 1; i < n; i++)
      s[i - 1] = arguments[i];
    return new e(...s);
  });
const Ve = J(Array.prototype.forEach),
  Mu = J(Array.prototype.lastIndexOf),
  _o = J(Array.prototype.pop),
  Tn = J(Array.prototype.push),
  Nu = J(Array.prototype.slice),
  Du = J(Array.prototype.splice),
  en = Array.isArray,
  Ci = Fa(Set),
  Pi = J(Set.prototype.add),
  Sn = J(Set.prototype.has),
  vt = J(String.prototype.toLowerCase),
  Ri = J(String.prototype.toString),
  Eo = J(String.prototype.match),
  An = J(String.prototype.replace),
  Co = J(String.prototype.indexOf),
  ju = J(String.prototype.trim),
  Fu = J(Number.prototype.toString),
  Uu = J(Boolean.prototype.toString),
  Po = typeof BigInt > "u" ? null : J(BigInt.prototype.toString),
  Ro = typeof Symbol > "u" ? null : J(Symbol.prototype.toString),
  we = J(Object.prototype.hasOwnProperty),
  In = J(Object.prototype.toString),
  ie = J(RegExp.prototype.test),
  Ye = Fa(TypeError);
function J(t) {
  return function (e) {
    e instanceof RegExp && (e.lastIndex = 0);
    for (var n = arguments.length, s = new Array(n > 1 ? n - 1 : 0), i = 1; i < n; i++)
      s[i - 1] = arguments[i];
    return er(t, e, s);
  };
}
function Fa(t) {
  return function () {
    for (var e = arguments.length, n = new Array(e), s = 0; s < e; s++) n[s] = arguments[s];
    return tr(t, n);
  };
}
function q(t, e) {
  let n = arguments.length > 2 && arguments[2] !== void 0 ? arguments[2] : vt;
  if ((Io && Io(t, null), !en(e))) return t;
  let s = e.length;
  for (; s--; ) {
    let i = e[s];
    if (typeof i == "string") {
      const r = n(i);
      r !== i && (Lu(e) || (e[s] = r), (i = r));
    }
    t[i] = !0;
  }
  return t;
}
function zu(t) {
  for (let e = 0; e < t.length; e++) we(t, e) || (t[e] = null);
  return t;
}
function ke(t) {
  const e = Yt(null);
  for (const s of Ma(t)) {
    var n = $u(s, 2);
    const i = n[0],
      r = n[1];
    we(t, i) &&
      (en(r)
        ? (e[i] = zu(r))
        : r && typeof r == "object" && r.constructor === Object
          ? (e[i] = ke(r))
          : (e[i] = r));
  }
  return e;
}
function qu(t) {
  switch (typeof t) {
    case "string":
      return t;
    case "number":
      return Fu(t);
    case "boolean":
      return Uu(t);
    case "bigint":
      return Po ? Po(t) : "0";
    case "symbol":
      return Ro ? Ro(t) : "Symbol()";
    case "undefined":
      return In(t);
    case "function":
    case "object": {
      if (t === null) return In(t);
      const e = t,
        n = Ie(e, "toString");
      if (typeof n == "function") {
        const s = n(e);
        return typeof s == "string" ? s : In(s);
      }
      return In(t);
    }
    default:
      return In(t);
  }
}
function Ie(t, e) {
  for (; t !== null; ) {
    const s = Da(t, e);
    if (s) {
      if (s.get) return J(s.get);
      if (typeof s.value == "function") return J(s.value);
    }
    t = Na(t);
  }
  function n() {
    return null;
  }
  return n;
}
function Bu(t, e) {
  for (; t !== null; ) {
    const n = Da(t, e);
    if (n) return n.get ? J(n.get) : null;
    t = Na(t);
  }
  return null;
}
function Wu(t) {
  try {
    return ie(t, ""), !0;
  } catch {
    return !1;
  }
}
const $o = se([
    "a",
    "abbr",
    "acronym",
    "address",
    "area",
    "article",
    "aside",
    "audio",
    "b",
    "bdi",
    "bdo",
    "big",
    "blink",
    "blockquote",
    "body",
    "br",
    "button",
    "canvas",
    "caption",
    "center",
    "cite",
    "code",
    "col",
    "colgroup",
    "content",
    "data",
    "datalist",
    "dd",
    "decorator",
    "del",
    "details",
    "dfn",
    "dialog",
    "dir",
    "div",
    "dl",
    "dt",
    "element",
    "em",
    "fieldset",
    "figcaption",
    "figure",
    "font",
    "footer",
    "form",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "head",
    "header",
    "hgroup",
    "hr",
    "html",
    "i",
    "img",
    "input",
    "ins",
    "kbd",
    "label",
    "legend",
    "li",
    "main",
    "map",
    "mark",
    "marquee",
    "menu",
    "menuitem",
    "meter",
    "nav",
    "nobr",
    "ol",
    "optgroup",
    "option",
    "output",
    "p",
    "picture",
    "pre",
    "progress",
    "q",
    "rp",
    "rt",
    "ruby",
    "s",
    "samp",
    "search",
    "section",
    "select",
    "shadow",
    "slot",
    "small",
    "source",
    "spacer",
    "span",
    "strike",
    "strong",
    "style",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "template",
    "textarea",
    "tfoot",
    "th",
    "thead",
    "time",
    "tr",
    "track",
    "tt",
    "u",
    "ul",
    "var",
    "video",
    "wbr",
  ]),
  $i = se([
    "svg",
    "a",
    "altglyph",
    "altglyphdef",
    "altglyphitem",
    "animatecolor",
    "animatemotion",
    "animatetransform",
    "circle",
    "clippath",
    "defs",
    "desc",
    "ellipse",
    "enterkeyhint",
    "exportparts",
    "filter",
    "font",
    "g",
    "glyph",
    "glyphref",
    "hkern",
    "image",
    "inputmode",
    "line",
    "lineargradient",
    "marker",
    "mask",
    "metadata",
    "mpath",
    "part",
    "path",
    "pattern",
    "polygon",
    "polyline",
    "radialgradient",
    "rect",
    "stop",
    "style",
    "switch",
    "symbol",
    "text",
    "textpath",
    "title",
    "tref",
    "tspan",
    "view",
    "vkern",
  ]),
  Oi = se([
    "feBlend",
    "feColorMatrix",
    "feComponentTransfer",
    "feComposite",
    "feConvolveMatrix",
    "feDiffuseLighting",
    "feDisplacementMap",
    "feDistantLight",
    "feDropShadow",
    "feFlood",
    "feFuncA",
    "feFuncB",
    "feFuncG",
    "feFuncR",
    "feGaussianBlur",
    "feImage",
    "feMerge",
    "feMergeNode",
    "feMorphology",
    "feOffset",
    "fePointLight",
    "feSpecularLighting",
    "feSpotLight",
    "feTile",
    "feTurbulence",
  ]),
  Hu = se([
    "animate",
    "color-profile",
    "cursor",
    "discard",
    "font-face",
    "font-face-format",
    "font-face-name",
    "font-face-src",
    "font-face-uri",
    "foreignobject",
    "hatch",
    "hatchpath",
    "mesh",
    "meshgradient",
    "meshpatch",
    "meshrow",
    "missing-glyph",
    "script",
    "set",
    "solidcolor",
    "unknown",
    "use",
  ]),
  Li = se([
    "math",
    "menclose",
    "merror",
    "mfenced",
    "mfrac",
    "mglyph",
    "mi",
    "mlabeledtr",
    "mmultiscripts",
    "mn",
    "mo",
    "mover",
    "mpadded",
    "mphantom",
    "mroot",
    "mrow",
    "ms",
    "mspace",
    "msqrt",
    "mstyle",
    "msub",
    "msup",
    "msubsup",
    "mtable",
    "mtd",
    "mtext",
    "mtr",
    "munder",
    "munderover",
    "mprescripts",
  ]),
  Gu = se([
    "maction",
    "maligngroup",
    "malignmark",
    "mlongdiv",
    "mscarries",
    "mscarry",
    "msgroup",
    "mstack",
    "msline",
    "msrow",
    "semantics",
    "annotation",
    "annotation-xml",
    "mprescripts",
    "none",
  ]),
  Oo = se(["#text"]),
  Lo = se([
    "accept",
    "action",
    "align",
    "alt",
    "autocapitalize",
    "autocomplete",
    "autopictureinpicture",
    "autoplay",
    "background",
    "bgcolor",
    "border",
    "capture",
    "cellpadding",
    "cellspacing",
    "checked",
    "cite",
    "class",
    "clear",
    "color",
    "cols",
    "colspan",
    "command",
    "commandfor",
    "controls",
    "controlslist",
    "coords",
    "crossorigin",
    "datetime",
    "decoding",
    "default",
    "dir",
    "disabled",
    "disablepictureinpicture",
    "disableremoteplayback",
    "download",
    "draggable",
    "enctype",
    "enterkeyhint",
    "exportparts",
    "face",
    "for",
    "headers",
    "height",
    "hidden",
    "high",
    "href",
    "hreflang",
    "id",
    "inert",
    "inputmode",
    "integrity",
    "ismap",
    "kind",
    "label",
    "lang",
    "list",
    "loading",
    "loop",
    "low",
    "max",
    "maxlength",
    "media",
    "method",
    "min",
    "minlength",
    "multiple",
    "muted",
    "name",
    "nonce",
    "noshade",
    "novalidate",
    "nowrap",
    "open",
    "optimum",
    "part",
    "pattern",
    "placeholder",
    "playsinline",
    "popover",
    "popovertarget",
    "popovertargetaction",
    "poster",
    "preload",
    "pubdate",
    "radiogroup",
    "readonly",
    "rel",
    "required",
    "rev",
    "reversed",
    "role",
    "rows",
    "rowspan",
    "spellcheck",
    "scope",
    "selected",
    "shape",
    "size",
    "sizes",
    "slot",
    "span",
    "srclang",
    "start",
    "src",
    "srcset",
    "step",
    "style",
    "summary",
    "tabindex",
    "title",
    "translate",
    "type",
    "usemap",
    "valign",
    "value",
    "width",
    "wrap",
    "xmlns",
  ]),
  Mi = se([
    "accent-height",
    "accumulate",
    "additive",
    "alignment-baseline",
    "amplitude",
    "ascent",
    "attributename",
    "attributetype",
    "azimuth",
    "basefrequency",
    "baseline-shift",
    "begin",
    "bias",
    "by",
    "class",
    "clip",
    "clippathunits",
    "clip-path",
    "clip-rule",
    "color",
    "color-interpolation",
    "color-interpolation-filters",
    "color-profile",
    "color-rendering",
    "cx",
    "cy",
    "d",
    "dx",
    "dy",
    "diffuseconstant",
    "direction",
    "display",
    "divisor",
    "dominant-baseline",
    "dur",
    "edgemode",
    "elevation",
    "end",
    "exponent",
    "fill",
    "fill-opacity",
    "fill-rule",
    "filter",
    "filterunits",
    "flood-color",
    "flood-opacity",
    "font-family",
    "font-size",
    "font-size-adjust",
    "font-stretch",
    "font-style",
    "font-variant",
    "font-weight",
    "fx",
    "fy",
    "g1",
    "g2",
    "glyph-name",
    "glyphref",
    "gradientunits",
    "gradienttransform",
    "height",
    "href",
    "id",
    "image-rendering",
    "in",
    "in2",
    "intercept",
    "k",
    "k1",
    "k2",
    "k3",
    "k4",
    "kerning",
    "keypoints",
    "keysplines",
    "keytimes",
    "lang",
    "lengthadjust",
    "letter-spacing",
    "kernelmatrix",
    "kernelunitlength",
    "lighting-color",
    "local",
    "marker-end",
    "marker-mid",
    "marker-start",
    "markerheight",
    "markerunits",
    "markerwidth",
    "maskcontentunits",
    "maskunits",
    "max",
    "mask",
    "mask-type",
    "media",
    "method",
    "mode",
    "min",
    "name",
    "numoctaves",
    "offset",
    "operator",
    "opacity",
    "order",
    "orient",
    "orientation",
    "origin",
    "overflow",
    "paint-order",
    "path",
    "pathlength",
    "patterncontentunits",
    "patterntransform",
    "patternunits",
    "pointer-events",
    "points",
    "preservealpha",
    "preserveaspectratio",
    "primitiveunits",
    "r",
    "rx",
    "ry",
    "radius",
    "refx",
    "refy",
    "repeatcount",
    "repeatdur",
    "restart",
    "result",
    "rotate",
    "scale",
    "seed",
    "shape-rendering",
    "slope",
    "specularconstant",
    "specularexponent",
    "spreadmethod",
    "startoffset",
    "stddeviation",
    "stitchtiles",
    "stop-color",
    "stop-opacity",
    "stroke-dasharray",
    "stroke-dashoffset",
    "stroke-linecap",
    "stroke-linejoin",
    "stroke-miterlimit",
    "stroke-opacity",
    "stroke",
    "stroke-width",
    "style",
    "surfacescale",
    "systemlanguage",
    "tabindex",
    "tablevalues",
    "targetx",
    "targety",
    "transform",
    "transform-origin",
    "text-anchor",
    "text-decoration",
    "text-orientation",
    "text-rendering",
    "textlength",
    "type",
    "u1",
    "u2",
    "unicode",
    "values",
    "vector-effect",
    "viewbox",
    "visibility",
    "version",
    "vert-adv-y",
    "vert-origin-x",
    "vert-origin-y",
    "width",
    "word-spacing",
    "wrap",
    "writing-mode",
    "xchannelselector",
    "ychannelselector",
    "x",
    "x1",
    "x2",
    "xmlns",
    "y",
    "y1",
    "y2",
    "z",
    "zoomandpan",
  ]),
  Mo = se([
    "accent",
    "accentunder",
    "align",
    "bevelled",
    "close",
    "columnalign",
    "columnlines",
    "columnspacing",
    "columnspan",
    "denomalign",
    "depth",
    "dir",
    "display",
    "displaystyle",
    "encoding",
    "fence",
    "frame",
    "height",
    "href",
    "id",
    "largeop",
    "length",
    "linethickness",
    "lquote",
    "lspace",
    "mathbackground",
    "mathcolor",
    "mathsize",
    "mathvariant",
    "maxsize",
    "minsize",
    "movablelimits",
    "notation",
    "numalign",
    "open",
    "rowalign",
    "rowlines",
    "rowspacing",
    "rowspan",
    "rspace",
    "rquote",
    "scriptlevel",
    "scriptminsize",
    "scriptsizemultiplier",
    "selection",
    "separator",
    "separators",
    "stretchy",
    "subscriptshift",
    "supscriptshift",
    "symmetric",
    "voffset",
    "width",
    "xmlns",
  ]),
  gs = se(["xlink:href", "xml:id", "xlink:title", "xml:space", "xmlns:xlink"]),
  Ku = oe(/{{[\w\W]*|^[\w\W]*}}/g),
  Vu = oe(/<%[\w\W]*|^[\w\W]*%>/g),
  Yu = oe(/\${[\w\W]*/g),
  Ju = oe(/^data-[\-\w.\u00B7-\uFFFF]+$/),
  Qu = oe(/^aria-[\-\w]+$/),
  No = oe(
    /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  ),
  Xu = oe(/^(?:\w+script|data):/i),
  Zu = oe(/[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g),
  ep = oe(/^html$/i),
  tp = oe(/^[a-z][.\w]*(-[.\w]+)+$/i),
  Ni = oe(/<[/\w!]/g),
  Do = oe(/<[/\w]/g),
  np = oe(/<\/no(script|embed|frames)/i),
  jo = oe(/\/>/i),
  Z = {
    element: 1,
    attribute: 2,
    text: 3,
    cdataSection: 4,
    entityReference: 5,
    entityNode: 6,
    processingInstruction: 7,
    comment: 8,
    document: 9,
    documentType: 10,
    documentFragment: 11,
    notation: 12,
  },
  sp = se(
    q({}, ["style", "script", "xmp", "iframe", "noembed", "noframes", "plaintext", "noscript"]),
  ),
  ip = function () {
    return typeof window > "u" ? null : window;
  },
  rp = function (e, n) {
    if (typeof e != "object" || typeof e.createPolicy != "function") return null;
    let s = null;
    const i = "data-tt-policy-suffix";
    n && n.hasAttribute(i) && (s = n.getAttribute(i));
    const r = "dompurify" + (s ? "#" + s : "");
    try {
      return e.createPolicy(r, {
        createHTML(o) {
          return o;
        },
        createScriptURL(o) {
          return o;
        },
      });
    } catch {
      return console.warn("TrustedTypes policy " + r + " could not be created."), null;
    }
  },
  Fo = function () {
    return {
      afterSanitizeAttributes: [],
      afterSanitizeElements: [],
      afterSanitizeShadowDOM: [],
      beforeSanitizeAttributes: [],
      beforeSanitizeElements: [],
      beforeSanitizeShadowDOM: [],
      uponSanitizeAttribute: [],
      uponSanitizeElement: [],
      uponSanitizeShadowNode: [],
    };
  },
  at = function (e, n, s, i) {
    return we(e, n) && en(e[n]) ? q(i.base ? ke(i.base) : {}, e[n], i.transform) : s;
  },
  Di = function (e, n, s) {
    const i = we(e, n) ? e[n] : void 0;
    return i && typeof i == "object" ? ke(i) : s();
  };
function Ua() {
  let t = arguments.length > 0 && arguments[0] !== void 0 ? arguments[0] : ip();
  const e = (A) => Ua(A);
  if (
    ((e.version = "3.4.17"),
    (e.removed = []),
    !t || !t.document || t.document.nodeType !== Z.document || !t.Element)
  )
    return (e.isSupported = !1), e;
  let n = t.document;
  const s = n,
    i = s.currentScript;
  t.DocumentFragment;
  const r = t.HTMLTemplateElement,
    o = t.Node,
    l = t.Element,
    a = t.NodeFilter;
  t.NamedNodeMap === void 0 && (t.NamedNodeMap || t.MozNamedAttrMap), t.HTMLFormElement;
  const c = t.DOMParser,
    d = t.trustedTypes,
    u = l.prototype,
    h = Ie(u, "cloneNode"),
    g = Ie(u, "remove"),
    b = Ie(u, "removeAttributeNode"),
    y = Ie(u, "nextSibling"),
    f = Ie(u, "childNodes"),
    k = Ie(u, "parentNode"),
    T = Ie(u, "shadowRoot"),
    _ = Ie(u, "attributes"),
    P = o && o.prototype ? Ie(o.prototype, "nodeType") : null,
    R = o && o.prototype ? Ie(o.prototype, "nodeName") : null,
    D = o && o.prototype ? Ie(o.prototype, "ownerDocument") : null,
    L = function (p) {
      return P ? P(p) : p.nodeType;
    },
    G = function (p) {
      return R ? R(p) : p.nodeName;
    },
    st = Bu(u, "namespaceURI"),
    Ge = function (p) {
      return st ? st(p) : p.namespaceURI;
    };
  if (typeof r == "function") {
    const A = n.createElement("template");
    A.content && A.content.ownerDocument && (n = A.content.ownerDocument);
  }
  let me,
    gt = "",
    ri,
    jr = !1,
    gn = 0;
  const Fr = function () {
      if (gn > 0)
        throw Ye(
          'A configured TRUSTED_TYPES_POLICY callback (createHTML or createScriptURL) must not call DOMPurify.sanitize, as that causes infinite recursion. Do not pass a policy whose callbacks wrap DOMPurify as TRUSTED_TYPES_POLICY; see the "DOMPurify and Trusted Types" section of the README.',
        );
    },
    jt = function (p) {
      Fr(), gn++;
      try {
        return me.createHTML(p);
      } finally {
        gn--;
      }
    },
    xc = function (p) {
      Fr(), gn++;
      try {
        return me.createScriptURL(p);
      } finally {
        gn--;
      }
    },
    vc = function () {
      return jr || ((ri = rp(d, i)), (jr = !0)), ri;
    },
    rs = n,
    oi = rs.implementation,
    Ur = rs.createNodeIterator,
    Tc = rs.createDocumentFragment,
    Sc = rs.getElementsByTagName,
    Ac = s.importNode;
  let K = Fo();
  e.isSupported =
    typeof Ma == "function" && typeof k == "function" && oi && oi.createHTMLDocument !== void 0;
  const Ic = Ku,
    _c = Vu,
    Ec = Yu,
    Cc = Ju,
    Pc = Qu,
    Rc = Xu,
    zr = Zu,
    $c = tp;
  let qr = No,
    V = null;
  const ai = q({}, [...$o, ...$i, ...Oi, ...Li, ...Oo]);
  let Y = null;
  const li = q({}, [...Lo, ...Mi, ...Mo, ...gs]);
  let je = Object.seal(
      Yt(null, {
        tagNameCheck: { writable: !0, configurable: !1, enumerable: !0, value: null },
        attributeNameCheck: { writable: !0, configurable: !1, enumerable: !0, value: null },
        allowCustomizedBuiltInElements: {
          writable: !0,
          configurable: !1,
          enumerable: !0,
          value: !1,
        },
      }),
    ),
    yn = null,
    Br = null;
  const it = Object.seal(
    Yt(null, {
      tagCheck: { writable: !0, configurable: !1, enumerable: !0, value: null },
      attributeCheck: { writable: !0, configurable: !1, enumerable: !0, value: null },
    }),
  );
  let Wr = !0,
    ci = !0,
    Hr = !1,
    di = !0,
    Ke = !1,
    yt = !0,
    wt = !1,
    ui = !1,
    os = null,
    as = null,
    pi = !1,
    Ft = !1,
    ls = !1,
    cs = !1,
    Gr = !0,
    Kr = !1;
  const Vr = "user-content-";
  let hi = !0,
    fi = !1,
    bt = null,
    Ut = {},
    kt = null;
  const Yr = q({}, [
    "annotation-xml",
    "audio",
    "colgroup",
    "desc",
    "foreignobject",
    "head",
    "iframe",
    "math",
    "mi",
    "mn",
    "mo",
    "ms",
    "mtext",
    "noembed",
    "noframes",
    "noscript",
    "plaintext",
    "script",
    "selectedcontent",
    "style",
    "svg",
    "template",
    "thead",
    "title",
    "video",
    "xmp",
  ]);
  let Jr = null;
  const Qr = q({}, ["audio", "video", "img", "source", "image", "track"]);
  let Xr = null;
  const Zr = q({}, [
      "alt",
      "class",
      "for",
      "id",
      "label",
      "name",
      "pattern",
      "placeholder",
      "role",
      "summary",
      "title",
      "value",
      "style",
      "xmlns",
    ]),
    ds = "http://www.w3.org/1998/Math/MathML",
    us = "http://www.w3.org/2000/svg",
    Fe = "http://www.w3.org/1999/xhtml";
  let zt = Fe,
    mi = !1,
    gi = null;
  const Oc = q({}, [ds, us, Fe], Ri),
    eo = se(["mi", "mo", "mn", "ms", "mtext"]);
  let yi = q({}, eo);
  const to = se(["annotation-xml"]);
  let wi = q({}, to);
  const Lc = q({}, ["title", "style", "font", "a", "script"]);
  let wn = null;
  const Mc = ["application/xhtml+xml", "text/html"],
    Nc = "text/html";
  let Q = null,
    qt = null;
  const Dc = n.createElement("form"),
    no = function (p) {
      return p instanceof RegExp || p instanceof Function;
    },
    bi = function () {
      let p = arguments.length > 0 && arguments[0] !== void 0 ? arguments[0] : {};
      if (qt && qt === p) return;
      (!p || typeof p != "object") && (p = {}),
        (p = ke(p)),
        (wn = Mc.indexOf(p.PARSER_MEDIA_TYPE) === -1 ? Nc : p.PARSER_MEDIA_TYPE),
        (Q = wn === "application/xhtml+xml" ? Ri : vt),
        (V = at(p, "ALLOWED_TAGS", ai, { transform: Q })),
        (Y = at(p, "ALLOWED_ATTR", li, { transform: Q })),
        (gi = at(p, "ALLOWED_NAMESPACES", Oc, { transform: Ri })),
        (Xr = at(p, "ADD_URI_SAFE_ATTR", Zr, { transform: Q, base: Zr })),
        (Jr = at(p, "ADD_DATA_URI_TAGS", Qr, { transform: Q, base: Qr })),
        (kt = at(p, "FORBID_CONTENTS", Yr, { transform: Q })),
        (yn = at(p, "FORBID_TAGS", ke({}), { transform: Q })),
        (Br = at(p, "FORBID_ATTR", ke({}), { transform: Q })),
        (Ut = we(p, "USE_PROFILES")
          ? p.USE_PROFILES && typeof p.USE_PROFILES == "object"
            ? ke(p.USE_PROFILES)
            : p.USE_PROFILES
          : !1),
        (Wr = p.ALLOW_ARIA_ATTR !== !1),
        (ci = p.ALLOW_DATA_ATTR !== !1),
        (Hr = p.ALLOW_UNKNOWN_PROTOCOLS || !1),
        (di = p.ALLOW_SELF_CLOSE_IN_ATTR !== !1),
        (Ke = p.SAFE_FOR_TEMPLATES || !1),
        (yt = p.SAFE_FOR_XML !== !1),
        (wt = p.WHOLE_DOCUMENT || !1),
        (Ft = p.RETURN_DOM || !1),
        (ls = p.RETURN_DOM_FRAGMENT || !1),
        (cs = p.RETURN_TRUSTED_TYPE || !1),
        (pi = p.FORCE_BODY || !1),
        (Gr = p.SANITIZE_DOM !== !1),
        (Kr = p.SANITIZE_NAMED_PROPS || !1),
        (hi = p.KEEP_CONTENT !== !1),
        (fi = p.IN_PLACE || !1),
        (qr = Wu(p.ALLOWED_URI_REGEXP) ? p.ALLOWED_URI_REGEXP : No),
        (zt = typeof p.NAMESPACE == "string" ? p.NAMESPACE : Fe),
        (yi = Di(p, "MATHML_TEXT_INTEGRATION_POINTS", () => q({}, eo))),
        (wi = Di(p, "HTML_INTEGRATION_POINTS", () => q({}, to)));
      const m = Di(p, "CUSTOM_ELEMENT_HANDLING", () => Yt(null));
      if (
        ((je = Yt(null)),
        we(m, "tagNameCheck") && no(m.tagNameCheck) && (je.tagNameCheck = m.tagNameCheck),
        we(m, "attributeNameCheck") &&
          no(m.attributeNameCheck) &&
          (je.attributeNameCheck = m.attributeNameCheck),
        we(m, "allowCustomizedBuiltInElements") &&
          typeof m.allowCustomizedBuiltInElements == "boolean" &&
          (je.allowCustomizedBuiltInElements = m.allowCustomizedBuiltInElements),
        oe(je),
        Ke && (ci = !1),
        ls && (Ft = !0),
        Ut &&
          ((V = q({}, Oo)),
          (Y = Yt(null)),
          Ut.html === !0 && (q(V, $o), q(Y, Lo)),
          Ut.svg === !0 && (q(V, $i), q(Y, Mi), q(Y, gs)),
          Ut.svgFilters === !0 && (q(V, Oi), q(Y, Mi), q(Y, gs)),
          Ut.mathMl === !0 && (q(V, Li), q(Y, Mo), q(Y, gs))),
        (it.tagCheck = null),
        (it.attributeCheck = null),
        we(p, "ADD_TAGS") &&
          (typeof p.ADD_TAGS == "function"
            ? (it.tagCheck = p.ADD_TAGS)
            : en(p.ADD_TAGS) && (V === ai && (V = ke(V)), q(V, p.ADD_TAGS, Q))),
        we(p, "ADD_ATTR") &&
          (typeof p.ADD_ATTR == "function"
            ? (it.attributeCheck = p.ADD_ATTR)
            : en(p.ADD_ATTR) && (Y === li && (Y = ke(Y)), q(Y, p.ADD_ATTR, Q))),
        we(p, "ADD_FORBID_CONTENTS") &&
          en(p.ADD_FORBID_CONTENTS) &&
          (kt === Yr && (kt = ke(kt)), q(kt, p.ADD_FORBID_CONTENTS, Q)),
        hi && (V["#text"] = !0),
        wt && q(V, ["html", "head", "body"]),
        V.table && (q(V, ["tbody"]), delete yn.tbody),
        p.TRUSTED_TYPES_POLICY)
      ) {
        if (typeof p.TRUSTED_TYPES_POLICY.createHTML != "function")
          throw Ye('TRUSTED_TYPES_POLICY configuration option must provide a "createHTML" hook.');
        if (typeof p.TRUSTED_TYPES_POLICY.createScriptURL != "function")
          throw Ye(
            'TRUSTED_TYPES_POLICY configuration option must provide a "createScriptURL" hook.',
          );
        const x = me;
        me = p.TRUSTED_TYPES_POLICY;
        try {
          gt = jt("");
        } catch (v) {
          throw ((me = x), v);
        }
      } else
        p.TRUSTED_TYPES_POLICY === null
          ? ((me = void 0), (gt = ""))
          : (me === void 0 && (me = vc()), me && typeof gt == "string" && (gt = jt("")));
      se && se(p), (qt = p);
    },
    so = q({}, [...$i, ...Oi, ...Hu]),
    io = q({}, [...Li, ...Gu]),
    jc = function (p, m, x) {
      return m.namespaceURI === Fe
        ? p === "svg"
        : m.namespaceURI === ds
          ? p === "svg" && (x === "annotation-xml" || yi[x])
          : !!so[p];
    },
    Fc = function (p, m, x) {
      return m.namespaceURI === Fe
        ? p === "math"
        : m.namespaceURI === us
          ? p === "math" && wi[x]
          : !!io[p];
    },
    Uc = function (p, m, x) {
      return (m.namespaceURI === us && !wi[x]) || (m.namespaceURI === ds && !yi[x])
        ? !1
        : !io[p] && (Lc[p] || !so[p]);
    },
    zc = function (p) {
      const m = Ge(p),
        x = vt(G(p)),
        v = k(p);
      let O, M;
      return (
        v && L(v) === Z.element
          ? ((O = { namespaceURI: Ge(v) }), (M = vt(G(v))))
          : ((O = { namespaceURI: zt }), (M = "template")),
        gi[m]
          ? m === us
            ? jc(x, O, M)
            : m === ds
              ? Fc(x, O, M)
              : m === Fe
                ? Uc(x, O, M)
                : !!(wn === "application/xhtml+xml" && gi[m])
          : !1
      );
    },
    rt = function (p) {
      Tn(e.removed, { element: p });
      try {
        k(p).removeChild(p);
      } catch {
        if ((g(p), !k(p)))
          throw Ye(
            "a node selected for removal could not be detached from its tree and cannot be safely returned; refusing to sanitize in place",
          );
      }
    },
    ro = function (p, m, x) {
      try {
        b(p, m);
      } catch {
        try {
          p.removeAttribute(x);
        } catch {}
      }
    },
    ki = function (p) {
      vi(p);
      const m = f(p);
      m &&
        Ve(Nu(m), (v) => {
          try {
            g(v);
          } catch {}
        });
      const x = L(p) === Z.element ? _(p) : null;
      if (x)
        for (let v = x.length - 1; v >= 0; --v) {
          const O = x[v],
            M = O && O.name;
          typeof M == "string" && ro(p, O, M);
        }
    },
    Bt = function (p, m, x) {
      if (!x)
        try {
          x = m.getAttributeNode(p);
        } catch {
          x = null;
        }
      Tn(e.removed, { attribute: x || null, from: m });
      try {
        x ? b(m, x) : m.removeAttribute(p);
      } catch {
        try {
          m.removeAttribute(p);
        } catch {}
      }
      if (p === "is")
        if (Ft || ls)
          try {
            rt(m);
          } catch {}
        else
          try {
            m.setAttribute(p, "");
          } catch {}
    },
    oo = function (p) {
      const m = _(p);
      if (m)
        for (let x = m.length - 1; x >= 0; --x) {
          const v = m[x],
            O = v && v.name;
          typeof O != "string" || Y[Q(O)] || ro(p, v, O);
        }
    },
    xi = function (p, m) {
      let x = arguments.length > 2 && arguments[2] !== void 0 ? arguments[2] : !1;
      const v = [p];
      for (; v.length > 0; ) {
        const O = v.pop();
        if (m(O) === !1) continue;
        if (x && L(O) === Z.element) {
          const F = T(O);
          ot(F) && v.push(F);
        }
        const M = f(O);
        if (M) for (let F = M.length - 1; F >= 0; --F) v.push(M[F]);
      }
    },
    vi = function (p) {
      xi(p, (m) => {
        L(m) === Z.element && oo(m);
      });
    },
    Ti = function (p) {
      const m = [];
      return (
        xi(
          p,
          (x) => {
            m.push(x);
          },
          !0,
        ),
        m
      );
    },
    qc = function (p, m) {
      const x = Ci();
      Ve(Ti(p), (v) => {
        L(v) === Z.element && Pi(x, v);
      }),
        Ve(m, (v) => {
          L(v) === Z.element && !Sn(x, v) && oo(v);
        });
    },
    ao = function (p, m) {
      let x = !1;
      return (
        Ve(e.removed, (v) => {
          v.element && ((x = x || v.element === p), vi(v.element));
        }),
        qc(p, m),
        x
      );
    },
    Bc = 8,
    Wc = function (p, m) {
      const x = bt;
      let v = null;
      const O = () => (
        v ||
          ((v = Ci()),
          Ve(m, (M) => {
            Pi(v, M);
          })),
        v
      );
      for (let M = 0; ; M++) {
        const F = Ti(p),
          ee = [p];
        let Ue = !1;
        if (
          (Ve(F, (ce) => {
            L(ce) === Z.documentFragment ? Tn(ee, ce) : !Ue && !Sn(x, ce) && (Ue = Sn(O(), ce));
          }),
          !Ue)
        )
          return;
        if (M >= Bc)
          throw Ye("the tree kept changing during in-place sanitization; refusing to return it");
        Ve(ee, (ce, ge) => {
          Hc(ce, ge > 0, p, O());
        });
      }
    },
    Hc = function (p, m, x, v) {
      const O = Si(p);
      let M;
      for (; (M = O.nextNode()); )
        !Sn(v, M) ||
          Sn(bt, M) ||
          (m && Ce(K.uponSanitizeShadowNode, M, null),
          Ii(M, x),
          _i(M, x),
          ot(M.content) && kn(M.content));
    },
    Gc = function (p) {
      bt && Pi(bt, p);
    },
    lo = function (p, m) {
      return yt ? (p === "patchsrc" ? !0 : p === "for" && m !== "label" && m !== "output") : !1;
    },
    Kc = function (p) {
      yt &&
        xi(p, (m) => {
          const x = L(m);
          if (x === Z.processingInstruction || (x === Z.comment && ie(Do, m.data))) {
            try {
              g(m);
            } catch {}
            return !1;
          }
          if (x === Z.element) {
            const v = m,
              O = Q(G(m));
            try {
              v.hasAttribute && v.hasAttribute("patchsrc") && v.removeAttribute("patchsrc"),
                v.hasAttribute && v.hasAttribute("for") && lo("for", O) && v.removeAttribute("for");
            } catch {}
          }
          return !0;
        });
    },
    co = function (p) {
      let m = null,
        x = null;
      if (pi) p = "<remove></remove>" + p;
      else {
        const M = Eo(p, /^[\r\n\t ]+/);
        x = M && M[0];
      }
      wn === "application/xhtml+xml" &&
        zt === Fe &&
        (p =
          '<html xmlns="http://www.w3.org/1999/xhtml"><head></head><body>' + p + "</body></html>");
      const v = me ? jt(p) : p;
      if (zt === Fe)
        try {
          m = new c().parseFromString(v, wn);
        } catch {}
      if (!m || !m.documentElement) {
        m = oi.createDocument(zt, "template", null);
        try {
          m.documentElement.innerHTML = mi ? gt : v;
        } catch {}
      }
      const O = m.body || m.documentElement;
      return (
        p && x && O.insertBefore(n.createTextNode(x), O.childNodes[0] || null),
        zt === Fe ? Sc.call(m, wt ? "html" : "body")[0] : wt ? m.documentElement : O
      );
    },
    Si = function (p) {
      const m = D ? D(p) : p.ownerDocument;
      return Ur.call(
        m || p,
        p,
        a.SHOW_ELEMENT |
          a.SHOW_COMMENT |
          a.SHOW_TEXT |
          a.SHOW_PROCESSING_INSTRUCTION |
          a.SHOW_CDATA_SECTION,
        null,
      );
    },
    ps = function (p) {
      return (p = An(p, Ic, " ")), (p = An(p, _c, " ")), (p = An(p, Ec, " ")), p;
    },
    Ai = function (p) {
      var m;
      uo(p);
      const x = (m = p.querySelectorAll) === null || m === void 0 ? void 0 : m.call(p, "template");
      x &&
        Ve(x, (v) => {
          ot(v.content) && Ai(v.content);
        });
    },
    uo = function (p) {
      p.normalize();
      const m = D ? D(p) : p.ownerDocument,
        x = Ur.call(
          m || p,
          p,
          a.SHOW_TEXT | a.SHOW_COMMENT | a.SHOW_CDATA_SECTION | a.SHOW_PROCESSING_INSTRUCTION,
          null,
        );
      let v = x.nextNode();
      for (; v; ) (v.data = ps(v.data)), (v = x.nextNode());
    },
    hs = function (p) {
      const m = R ? R(p) : null;
      return typeof m != "string" || Q(m) !== "form"
        ? !1
        : typeof p.nodeName != "string" ||
            typeof p.textContent != "string" ||
            typeof p.removeChild != "function" ||
            p.attributes !== _(p) ||
            typeof p.removeAttribute != "function" ||
            typeof p.removeAttributeNode != "function" ||
            typeof p.getAttributeNode != "function" ||
            typeof p.setAttribute != "function" ||
            typeof p.namespaceURI != "string" ||
            typeof p.insertBefore != "function" ||
            typeof p.hasChildNodes != "function" ||
            p.nodeType !== P(p) ||
            p.childNodes !== f(p);
    },
    ot = function (p) {
      if (!P || typeof p != "object" || p === null) return !1;
      try {
        return P(p) === Z.documentFragment;
      } catch {
        return !1;
      }
    },
    bn = function (p) {
      if (!P || typeof p != "object" || p === null) return !1;
      try {
        return typeof P(p) == "number";
      } catch {
        return !1;
      }
    };
  function Ce(A, p, m) {
    A.length !== 0 &&
      Ve(A, (x) => {
        x.call(e, p, m, qt);
      });
  }
  const Vc = function (p, m) {
      return !!(
        (yt &&
          p.hasChildNodes() &&
          !bn(p.firstElementChild) &&
          ie(Ni, p.textContent) &&
          ie(Ni, p.innerHTML)) ||
        (yt &&
          sp[m] &&
          L(p) === Z.element &&
          Ge(p) === Fe &&
          (bn(p.firstElementChild) ||
            (typeof p.textContent == "string" && ie(Ni, p.textContent)))) ||
        p.nodeType === Z.processingInstruction ||
        (yt && p.nodeType === Z.comment && ie(Do, p.data))
      );
    },
    fs = function (p, m) {
      if (p instanceof RegExp) return ie(p, m);
      if (p instanceof Function) {
        for (var x = arguments.length, v = new Array(x > 2 ? x - 2 : 0), O = 2; O < x; O++)
          v[O - 2] = arguments[O];
        return !!p(m, ...v);
      }
      return !1;
    },
    Yc = function (p, m, x) {
      if (!yn[m] && fo(m) && fs(je.tagNameCheck, m)) return !1;
      if (hi && !kt[m] && !kt[vt(m)]) {
        const v = k(p),
          O = f(p);
        if (O && v) {
          const M = O.length;
          for (let F = M - 1; F >= 0; --F) {
            const ee = p === x ? h(O[F], !0) : O[F];
            v.insertBefore(ee, y(p));
          }
        }
      }
      return rt(p), !0;
    },
    po = function (p, m, x, v) {
      return p.length === 0 ? m : m === x || m === v ? ke(m) : m;
    },
    Wt = function (p, m) {
      return p === m || k(p) !== null ? !1 : (fi && vi(p), !0);
    },
    Ii = function (p, m) {
      if ((Gc(p), Ce(K.beforeSanitizeElements, p, null), Wt(p, m))) return !0;
      if (hs(p)) return rt(p), !0;
      const x = Q(G(p));
      if (
        ((V = po(K.uponSanitizeElement, V, ai, os)),
        Ce(K.uponSanitizeElement, p, { tagName: x, allowedTags: V }),
        Wt(p, m))
      )
        return !0;
      if (Vc(p, x)) return rt(p), !0;
      if (yn[x] || (!(it.tagCheck instanceof Function && it.tagCheck(x)) && !V[x])) {
        const v = Yc(p, x, m);
        return v === !1 && (Ce(K.afterSanitizeElements, p, null), Wt(p, m)) ? !0 : v;
      }
      if (
        (L(p) === Z.element && !zc(p)) ||
        ((x === "noscript" || x === "noembed" || x === "noframes") && ie(np, p.innerHTML))
      )
        return rt(p), !0;
      if (Ke && p.nodeType === Z.text) {
        const v = ps(p.textContent);
        p.textContent !== v && (Tn(e.removed, { element: p.cloneNode() }), (p.textContent = v));
      }
      return Ce(K.afterSanitizeElements, p, null), Wt(p, m);
    },
    ho = function (p, m, x) {
      if (Br[m] || lo(m, p) || (Gr && (m === "id" || m === "name") && (x in n || x in Dc)))
        return !1;
      const v = Y[m] || (it.attributeCheck instanceof Function && it.attributeCheck(m, p));
      return (ci && ie(Cc, m)) || (Wr && ie(Pc, m))
        ? !0
        : v
          ? Xr[m] ||
            ie(qr, An(x, zr, "")) ||
            ((m === "src" || m === "xlink:href" || m === "href") &&
              p !== "script" &&
              Co(x, "data:") === 0 &&
              Jr[p]) ||
            (Hr && !ie(Rc, An(x, zr, "")))
            ? !0
            : !x
          : (fo(p) && fs(je.tagNameCheck, p) && fs(je.attributeNameCheck, m, p)) ||
            (m === "is" && je.allowCustomizedBuiltInElements && fs(je.tagNameCheck, x));
    },
    Jc = q({}, [
      "annotation-xml",
      "color-profile",
      "font-face",
      "font-face-format",
      "font-face-name",
      "font-face-src",
      "font-face-uri",
      "missing-glyph",
    ]),
    fo = function (p) {
      return !Jc[vt(p)] && ie($c, p);
    },
    Qc = function (p, m, x, v) {
      if (me && typeof d == "object" && typeof d.getAttributeType == "function" && !x)
        switch (d.getAttributeType(p, m)) {
          case "TrustedHTML":
            return jt(v);
          case "TrustedScriptURL":
            return xc(v);
        }
      return v;
    },
    Xc = function (p, m, x, v) {
      try {
        return x ? p.setAttributeNS(x, m, v) : p.setAttribute(m, v), hs(p) ? (rt(p), !1) : !0;
      } catch {
        return Bt(m, p), !1;
      }
    },
    mo = function (p, m) {
      return yt &&
        ie(/((--!?|])>)|<\/(style|script|title|xmp|textarea|noscript|iframe|noembed|noframes)/i, m)
        ? !0
        : vt(p) === "attributename" && Eo(m, "href") !== null;
    },
    _i = function (p, m) {
      if ((Ce(K.beforeSanitizeAttributes, p, null), Wt(p, m))) return;
      const x = p.attributes;
      if (!x || hs(p)) return;
      Y = po(K.uponSanitizeAttribute, Y, li, as);
      const v = {
        attrName: "",
        attrValue: "",
        keepAttr: !0,
        allowedAttributes: Y,
        forceKeepAttr: void 0,
      };
      let O = x.length;
      const M = Q(p.nodeName);
      for (; O--; ) {
        const F = x[O],
          ee = F.name,
          Ue = F.namespaceURI,
          ce = F.value,
          ge = Q(ee),
          Ht = ce;
        let ye = ee === "value" ? Ht : ju(Ht),
          go = !1;
        if (
          ((v.attrName = ge),
          (v.attrValue = ye),
          (v.keepAttr = !0),
          (v.forceKeepAttr = void 0),
          Ce(K.uponSanitizeAttribute, p, v),
          (ye = v.attrValue),
          Kr &&
            (ge === "id" || ge === "name") &&
            Co(ye, Vr) !== 0 &&
            (Bt(ee, p, F), (ye = Vr + ye), (go = !0)),
          mo(ee, ye))
        ) {
          Bt(ee, p, F);
          continue;
        }
        if (!v.forceKeepAttr) {
          if (!v.keepAttr) {
            Bt(ee, p, F);
            continue;
          }
          if (!di && ie(jo, ye)) {
            Bt(ee, p, F);
            continue;
          }
          if ((Ke && (ye = ps(ye)), !ho(M, ge, ye))) {
            Bt(ee, p, F);
            continue;
          }
          (ye = Qc(M, ge, Ue, ye)), ye !== Ht && Xc(p, ee, Ue, ye) && go && _o(e.removed);
        }
      }
      Ce(K.afterSanitizeAttributes, p, null), Wt(p, m);
    },
    kn = function (p) {
      let m = null;
      const x = Si(p);
      for (Ce(K.beforeSanitizeShadowDOM, p, null); (m = x.nextNode()); )
        if (
          (Ce(K.uponSanitizeShadowNode, m, null),
          Ii(m, p),
          _i(m, p),
          ot(m.content) && kn(m.content),
          L(m) === Z.element)
        ) {
          const v = T(m);
          ot(v) && (Ei(v), kn(v));
        }
      Ke && uo(p), Ce(K.afterSanitizeShadowDOM, p, null);
    },
    Ei = function (p) {
      const m = [{ node: p, shadow: null }];
      for (; m.length > 0; ) {
        const x = m.pop();
        if (x.shadow) {
          kn(x.shadow);
          continue;
        }
        const v = x.node,
          O = L(v) === Z.element,
          M = f(v);
        if (M) for (let F = M.length - 1; F >= 0; --F) m.push({ node: M[F], shadow: null });
        if (O) {
          const F = R ? R(v) : null;
          if (typeof F == "string" && Q(F) === "template") {
            const ee = v.content;
            ot(ee) && m.push({ node: ee, shadow: null });
          }
        }
        if (O) {
          const F = T(v);
          ot(F) && m.push({ node: null, shadow: F }, { node: F, shadow: null });
        }
      }
    };
  return (
    (e.sanitize = function (A) {
      let p = arguments.length > 1 && arguments[1] !== void 0 ? arguments[1] : {},
        m = null,
        x = null,
        v = null,
        O = null;
      if (
        ((mi = !A),
        mi && (A = "<!-->"),
        typeof A != "string" && !bn(A) && ((A = qu(A)), typeof A != "string"))
      )
        throw Ye("dirty is not a string, aborting");
      if (!e.isSupported) return A;
      ui ? ((V = os), (Y = as)) : bi(p),
        (K.uponSanitizeElement.length > 0 || K.uponSanitizeAttribute.length > 0) && (V = ke(V)),
        K.uponSanitizeAttribute.length > 0 && (Y = ke(Y)),
        (e.removed = []);
      const M = fi && typeof A != "string" && bn(A);
      let F = [];
      const ee = bt;
      if (M) {
        Kc(A);
        const ge = G(A);
        if (typeof ge == "string") {
          const Ht = Q(ge);
          if (!V[Ht] || yn[Ht])
            throw (ki(A), Ye("root node is forbidden and cannot be sanitized in-place"));
        }
        if (hs(A)) throw (ki(A), Ye("root node is clobbered and cannot be sanitized in-place"));
        (F = Ti(A)), (bt = Ci());
      } else if (bn(A))
        (m = co("<!---->")),
          (x = m.ownerDocument.importNode(A, !0)),
          (x.nodeType === Z.element && x.nodeName === "BODY") || x.nodeName === "HTML"
            ? (m = x)
            : m.appendChild(x),
          Ei(m);
      else {
        if (!Ft && !Ke && !wt && A.indexOf("<") === -1) return me && cs ? jt(A) : A;
        if (((m = co(A)), !m)) return Ft ? null : cs ? gt : "";
      }
      m && pi && rt(m.firstChild);
      const Ue = M ? A : m;
      try {
        M && Ei(A);
        const ge = Si(Ue);
        for (; (v = ge.nextNode()); ) Ii(v, Ue), _i(v, Ue), ot(v.content) && kn(v.content);
        M && Wc(A, F);
      } catch (ge) {
        throw (M && (ki(A), ao(A, F)), ge);
      } finally {
        bt = ee;
      }
      if (M) {
        if (ao(A, F))
          throw Ye(
            "a node selected for removal could not be safely returned; refusing to sanitize in place",
          );
        return Ke && Ai(A), A;
      }
      if (Ft) {
        if ((Ke && Ai(m), ls))
          for (O = Tc.call(m.ownerDocument); m.firstChild; ) O.appendChild(m.firstChild);
        else O = m;
        return (Y.shadowroot || Y.shadowrootmode) && (O = Ac.call(s, O, !0)), O;
      }
      let ce = wt ? m.outerHTML : m.innerHTML;
      return (
        wt &&
          V["!doctype"] &&
          m.ownerDocument &&
          m.ownerDocument.doctype &&
          m.ownerDocument.doctype.name &&
          ie(ep, m.ownerDocument.doctype.name) &&
          (ce =
            "<!DOCTYPE " +
            m.ownerDocument.doctype.name +
            `>
` +
            ce),
        Ke && (ce = ps(ce)),
        me && cs ? jt(ce) : ce
      );
    }),
    (e.setConfig = function () {
      let A = arguments.length > 0 && arguments[0] !== void 0 ? arguments[0] : {};
      bi(A), (ui = !0), (os = V), (as = Y);
    }),
    (e.clearConfig = function () {
      (qt = null), (ui = !1), (os = null), (as = null), (me = ri), (gt = "");
    }),
    (e.isValidAttribute = function (A, p, m) {
      qt || bi({});
      const x = Q(A),
        v = Q(p);
      return typeof m == "string" && (mo(p, m) || (!di && ie(jo, m))) ? !1 : ho(x, v, m);
    }),
    (e.addHook = function (A, p) {
      typeof p == "function" && we(K, A) && Tn(K[A], p);
    }),
    (e.removeHook = function (A, p) {
      if (we(K, A)) {
        if (p !== void 0) {
          const m = Mu(K[A], p);
          return m === -1 ? void 0 : Du(K[A], m, 1)[0];
        }
        return _o(K[A]);
      }
    }),
    (e.removeHooks = function (A) {
      we(K, A) && (K[A] = []);
    }),
    (e.removeAllHooks = function () {
      K = Fo();
    }),
    e
  );
}
var op = Ua();
function za(t) {
  return t?.kind ?? "openai";
}
const Ys = { declared: "声明", probed: "探测", learned: "学习", manual: "手动" },
  qa = { 0: "低", 1: "中", 2: "高" };
function Fs() {
  return typeof crypto < "u" && typeof crypto.randomUUID == "function"
    ? crypto.randomUUID()
    : "id-" +
        Date.now().toString(36) +
        "-" +
        Math.random().toString(36).slice(2, 10) +
        Math.random().toString(36).slice(2, 10);
}
function es(t, e = "") {
  if (e.startsWith("image/")) return "image";
  const n = (t.match(/\.[^.]+$/) || [""])[0].toLowerCase();
  return n === ".docx" || e.includes("wordprocessingml")
    ? "docx"
    : n === ".xlsx" || e.includes("spreadsheetml")
      ? "xlsx"
      : n === ".pptx" || e.includes("presentationml")
        ? "pptx"
        : n === ".pdf" || e === "application/pdf"
          ? "pdf"
          : n === ".md" || n === ".markdown"
            ? "md"
            : n === ".csv" || e === "text/csv"
              ? "csv"
              : n === ".json" || e === "application/json"
                ? "json"
                : n === ".html" || n === ".htm" || e === "text/html"
                  ? "html"
                  : /^text\//.test(e) ||
                      [
                        ".txt",
                        ".log",
                        ".js",
                        ".mjs",
                        ".ts",
                        ".css",
                        ".py",
                        ".rb",
                        ".go",
                        ".rs",
                        ".java",
                        ".c",
                        ".h",
                        ".cpp",
                        ".sh",
                        ".yml",
                        ".yaml",
                        ".toml",
                        ".ini",
                        ".conf",
                        ".xml",
                      ].includes(n)
                    ? "text"
                    : "other";
}
const Ba = {
    format: "openai",
    baseUrl: "",
    apiKey: "",
    model: "",
    tools: "unknown",
    toolPreference: "auto",
    streamMode: "auto",
    contextWindow: 65536,
    maxTokens: 128e3,
    temperature: 0,
    azureVersion: "2024-10-21",
    rememberKey: !0,
    models: [],
    probes: {},
  },
  br = {
    toolPreference: "auto",
    streamMode: "auto",
    temperature: 0,
    rememberKey: !0,
    budgetTokens: 0,
    budgetUsd: 0,
    avatar: { letter: "P", bg: "#111111" },
  };
function Js(t, e) {
  return {
    id: t,
    caps: { tools: "unknown", stream: "unknown", vision: !1 },
    limits: {
      contextWindow: e?.contextWindow || 65536,
      // [优化 2·内存] 单条工具结果上限 128KB → 48KB，减少常驻大字符串
      maxOutput: e?.maxOutput || 48e3,
      source: e ? "declared" : "manual",
      confidence: e ? 2 : 0,
    },
  };
}
const ap = [
    "read",
    "write",
    "edit",
    "list",
    "delete",
    "preview",
    "skill",
    "shell",
    "grep",
    "find",
    "extract",
    "crawl",
    "deploy",
    "extension",
  ],
  Uo = `# 浏览器工作区
你正在用户浏览器里运行。所有文件和会话存在 IndexedDB，不会同步到云端。
默认工作目录 /workspace。shell 工具在持久隔离沙箱里真实执行 JavaScript 与 Python（Pyodide，支持 pip 纯 Python 包）；默认没有 Bash/node/npm/系统命令，不要假装运行系统命令（复杂 Node 工程见下方 WebContainer 运行时）。
【skill 工具】只有当系统提示词的 <available_skills> 中明确列出名称时才可调用 skill 工具；若列表为空或显示「无」，禁止调用，也禁止编造 skill 名称，直接用下面的文件工具完成任务。不要尝试加载列表之外的任何技能，也不要把技能名写进 shell 或文件名里。
【shell 能力边界】language=javascript 运行在浏览器 Web Worker 中：只提供全局 fs（readFileSync/writeFileSync/existsSync/list）、console、标准 JavaScript 与定时器；没有 require、module、exports、process、Buffer、DOM、npm 包或网络请求。需要第三方库、文件解析或复杂数据处理时改用 language=python（Pyodide，用 open() 读写 /workspace）。不要写 require('...')、import 语句、npm install 或任何 Node.js/DOM 专有 API；这类代码会被静态预检拦截并给出改用 python 的提示。fs 支持相对路径与追加写、列目录、stat、复制。
产出资源：write/edit 写入 /workspace 的文件会自动按行登记进 /artifacts.md，并在对话末尾以资源卡片展示（不弹预览面板）；其他路径可用 preview 显式登记。
检索文件：grep 按正则搜索会话与共享文件内容（输出 路径:行号），find 按文件名定位。
处理附件：用户上传的文件在 /artifacts/**（消息中附带 <file file_id=... path=.../> 任务信息）。用 extract 工具提取内容——docx/xlsx/pptx 会解析为正文、标题与 Markdown 表格，图像同时作为视觉附件；提取后直接处理，不要加载技能。
调用工具后根据真实结果继续；长文件务必分段写入/编辑，不能把截断结果当作成功。
对用户使用中文。遵循用户选择的模式；不要把密钥写到生成文件里。
【扩展能力】当前环境已有可供 agent 调用的 extension 工具：可直接创建声明式扩展（kind: prompt / context / before-tool），创建后立即 trusted+enabled，从下一轮请求起注入系统提示生效；也支持 action=list / enable / disable / remove 管理已有扩展。遇到「创建扩展 / 启用扩展 / 让扩展生效」类请求，直接调用 extension 工具，不要再让用户手动导入 JSON 或点信任开关，也不要只写一个扩展文件就宣称已生效；用户仍可在「扩展与模板」面板关闭或删除模型创建的扩展。扩展是声明式纯数据，不执行任意代码。
【复杂 Node 任务 / 抓取外部数据】涉及 npm 依赖、多文件工程、Node CLI 时可加载 skill「webcontainer-runtime」了解 /container 页面功能；但 __piContainerRun 是页面宿主函数，不在你的工具集里、shell 沙箱中也调不到，禁止写 window.* / parent.* / fetch(...) 去试探。当前环境已有可供 agent 调用的抓外部网页工具 crawl（宿主页面 realm 经同源 /api/proxy 代取，内置 https 白名单与 SSRF 防护，原文落盘 /workspace/crawl/ 供 read 读取）；遇到「爬取/抓取某网站」类请求，直接调用 crawl，按工具返回的真实状态修改 urls/depth/selector 重试直到取回内容，不要让用户粘贴内容、不要反复试探网络或伪造结果。JS Worker 与 Pyodide 仍无网络，/container 的 __piContainerRun 不在你的工具集里。Node 工程如需真实运行，只能由用户在页面手动打开 /container，模型侧退回 shell(python/javascript) 做等价可完成的计算。
【shell / bash / command 转译（强制）】文档或用户要求「执行命令 / 跑脚本 / 用 CLI」时，先按 <available_skills> 加载 skill「browser-runtime」，把意图转译成 shell({language:'python', code}) （Pyodide）或 shell({language:'javascript', code})（JS Worker）；npm / Node / 多文件工程请调用 deploy 工具，模型侧通过 deploy 工具调用容器，只能退回 shell 或如实说明。禁止输出 bash、sh、npm install、python xxx.py、fetch(...)、window.__piContainerRun(...) 之类本环境无法执行的命令或调用，也不要假装已执行。
`,
  _n = (t, e, n) => ({
    id: `file-${t}`,
    name: `file-${t}`,
    description: `处理 ${e} 附件：extract 提取内容块后按要求处理。`,
    enabled: !1,
    path: `/skills/file-${t}/SKILL.md`,
    content: `用户上传 ${e} 文件后，/artifacts/** 下会产生文件任务（消息中附 <file .../> 信息）。用 extract 工具（参数 path）提取内容块：docx 输出正文/标题/表格，xlsx 输出工作表 Markdown 表格，pptx 输出逐页文本，文本类直接读取。${n}产物用 write 保存到 /workspace；不要虚构未提取到的内容。`,
  });
// v15：WebContainer 在新窗口里 boot（CDN + WASM）耗时较久，主页面给一个带加载圈的
// 常驻提示，避免用户停在原页面以为卡死；收到结果或超时后自动移除。
function __piContainerBusy(on, text) {
  var id = "__pi-container-busy", el = document.getElementById(id);
  if (!on) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement("div");
    el.id = id;
    el.className = "pi-container-busy";
    el.innerHTML = '<span class="pi-run-spinner" aria-hidden="true"></span><span class="pi-container-busy-text"></span>';
    document.body.appendChild(el);
  }
  var tx = el.querySelector(".pi-container-busy-text");
  if (tx) tx.textContent = text || "WebContainer 正在启动…";
}
// v25: 宿主侧隐藏 iframe 容器桥（不再弹窗跳转）
window.__piContainerFrame = function () {
  var f = document.getElementById('__pi-container-frame');
  if (!f) {
    f = document.createElement('iframe');
    f.id = '__pi-container-frame';
    f.src = '/container?standalone=1&embed=1';
    f.setAttribute('allow', 'cross-origin-isolated');
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.style.cssText = 'position:fixed;left:-10000px;top:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
    (document.body || document.documentElement).appendChild(f);
  }
  return f;
};
window.__piContainerOpen = function () {
  return window.__piContainerFrame().contentWindow;
};
window.__piContainerRun = function (spec) {
  spec = spec || {};
  var token = spec.token || "piwc-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7);
  var host = window.__piContainerFrame();
  var w = host.contentWindow;
  if (!w) return Promise.resolve({ error: "容器内嵌框架未就绪，请稍后重试", token: token });
  var sent = false, done = false;
  function send() {
    if (sent || done) return;
    sent = true;
    try { w.postMessage(Object.assign({}, spec, { __piContainer: "run", token: token }), "*"); } catch (e) {}
  }
  return new Promise(function (resolve) {
    var finish = function (v) { resolve(v); };
    var to = setTimeout(function () {
      if (done) return;
      done = true;
      window.removeEventListener("message", on);
      finish({ error: "WebContainer 运行超时（180s）", token: token });
    }, 180000);
    function on(e) {
      if (e.source !== w) return;
      var d = e.data;
      if (!d || typeof d !== "object") return;
      if (d.__piContainerReady) send();
      if (d.type === "pi-container-result" && d.token === token && !done) {
        done = true;
        clearTimeout(to);
        window.removeEventListener("message", on);
        finish(d);
      }
    }
    window.addEventListener("message", on);
    setTimeout(send, 1200);
  });
};
// v23: 宿主侧 WebContainer 部署桥（模型只能经 deploy 工具间接使用）
window.__piContainerDeploy = function (spec) {
  spec = spec || {};
  var token = 'dep-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
  var host = window.__piContainerFrame();
  var w = host.contentWindow;
  if (!w) return Promise.resolve({ error: '容器内嵌框架未就绪，请稍后重试', token: token });
  return new Promise(function (resolve) {
    var sent = false, done = false;
    var to = setTimeout(function () {
      finish({ error: 'WebContainer 部署超时（180s）', token: token });
    }, 180000);
    function finish(res) {
      if (done) return;
      done = true;
      clearTimeout(to);
      window.removeEventListener('message', on);
      resolve(res);
    }
    function on(e) {
      if (e.source !== w) return;
      var d = e.data;
      if (!d || typeof d !== 'object') return;
      if (d.__piContainerReady) send();
      if (d.type === 'pi-container-server' && d.token === token) finish(d);
      if (d.type === 'pi-container-result' && d.token === token) finish(d);
    }
    function send() {
      if (sent || done) return;
      sent = true;
      try { w.postMessage(Object.assign({}, spec, { __piContainer: 'serve', token: token }), '*'); } catch (e) {}
    }
    window.addEventListener('message', on);
    setTimeout(send, 1200);
  });
};
// v25: 部署预览小窗（宿主 realm）—— 默认右下角，点击放大；配色跟随站点主题
window.__piDeployPanel = function (action, payload) {
  var id = 'pi-deploy-panel';
  var el = document.getElementById(id);
  // 保存最后一次状态，供落库重渲染后重建
  if (action !== 'close' && action !== '__probe__') {
    window.__piDeployState = { action: action, payload: payload || null };
  }
  if (action === 'close') {
    if (el) { el.hidden = true; el.classList.remove('expanded'); }
    return;
  }
  function mountTarget() {
    var slot = document.getElementById('__stream-slot');
    if (slot) {
      var cards = slot.querySelector('.pi-cards');
      if (!cards) {
        cards = document.createElement('div');
        cards.className = 'pi-cards';
        var consoleEl = slot.querySelector('.pi-console');
        if (consoleEl) slot.insertBefore(cards, consoleEl); else slot.appendChild(cards);
      }
      return cards;
    }
    var list = document.querySelector('#conversation .message-list');
    if (list) return list;
    var conv = document.getElementById('conversation');
    return conv || document.body;
  }
  function ensureCss() {
    if (document.getElementById('pi-deploy-panel-css')) return;
    var css = document.createElement('style');
    css.id = 'pi-deploy-panel-css';
    css.textContent = `\
#pi-deploy-panel{font:inherit;width:100%;position:relative;max-width:100%}
#pi-deploy-panel[hidden]{display:none!important}
#pi-deploy-panel .pi-dp-scrim{display:none;position:fixed;inset:0;background:var(--scrim,rgba(0,0,0,.5));z-index:9997}
#pi-deploy-panel.expanded .pi-dp-scrim{display:block}
#pi-deploy-panel .pi-dp-card{position:relative;width:100%;height:300px;display:flex;flex-direction:column;background:var(--card,#141414);color:var(--ink,#f4f4f4);border:1px solid var(--hairline,#2b2b2b);border-radius:var(--pi-radius,12px);overflow:hidden}
#pi-deploy-panel.expanded{position:fixed;inset:0;z-index:9998;pointer-events:none;width:auto}
#pi-deploy-panel.expanded .pi-dp-card{position:absolute;right:50%;bottom:50%;transform:translate(50%,50%);width:min(1120px,94vw);height:min(780px,90vh);pointer-events:auto;box-shadow:0 24px 80px rgba(0,0,0,.55)}
#pi-deploy-panel .pi-dp-hd{display:flex;align-items:center;gap:8px;padding:9px 11px;border-bottom:1px solid var(--hairline,#2b2b2b);background:var(--raised,#1d1d1d);cursor:pointer;user-select:none}
#pi-deploy-panel .pi-dp-dot{width:8px;height:8px;border-radius:50%;background:var(--pi-brand,var(--accent,#5ae6a0));flex:none}
#pi-deploy-panel .pi-dp-title{font-weight:600;font-size:13px}
#pi-deploy-panel .pi-dp-status{font-size:11px;padding:1px 8px;border-radius:999px;background:var(--pi-run-bg,#332a12);color:var(--pi-run-fg,#e5bb55);white-space:nowrap}
#pi-deploy-panel .pi-dp-status.ok{background:var(--pi-ok-bg,#16321f);color:var(--pi-ok-fg,#5bd98a)}
#pi-deploy-panel .pi-dp-status.err{background:rgba(255,107,107,.14);color:var(--danger,#ff6b6b)}
#pi-deploy-panel .pi-dp-spacer{flex:1}
#pi-deploy-panel .pi-dp-icon{width:26px;height:26px;display:grid;place-items:center;border-radius:6px;background:transparent;color:var(--muted,#8a8a8a);font-size:14px;cursor:pointer}
#pi-deploy-panel .pi-dp-icon:hover{background:var(--hairline,#2b2b2b);color:var(--ink,#f4f4f4)}
#pi-deploy-panel .pi-dp-body{flex:1;min-height:0;position:relative;background:var(--card,#141414)}
#pi-deploy-panel .pi-dp-body iframe{position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff}
#pi-deploy-panel .pi-dp-msg{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:18px;text-align:center;color:var(--muted,#8a8a8a)}
#pi-deploy-panel .pi-dp-spin{width:24px;height:24px;border:3px solid var(--hairline,#2b2b2b);border-top-color:var(--pi-brand,var(--accent,#5ae6a0));border-radius:50%;animation:pi-dp-spin .9s linear infinite}
@keyframes pi-dp-spin{to{transform:rotate(360deg)}}
#pi-deploy-panel .pi-dp-url{padding:6px 11px;border-top:1px solid var(--hairline,#2b2b2b);background:var(--raised,#1d1d1d);color:var(--muted,#8a8a8a);font:11px/1.4 ui-monospace,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`;
    document.head.appendChild(css);
  }
  function watch() {
    if (window.__piDeployWatch) return;
    window.__piDeployWatch = true;
    try {
      new MutationObserver(function () {
        var e = document.getElementById(id);
        if (e) return; // 仍在 DOM 中
        var st = window.__piDeployState;
        if (!st) return;
        // 面板被落库重渲染冲掉：用最后状态重建，挂到对话列表末尾
        try { window.__piDeployPanel(st.action, st.payload); } catch (err) {}
      }).observe(document.body, { childList: true, subtree: true });
    } catch (err) {}
  }
  if (!el) {
    ensureCss();
    el = document.createElement('div');
    el.id = id;
    el.innerHTML = ''
      + '<div class="pi-dp-scrim" data-act="collapse"></div>'
      + '<section class="pi-dp-card" role="dialog" aria-label="部署预览">'
      + '<header class="pi-dp-hd"><span class="pi-dp-dot"></span>'
      + '<span class="pi-dp-title">部署预览</span>'
      + '<span class="pi-dp-status" data-role="status">准备中</span>'
      + '<span class="pi-dp-spacer"></span>'
      + '<button type="button" class="pi-dp-icon" data-act="toggle" title="放大 / 还原">⤢</button>'
      + '<button type="button" class="pi-dp-icon" data-act="close" title="关闭">✕</button></header>'
      + '<div class="pi-dp-body" data-role="body"></div>'
      + '<footer class="pi-dp-url" data-role="url">等待部署…</footer></section>';
    mountTarget().appendChild(el);
    watch();
    function setExpanded(on) {
      el.classList.toggle('expanded', on);
      var btn = el.querySelector('[data-act="toggle"]');
      if (btn) btn.textContent = on ? '⤡' : '⤢';
    }
    el.addEventListener('click', function (e) {
      var t = e.target;
      var actEl = t && t.closest ? t.closest('[data-act]') : null;
      var a = actEl && actEl.getAttribute('data-act');
      if (a === 'close') { window.__piDeployPanel('close'); return; }
      if (a === 'collapse') { setExpanded(false); return; }
      if (a === 'toggle' || (t && t.closest && t.closest('.pi-dp-hd'))) {
        setExpanded(!el.classList.contains('expanded'));
      }
    });
  }
  // 若节点存在却不在文档里（刚被重建前的旧引用），重新挂载
  if (el && !document.contains(el)) mountTarget().appendChild(el);
  el.hidden = false;
  var body = el.querySelector('[data-role="body"]');
  var status = el.querySelector('[data-role="status"]');
  var foot = el.querySelector('[data-role="url"]');
  if (action === 'open') {
    el.classList.remove('expanded');
    var tgl = el.querySelector('[data-act="toggle"]'); if (tgl) tgl.textContent = '⤢';
    status.className = 'pi-dp-status'; status.textContent = '部署中';
    body.innerHTML = '<div class="pi-dp-msg"><div class="pi-dp-spin"></div><div>正在挂载项目并启动开发服务器…</div></div>';
    foot.textContent = '等待 dev server 就绪…';
    el.setAttribute('data-url', '');
  } else if (action === 'ready') {
    var url = String((payload && payload.url) || '');
    var port = payload && payload.port;
    status.className = 'pi-dp-status ok';
    status.textContent = '已部署' + (port ? ' · :' + port : '');
    body.innerHTML = '<iframe title="部署预览" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" src="' + url + '"></iframe>';
    foot.textContent = url;
    el.setAttribute('data-url', url);
  } else if (action === 'error') {
    status.className = 'pi-dp-status err'; status.textContent = '部署失败';
    var msg = String(payload || '').replace(/</g, '&lt;');
    body.innerHTML = '<div class="pi-dp-msg"><div style="color:var(--danger,#ff6b6b);font-weight:600">部署失败</div><div style="max-width:90%;word-break:break-word">' + msg + '</div></div>';
    foot.textContent = '请检查项目结构与依赖后重试';
  }
};
// [优化 3/4·skills] 浏览器运行时引导 + 内置技能精简
// 原项目在每个 Anthropic 官方 skill 的正文前散落注入一段「运行环境提示」（且只有
// 18 处，覆盖不全），正文里仍满是 bash / python xxx.py / npm install / pandoc 等
// 本环境根本无法执行的命令；同时把 21 个与浏览器沙箱无关、默认关闭的技能常驻
// 内存并列进 <available_skills>，干扰模型选路。
// 现在收敛为一份统一的环境转译前缀 + 两个运行时技能 + 4 个真正有用的文档技能。

var __PI_ENV_GUIDE = `【运行环境适配 · 必读】本智能体运行在浏览器沙箱里：没有真实的 Bash / sh / node / npm / curl / wget / python 可执行文件，没有系统 PATH、进程与端口。下面任何文档里出现的命令行步骤都必须按此表转译，禁止原样执行或假装执行：
- bash / sh / zsh / 终端 / "run this command" → 拆解意图，改用下列 Python(JS) 或文件工具
- python xxx.py、python3 -c、pip install → shell({language:'python', code:'...'})；依赖用 import micropip; await micropip.install('包名')
- cat / head / tail / echo / ls / cp / mv / mkdir / rm → read / write / edit / list 工具，或 Pyodide 的 open()、pathlib、os
- grep / sed / awk / find / rg → grep / find 工具，或 Python 正则与 pathlib
- node / npm / npx / npm install / require('第三方包') / vite / webpack → 加载 skill「webcontainer-runtime」查看 /container 页面功能说明；但 __piContainerRun 是页面宿主函数、工具集里没有，模型无法调用，只能用 shell(python/javascript) 写等价的纯计算，或如实告知需用户在页面手动运行
- curl / wget / requests 抓外部数据 → 直接调用 crawl 工具（宿主侧同源 /api/proxy 代取，内置 https 白名单与 SSRF 防护）；按工具返回的真实状态改 urls/depth/selector 重试，不要写 fetch(...) 试探或让用户粘贴内容
- pandoc / libreoffice / soffice → Pyodide 的 python-docx / openpyxl / python-pptx / pypdf，或纯 Python 库
- unzip / zip / tar → Pyodide 的 zipfile / tarfile
所有产物一律写入 /workspace/**，open() 使用绝对路径。转译后仍无法在浏览器完成的步骤，如实说明并给出等效的手动流程，不要伪造运行结果。
【硬边界·别绕死路】工具集只有 read/write/edit/list/delete/preview/skill/shell/grep/find/extract/deploy，没有 fetch / browse / http 等工具；运行/部署/预览 Node 项目请调用 deploy 工具（宿主侧 WebContainer 桥），不要在 shell 里试探 window；window.*、parent.*、fetch(...)、XMLHttpRequest 在 shell 沙箱里都不可用（静态预检会拦截）。遇到网络抓取、真实 Node 工程等确实做不到的需求，直接如实说明并给出替代方案，不要反复试探、不要输出无法执行的代码、不要伪造运行结果。`;

var __PI_SKILL_BROWSER_RUNTIME = {
  id: "browser-runtime",
  name: "browser-runtime",
  description:
    "把 shell / bash / command 类意图转译为浏览器内的 Pyodide(Python) 或 WebContainer(Node.js) 执行路径。凡涉及执行系统命令、跑 .py/.js 脚本、调用 CLI、安装依赖、批量读写与解析文件、压缩解压，或文档里出现命令行步骤时，先加载本 skill。",
  enabled: true,
  path: "/skills/browser-runtime/SKILL.md",
  content: `# browser-runtime · 命令意图转译（Pyodide / WebContainer）

## 何时加载
出现以下任一情况，先按 <available_skills> 中的确切名称调用 skill 工具加载本指令：
- 任务描述里出现 shell、bash、sh、命令行、终端、command、执行脚本、跑一下
- 需要运行 .py / .js 脚本、CLI 工具，或文档给出 "python script.py"、"npm install" 等命令
- 批量文件读写、格式转换、压缩解压、正则替换、数据清洗
- shell 静态预检把代码拦下（require、import、process、DOM、npm 包）

## 能力对照（记住这张表，不要再写系统命令）
  shell({language:'python', code:'...'})  → Pyodide，真实 Python，open() 读写 /workspace/**
  shell({language:'javascript', code:'...'}) → 浏览器 Web Worker，标准 JS + 全局 fs(有限)
  read / write / edit / list / grep / find → 虚拟工作区文件工具，最优先，零执行成本
  extract → 解析用户上传的 docx / xlsx / pptx / 图像 / 文本附件
  /container 页面（用户手动打开）→ WebContainer 内的 Node.js；模型无对应工具，不能调用（见 webcontainer-runtime）

## 标准转译
1) 原意图：python3 analyze.py > out.txt
   等价： extract/read 拿到数据后，shell({language:'python', code:'...'}) 里用 open('/workspace/out.txt','w') 直接写结果；不要重定向符号。
2) 原意图：pip install openpyxl && python build.py
   等价： 在 python code 里写 import micropip; await micropip.install('openpyxl')，随后 import openpyxl 并继续处理（Pyodide 内置常用库已自动加载）。
3) 原意图：cat a.csv | head -20 / grep 'ERR' / sed 's/x/y/'
   等价： read 读全文，或 python 的 csv / re / pathlib；grep 工具支持正则并输出 路径:行号。
4) 原意图：unzip data.zip -d out/ && python parse.py
   等价： python 的 zipfile.ZipFile('/workspace/data.zip').extractall('/workspace/out')，再继续解析；产物写 /workspace/**。
5) 原意图：pandoc a.md -o a.docx / libreoffice --headless --convert-to pdf
   等价： python-docx 写 docx、pypdf/reportlab 写 pdf；或直接生成 HTML 用 preview 展示。
6) 原意图：node app.js / npm install / npx vite build
   等价： 模型工具集里没有 WebContainer 工具，无法真实运行 Node 工程。加载 skill「webcontainer-runtime」仅用于了解 /container 页面功能；请如实告知用户：可在页面手动打开 /container 运行，或用 shell(python/javascript) 完成等价的纯计算部分。禁止写 __piContainerRun(...) 或 window.*。

## 硬边界
- language='javascript' 的 Worker 没有 require / module / exports / process / Buffer / DOM / npm 包 / 网络，写这些会被静态预检拦下；需要第三方库一律改用 python。
- 不要在 shell 代码里写 fetch(...) / window.* / parent.* / XMLHttpRequest：Worker 与 Pyodide 均无网络，静态预检也会拦截；抓外部数据没有可执行工具，请如实说明。
- WebContainer 需要 COOP/COEP 跨源隔离且 boot 只能一次；能力检测失败时退回 Pyodide，并在最终回答里写明降级原因。
- 不要输出无法执行的命令行，也不要声称"已运行"某条 bash 命令；只报告本环境真实工具返回的结果。
`,
};

// [skills v2] 三层渐进式披露：技能源改由 registry.json + 运行时提供
// L1 frontmatter 常驻 / L2 SKILL.md 命中加载 / L3 resources 按需读取
function Us() {
  return __PI_V2.getSkillsV2(__PI_SKILL_REGISTRY, [], { mergeLegacy: false });
}
const __piPreviewShim = `<script>(function(){try{var m={},s={getItem:function(k){return Object.prototype.hasOwnProperty.call(m,k)?m[k]:null},setItem:function(k,v){m[k]=String(v)},removeItem:function(k){delete m[k]},clear:function(){m={}},key:function(i){return Object.keys(m)[i]||null},get length(){return Object.keys(m).length}};Object.defineProperty(window,'localStorage',{configurable:true,get:function(){return s}}),Object.defineProperty(window,'sessionStorage',{configurable:true,get:function(){return s}})}catch(e){}})();<\/script>`;
function lp(t) {
  return __PI_PS.renderL1Index(t);
}
function Wa() {
  return [
    {
      id: "coder",
      name: "构建",
      prompt: "你是编码智能体。主动用工具完成任务，生成真实文件而不是只解释方案。",
      allowedTools: ap,
    },
    {
      id: "plan",
      name: "规划",
      prompt: "仅研究和制定方案，不修改或删除任何文件。不宣称已经构建。",
      allowedTools: ["read", "list", "grep", "find", "skill", "extract"],
    },
    {
      id: "writer",
      name: "写作",
      prompt: "重视真实叙事、具体细节和自然表达。创作文本并存入工作区文件。",
      allowedTools: ["read", "write", "edit", "list", "grep", "find", "skill", "extract"],
    },
    { id: "chat", name: "对话", prompt: "简洁地回应用户，没有文件工具。", allowedTools: [] },
  ];
}
function Ha() {
  return [
    {
      id: "safe-delete",
      name: "删除保护",
      enabled: !0,
      trusted: !0,
      kind: "before-tool",
      prompt: "工作区删除保护开启：delete 工具被阻止。",
      config: { denyTools: ["delete"] },
    },
    {
      id: "concise",
      name: "精简上下文",
      enabled: !0,
      trusted: !0,
      kind: "context",
      group: "context-budget",
      priority: 10,
      defaultOnV22: !0,
      prompt: "工具大输出被请求级截断，原会话保留。",
      config: { maxToolChars: 5e3 },
    },
    {
      id: "review",
      name: "交付自检",
      enabled: !0,
      trusted: !0,
      kind: "prompt",
      prompt:
        "生成产物后检查文件是否实际写入、路径是否正确、交互是否实现。报告已经验证和未验证的部分，不夸大结果。",
    },
    {
      id: "compact",
      name: "上下文压缩",
      enabled: !0,
      trusted: !0,
      kind: "prompt",
      origin: "builtin",
      prompt:
        "上下文压缩（compact）默认开启，参考 Claude Code 的 auto-compact：对话接近上下文上限时，把较早的轮次压缩成结构化摘要，保留用户目标、关键决策、文件路径、未完成任务与工具结果要点；压缩后从摘要继续，不重复已完成的工作，也不丢失正在进行的任务细节。用户手动触发压缩时同样按此结构输出摘要。",
    },
    {
      id: "long-task",
      name: "长程任务",
      enabled: !1,
      trusted: !1,
      kind: "context",
      group: "context-budget",
      priority: 90,
      trustLabel: "需显式信任",
      prompt: "长程任务模式：用 todo 工具维护分步清单并按进度推进；上下文接近上限时优先压缩为结构化摘要（目标/决策/路径/未完成项）；给出终答前核对清单与产物证据。",
      config: {},
    },
  ];
}

// ── v19: 扩展冲突消解（统一生效层，纯函数） ───────────────────────────────
// 规则（透明可解释、零扩展/单扩展逐字节等价）：
//   1) group 互斥：同一 group 内只保留 priority 最高的扩展，其余标记 suppressed；
//   2) prompt 语义去重：归一化后相同 prompt 只保留优先级最高（或最先）的一个；
//   3) 返回 active 顺序与输入一致（不重排），保证 sections/denyTools 输出稳定。
const __piLongTaskManifest = {
  id: "long-task", apiVersion: 1, enabled: true, trusted: true,
  state: { scope: "global", persist: false },
  hooks: [
    { point: "getSteeringMessages", use: "counter", priority: 1,
      when: { field: "state.round", op: "!=", value: 1 } },
    { point: "getSteeringMessages", use: "checklist-init", priority: 2,
      when: { field: "state.round", op: "!=", value: 1 },
      opts: { items: [{ role: "user",
        content: "<long_task_hint>长程任务已启用：先用 todo 工具列出分步清单，逐步推进；给出终答前核对清单与产物证据。</long_task_hint>",
        timestamp: 0 }] } },
    { point: "transformContext", use: "summarize", priority: 10,
      opts: { maxChars: 2000, injectTodo: true } },
    { point: "beforeToolCall", use: "step-gate", priority: 10,
      opts: { block: false } },
    { point: "finishTurn", use: "evidence-check", priority: 12,
      opts: { verify: true, maxRetries: 2, expectAny: ["/workspace/", "已写入"] } },
    { point: "finishTurn", use: "delivery-check", priority: 14,
      opts: { maxRetries: 1, requirePaths: ["/workspace/"], requirePreview: false } },
  ],
};
function __piResolveExts(list) {
  const arr = Array.isArray(list) ? list : [];
  const enabled = arr.filter((x) => x && x.enabled && x.trusted);
  if (enabled.length < 2) return { active: enabled, suppressed: [] };
  const prio = (x) => Number(x && x.priority) || 10;
  const activeSet = new Set(enabled);
  const suppressed = [];
  // 1) group 互斥
  const groups = new Map();
  for (const x of enabled) {
    const g = x.group;
    if (!g) continue;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(x);
  }
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const order = members.slice().sort((a, b) => prio(b) - prio(a));
    const winner = order[0];
    for (const x of order.slice(1)) {
      if (activeSet.has(x)) { activeSet.delete(x); suppressed.push({ id: x.id, name: x.name, reason: "同组互斥 → " + winner.name }); }
    }
  }
  // 2) prompt 语义去重（归一化：去空白/标点，小写）
  const norm = (s) => String(s || "").replace(/\s+/g, "").replace(/[，。、；：""''（）()《》<>\[\]【】,.!?;:'"()]/g, "").toLowerCase().slice(0, 160);
  const seen = new Map();
  for (const x of enabled) {
    if (!activeSet.has(x)) continue;
    const key = norm(x.prompt);
    if (!key) continue;
    if (seen.has(key)) {
      activeSet.delete(x);
      suppressed.push({ id: x.id, name: x.name, reason: "prompt 重复 → " + seen.get(key) });
    } else seen.set(key, x.name);
  }
  const active = enabled.filter((x) => activeSet.has(x));
  return { active: active, suppressed: suppressed };
}
// 供面板渲染读取「被抑制」清单（不落盘，仅当前会话内存）
function __piSuppressedExts() {
  try { return (__piResolveExts(w && Array.isArray(w.extensions) ? w.extensions : []).suppressed) || []; }
  catch (e) { return []; }
}
// UI 开关联动 HookBus 注册/启停 + todo 工具挂载
function __piSyncLongTask(ext) {
  try {
    if (!ext || ext.id !== "long-task" || typeof window === "undefined") return;
    const bus = window.__piHookBus;
    if (!bus) return;
    const listed = (typeof bus.list === "function" ? bus.list() : []);
    const exists = listed.some((x) => x && x.id === "long-task");
    if (ext.enabled && ext.trusted) {
      if (!exists) {
        const m = JSON.parse(JSON.stringify(__piLongTaskManifest));
        m.enabled = true; m.trusted = true;
        bus.register(m);
      } else {
        if (typeof bus.trust === "function") bus.trust("long-task");
        if (typeof bus.enable === "function") bus.enable("long-task", true);
      }
      if (typeof window.__piLongTaskAttach === "function") window.__piLongTaskAttach();
    } else if (exists && typeof bus.enable === "function") {
      bus.enable("long-task", false);
    }
  } catch (err) {}
}

// v15: compact 内置扩展默认开启，并接管「自动压缩上下文」开关。
// 老状态里还没有该扩展时按开启处理，避免迁移完成前丢失自动压缩能力。
function __piCompactExtEnabled() {
  try {
    if (typeof w === "undefined" || !w || !Array.isArray(w.extensions)) return !0;
    const x = w.extensions.find((e) => e && e.id === "compact");
    return x ? !!(x.enabled && x.trusted) : !0;
  } catch (err) {
    return !0;
  }
}
function cp() {
  return [
    {
      id: "page",
      name: "landing",
      content:
        "请为 {{input}} 制作一个精美、自适应的自包含 HTML 落地页（内联 CSS/JS、无外部依赖），写入 /workspace 下的文件并预览。",
    },
    {
      id: "story",
      name: "story",
      content:
        "请围绕 {{input}} 撰写一篇结构完整、有起承转合的中短篇作品，保存为 /workspace 下的 Markdown 文件。",
    },
  ];
}
function Ga(t, e = "custom") {
  const n = t.match(/^---\s*\n([\s\S]*?)\n---\s*\n/),
    s = (r) =>
      n?.[1]
        .match(new RegExp("^" + r + ":\\s*(.+)$", "m"))?.[1]
        .replace(/^['"]|['"]$/g, "")
        .trim(),
    i =
      s("name") ||
      e
        .replace(/\.[^.]+$/, "")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "-");
  if (!/^[a-z0-9_-]+$/.test(i)) throw new Error("Skill 名称只允许小写字母、数字、-、_");
  return {
    id: Fs(),
    name: i,
    description: s("description") || "导入的本地 skill",
    content: t.replace(/^---\s*\n[\s\S]*?\n---\s*\n/, ""),
    enabled: !0,
    disableModelInvocation: s("disable-model-invocation") === "true",
    path: `/skills/${i}/SKILL.md`,
  };
}
const dp = "pi-browser-agent",
  up = 5,
  rn = "kv",
  zs = "files",
  Ot = "vfiles",
  on = "sessions",
  jn = "providers",
  _t = "secrets",
  Fn = "modelStats",
  Un = "fileTasks",
  zo = "files-v2-migrated",
  qs = "bySession";
let ys = null;
const H = "__global__";
function lt(t) {
  return t === "/AGENTS.md" || /^\/skills\//.test(t);
}
function pp(t, e) {
  return lt(t) ? H : e;
}
const Ka = `# 会话工作区

这里是当前会话的独立文件空间。文件只属于本会话，切换或新建任务不会互相影响。
可用 read/write/edit/list/grep/find 工具操作。
`;
function __bs(t) {
  try {
    const b = document.getElementById("boot");
    if (b) {
      const l = b.lastElementChild;
      l && l.textContent !== t && (l.textContent = t);
    }
  } catch (e) {}
}
async function __many(t, e) {
  const s = await hp();
  return new Promise((i, r) => {
    const o = s.transaction(t, "readonly"),
      l = o.objectStore(t),
      a = [];
    e.forEach((c, d) => {
      const u = l.get(c);
      (u.onsuccess = () => {
        a[d] = u.result || null;
      }),
        (u.onerror = () => {
          a[d] = null;
        });
    }),
      (o.oncomplete = () => i(a)),
      (o.onerror = () => r(o.error)),
      (o.onabort = () => r(o.error || new Error("本地存储事务已取消")));
  });
}
function hp() {
  return (
    ys ||
    ((ys = new Promise((t, e) => {
      let n = !1,
        z = setTimeout(() => {
          n ||
            ((n = !0),
            (ys = null),
            e(new Error("本地数据库打开超时（8 秒）：可能有其他标签页占用，或浏览器存储被限制")));
        }, 8e3);
      const s = indexedDB.open(dp, up);
      (s.onupgradeneeded = () => {
        const o = s.result;
        o.objectStoreNames.contains(rn) || o.createObjectStore(rn),
          o.objectStoreNames.contains(zs) || o.createObjectStore(zs, { keyPath: "path" }),
          o.objectStoreNames.contains(Ot) ||
            o
              .createObjectStore(Ot, { keyPath: ["sessionId", "path"] })
              .createIndex(qs, "sessionId", { unique: !1 }),
          o.objectStoreNames.contains(on) || o.createObjectStore(on, { keyPath: "id" }),
          o.objectStoreNames.contains(jn) || o.createObjectStore(jn, { keyPath: "id" }),
          o.objectStoreNames.contains(_t) || o.createObjectStore(_t, { keyPath: "id" }),
          o.objectStoreNames.contains(Fn) ||
            o.createObjectStore(Fn, { keyPath: ["providerId", "modelId"] }),
          o.objectStoreNames.contains(Un) ||
            o
              .createObjectStore(Un, { keyPath: "file_id" })
              .createIndex(qs, "sessionId", { unique: !1 });
      }),
        (s.onsuccess = () => {
          n || ((n = !0), clearTimeout(z), t(s.result));
        }),
        (s.onerror = () => {
          n || ((n = !0), clearTimeout(z), (ys = null), e(s.error));
        }),
        (s.onblocked = () => {
          n ||
            ((n = !0),
            clearTimeout(z),
            (ys = null),
            e(new Error("本地数据库被其他标签页锁定：请关闭本站其他标签页后重试")));
        });
    })),
    ys)
  );
}
function W(t, e, n) {
  return hp().then(
    (s) =>
      new Promise((i, r) => {
        let a, o;
        const z = setTimeout(
          () => r(new Error("本地存储操作超过 20 秒未完成，请关闭其他标签页后刷新")),
          2e4,
        );
        try {
          o = s.transaction(t, e);
          const l = n(o.objectStore(t));
          l && typeof l.then == "function"
            ? l.then(
                (v) => {
                  a = v;
                },
                (x) => {
                  clearTimeout(z), r(x);
                },
              )
            : ((l.onsuccess = () => {
                a = l.result;
              }),
              (l.onerror = () => {
                clearTimeout(z), r(l.error);
              }));
        } catch (l) {
          return clearTimeout(z), r(l);
        }
        (o.oncomplete = () => {
          clearTimeout(z), i(a);
        }),
          (o.onabort = () => {
            clearTimeout(z), r(o.error || new Error("本地存储事务已取消"));
          }),
          (o.onerror = () => {
            clearTimeout(z), r(o.error);
          });
      }),
  );
}
function et(t = "id") {
  return `${t}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
function Dt() {
  const t = Date.now();
  return {
    id: et("s"),
    title: "新会话",
    created: t,
    updated: t,
    leafId: null,
    entries: [],
    mode: "coder",
    workspace: "/workspace",
  };
}
const an = new Map();
function fp(t) {
  return an.get(t) || "";
}
function mp(t) {
  return an.has(t);
}
async function Va(t, e, n = !0) {
  if (!e) {
    an.delete(t), await W(_t, "readwrite", (s) => s.delete(t));
    return;
  }
  an.set(t, e),
    n
      ? await W(_t, "readwrite", (s) => s.put({ id: t, key: e }))
      : await W(_t, "readwrite", (s) => s.delete(t));
}
async function gp(t) {
  an.delete(t), await W(_t, "readwrite", (e) => e.delete(t));
}
async function yp() {
  const t = (await W(_t, "readonly", (e) => e.getAll())) || [];
  for (const e of t) e?.id && typeof e.key == "string" && an.set(e.id, e.key);
}
async function De(t) {
  (t.updatedAt = Date.now()), await W(jn, "readwrite", (e) => e.put(structuredClone(t)));
}
async function wp(t) {
  await W(jn, "readwrite", (e) => e.delete(t));
}
async function Lt(t) {
  await W(Fn, "readwrite", (e) => e.put(structuredClone(t)));
}
async function Ya(t, e) {
  return W(Fn, "readonly", (n) => n.get([t, e]));
}
async function kr(t, e) {
  await W(Fn, "readwrite", (n) => n.delete([t, e]));
}
async function Ss(t) {
  await W(Un, "readwrite", (e) => e.put(structuredClone(t)));
}
async function Qs(t) {
  return (await W(Un, "readonly", (e) => e.index(qs).getAll(t))) || [];
}
async function Ja(t) {
  await W(Un, "readwrite", (e) => e.delete(t));
}
async function bp(t) {
  const e = await Qs(t);
  await Promise.all(e.map((n) => Ja(n.file_id)));
}
function Qa(t) {
  const e = "p_default",
    n = "k_default",
    s =
      t.format === "azure"
        ? { kind: "azure", azureVersion: t.azureVersion || "2024-10-21" }
        : t.format === "anthropic"
          ? { kind: "anthropic", version: "2023-06-01" }
          : { kind: t.format },
    i = (a) => t.probes?.[`${t.format}|${t.baseUrl}|${a}`],
    r = (t.models?.length ? t.models : t.model ? [t.model] : []).map((a) => {
      const c = Js(a);
      (c.limits.contextWindow = t.contextWindow || 65536),
        (c.limits.maxOutput = t.maxTokens || 8192),
        (c.limits.source = "manual"),
        (c.limits.confidence = 2);
      const d = i(a);
      return (
        d?.support === "native"
          ? (c.caps.tools = "native")
          : d?.support === "prompt" && (c.caps.tools = "prompt"),
        c
      );
    }),
    o = {
      id: e,
      name: "默认供应商",
      enabled: !0,
      keyRef: n,
      limits: {},
      models: r,
      format: s,
      baseUrl: t.baseUrl || "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    },
    l = Object.entries(t.probes || {})
      .map(([a, c]) => {
        const d = a.split("|")[2];
        return {
          providerId: e,
          modelId: d,
          source: "probed",
          confidence: c.support === "native" ? 2 : 1,
          detail: `tools: ${c.support} · ${c.detail}`,
        };
      })
      .filter((a) => a.modelId);
  return { provider: o, stats: l };
}
function Xs(t = "新供应商") {
  const e = Date.now();
  return {
    id: et("p"),
    name: t,
    enabled: !0,
    keyRef: et("k"),
    limits: {},
    models: [],
    format: { kind: "openai" },
    baseUrl: "",
    createdAt: e,
    updatedAt: e,
  };
}
function ji() {
  const t = Dt(),
    e = Xs("默认供应商");
  return {
    providers: [e],
    activeProviderId: e.id,
    activeModelId: "",
    prefs: { ...br },
    config: { ...Ba },
    sessions: [t],
    activeSessionId: t.id,
    skills: Us(),
    modes: Wa(),
    extensions: Ha(),
    theme: "dark",
    autoCompact: !0,
  };
}
function ae(t) {
  return t.providers.find((e) => e.id === t.activeProviderId) || t.providers[0];
}
function kp(t) {
  return ae(t)?.models.find((e) => e.id === t.activeModelId);
}
function xp(t) {
  const e = ae(t),
    n = e?.models.find((s) => s.id === t.activeModelId);
  return {
    format: za(e?.format),
    baseUrl: e?.baseUrl || "",
    apiKey: e ? fp(e.keyRef) : "",
    providerId: e?.id || "",
    rpm: { provider: e?.limits.rpm, model: n?.rpm },
    model: n?.id || "",
    tools: "prompt",
    toolPreference: t.prefs.toolPreference,
    streamMode: t.prefs.streamMode,
    contextWindow: n?.limits.contextWindow || 65536,
    maxTokens: n?.limits.maxOutput || 8192,
    temperature: t.prefs.temperature,
    azureVersion: e?.format.kind === "azure" ? e.format.azureVersion : "",
    rememberKey: t.prefs.rememberKey,
  };
}
function zn(t) {
  return (t.config = xp(t)), t.config;
}
async function vp() {
  try {
    const t = await W(rn, "readonly", (r) => r.get("app"));
    await yp();
    let e = (await W(jn, "readonly", (r) => r.getAll())) || [];
    if (!t) {
      const r = ji();
      return await De(r.providers[0]), await nr(r), await pt(r.sessions[0]), await Xa(), r;
    }
    if (!e.length && t.config) {
      const { provider: r, stats: o } = Qa(t.config);
      await De(r),
        t.config.rememberKey && t.config.apiKey && (await Va(r.keyRef, t.config.apiKey, !0));
      for (const l of o) await Lt(l);
      e = [r];
    }
    const n = { ...ji(), ...t, config: { ...Ba } };
    (n.prefs = { ...br, ...(t.prefs || {}) }), (n.skills = t.skills?.length ? t.skills : Us());
    const s = ["landing", "novel", "snake", "debug"];
    n.skills = n.skills.filter((r) => r.remote || !s.includes(r.id));
    // [skills] 清除定位重复的旧内置技能：老版本 IndexedDB 里的技能 id 是 docx / pdf
    // 这类短名，只按 anthropic- 前缀过滤会漏掉，Find Skill 弹窗仍会显示重复项。
    // 这里按 id / name 黑名单统一清理（含合并进 file-processing 的 5 个 file-* 附件技能），
    // 用户自建 / 远程技能完全不动。
    const __builtin = Us();
    const __dupNames = new Set([
      "landing", "novel", "snake", "debug",
      "docx", "xlsx", "pptx", "pdf", "skill-creator",
      "academy-guide", "algorithmic-art", "brand-guidelines", "canvas-design",
      "discernment-nudge", "doc-coauthoring", "frontend-design", "internal-comms",
      "mcp-builder", "slack-gif-creator", "theme-factory",
      "web-artifacts-builder", "webapp-testing",
      "file-docx", "file-xlsx", "file-pptx", "file-text", "file-image",
    ]);
    n.skills = n.skills.filter(
      (o) =>
        o.remote ||
        (!/^anthropic-/.test(String(o.id || "")) &&
          !__dupNames.has(String(o.id || "")) &&
          !__dupNames.has(String(o.name || ""))),
    );
    // 内置技能按 id 刷新到最新版本（老用户 IndexedDB 里的旧摘要会被替换），仅保留用户开关
    for (const r of __builtin) {
      const __i = n.skills.findIndex((o) => !o.remote && o.id === r.id);
      __i < 0 ? n.skills.push(r) : (n.skills[__i] = { ...r, enabled: n.skills[__i].enabled });
    }
    // 内置模式白名单随版本演进：老用户 IndexedDB 里的 modes 是旧快照
    // （v14 之前的 ap 不含 crawl），直接沿用会让新工具被 rg() 过滤掉，
    // 而内置 skills 每次刷新到最新，就会出现「文档说有 crawl、工具集里没有」。
    // 这里按内置 id 把新增工具补进 allowedTools（并集，不动用户删改与自定义模式）。
    (n.modes = t.modes?.length
      ? ((__bm) => t.modes.map((m) => {
          const b = __bm.find((x) => x.id === m.id);
          if (!b) return m;
          const a = Array.isArray(m.allowedTools) ? m.allowedTools.slice() : [];
          for (const __na of b.allowedTools) if (a.indexOf(__na) < 0) a.push(__na);
          return { ...m, allowedTools: a };
        }))(Wa())
      : Wa()),
      // v15：内置扩展随版本演进，老用户 IndexedDB 里的快照没有新增的 compact。
      // 只补缺失的内置 id，不覆盖用户改过的 enabled/trusted，也不动自定义扩展。
      // v21: 补齐所有随版本演进新增的内置 id（compact + long-task），
      // 只补缺失项，不覆盖用户改过的 enabled/trusted，也不动自定义扩展。
      (n.extensions = (() => {
        const V21_BUILTIN = ["compact", "long-task"];
        const cur = t.extensions?.length ? t.extensions : Ha();
        const have = new Set(cur.filter((x) => x && x.id).map((x) => x.id));
        const missing = Ha().filter((x) => V21_BUILTIN.indexOf(x.id) >= 0 && !have.has(x.id));
        const merged = missing.length ? cur.concat(missing) : cur;
        // v22：concise 默认由关改为开。只对从未迁移过（无 defaultOnV22 标记）的
        // 内置 concise 做一次性升级；用户之后手动关闭因标记已存在，不会被再次覆盖。
        const V22_DEFAULT_ON = ["concise"];
        return merged.map((x) =>
          x && V22_DEFAULT_ON.indexOf(x.id) >= 0 && !x.defaultOnV22
            ? { ...x, enabled: !0, trusted: !0, defaultOnV22: !0 }
            : x,
        );
      })()),
      (n.providers = e.length ? e : [Xs("默认供应商")]),
      n.providers.some((r) => r.id === n.activeProviderId) ||
        (n.activeProviderId = n.providers[0].id),
      ae(n).models.some((r) => r.id === n.activeModelId) ||
        (n.activeModelId = ae(n).models[0]?.id || "");
    let i;
    if (Array.isArray(t.sessions) && t.sessions.length) {
      i = t.sessions;
      for (const r of i) await pt(r);
      await nr(n);
    } else i = (await W(on, "readonly", (r) => r.getAll())) || [];
    // [skills] 迁移结果写回存储层：老用户数据里的重复技能与旧摘要会被真正清掉，
    // 而不是只停留在本次会话的内存里。写回失败不影响启动。
    try {
      await nr(n);
    } catch (e) {
      console.warn("skills migrate persist skipped", e);
    }
    return (
      (n.sessions = i.length ? i : [Dt()]),
      n.sessions.some((r) => r.id === n.activeSessionId) || (n.activeSessionId = n.sessions[0].id),
      zn(n),
      n
    );
  } catch (t) {
    console.warn("loadApp fallback", t);
    const e = ji();
    return zn(e), e;
  }
}
async function nr(t) {
  const e = structuredClone(t),
    { sessions: n, config: s, providers: i, ...r } = e;
  await W(rn, "readwrite", (o) => o.put(r, "app"));
}
async function pt(t) {
  await W(on, "readwrite", (e) => e.put(structuredClone(t)));
}
async function Tp(t) {
  await W(on, "readwrite", (e) => e.delete(t));
}
async function Sp() {
  await W(on, "readwrite", (t) => t.clear());
}
async function Ap(t) {
  if (await W(rn, "readonly", (s) => s.get(zo))) return 0;
  const n = (await W(zs, "readonly", (s) => s.getAll())) || [];
  for (const s of n) await ne(pp(s.path, t), s);
  return (
    n.length && (await W(zs, "readwrite", (s) => s.clear())),
    await W(rn, "readwrite", (s) => s.put(Date.now(), zo)),
    n.length
  );
}
let qo = !1;
async function Xa() {
  if (qo) return;
  qo = !0;
  // [skills v2] 把 SKILL.md + 全部 L3 资源写入 /skills/** 共享只读区，
  // read / grep / list / shell 即可按需取用，无需新增工具或静态资源。
  const DEL = __PI_V2.obsoletePaths();
  const SK = __PI_V2.seedSkillFiles(Us());
  const ALL = [...new Set(["/AGENTS.md", ...DEL, ...SK.map((v) => v.path)])];
  const V = await __many(Ot, ALL.map((k) => [H, k]));
  const M = new Map();
  ALL.forEach((k, i) => M.set(k, V[i]));
  const WR = [];
  const ag = M.get("/AGENTS.md");
  (!ag || ag.content !== Uo) &&
    WR.push({ path: "/AGENTS.md", content: Uo, updated: Date.now(), mime: "text/markdown", sessionId: H });
  for (const f of SK) {
    const cur = M.get(f.path);
    (!cur || cur.content !== f.content) && WR.push({ ...f, sessionId: H });
  }
  WR.length &&
    (await W(Ot, "readwrite", (s) => {
      for (const v of WR) s.put({ ...v, sessionId: H });
      return s.get([H, WR[WR.length - 1].path]);
    }));
  for (const k of DEL) M.get(k) && (await Mt(H, k));
}
async function te(t) {
  return ((await W(Ot, "readonly", (n) => n.index(qs).getAll(t))) || []).sort((n, s) =>
    n.path.localeCompare(s.path),
  );
}
async function Ip() {
  return ((await W(Ot, "readonly", (e) => e.getAll())) || []).sort(
    (e, n) =>
      String(e.sessionId).localeCompare(String(n.sessionId)) || e.path.localeCompare(n.path),
  );
}
async function re(t, e) {
  return W(Ot, "readonly", (n) => n.get([t, e]));
}
async function ne(t, e) {
  await W(Ot, "readwrite", (n) => n.put({ ...e, sessionId: t }));
}
async function Mt(t, e) {
  await W(Ot, "readwrite", (n) => n.delete([t, e]));
}
async function _p(t, e) {
  const n = await re(t, e);
  return n ? n.content : null;
}
async function Ep(t, e) {
  const n = await te(t);
  return n.length ? (await Promise.all(n.map((s) => ne(e, s))), n.length) : 0;
}
async function Cp(t) {
  const e = await te(t);
  return await Promise.all(e.map((n) => Mt(t, n.path))), e.length;
}
function Bo(t, e) {
  const n = e.startsWith("/") ? e : `${t.replace(/\/$/, "")}/${e}`,
    s = [];
  for (const i of n.split("/")) !i || i === "." || (i === ".." ? s.pop() : s.push(i));
  return "/" + s.join("/");
}
class Wo {
  incoming = [];
  outgoing = [];
  get length() {
    return this.incoming.length + this.outgoing.length;
  }
  enqueue(e) {
    this.incoming.push(e);
  }
  dequeue() {
    if (this.outgoing.length === 0)
      for (; this.incoming.length > 0; ) this.outgoing.push(this.incoming.pop());
    return this.outgoing.pop();
  }
}
class Pp {
  queue = new Wo();
  waiting = new Wo();
  done = !1;
  finalResultPromise;
  resolveFinalResult;
  isComplete;
  extractResult;
  constructor(e, n) {
    (this.isComplete = e),
      (this.extractResult = n),
      (this.finalResultPromise = new Promise((s) => {
        this.resolveFinalResult = s;
      }));
  }
  push(e) {
    if (this.done) return;
    this.isComplete(e) && ((this.done = !0), this.resolveFinalResult(this.extractResult(e)));
    const n = this.waiting.dequeue();
    n ? n({ value: e, done: !1 }) : this.queue.enqueue(e);
  }
  end(e) {
    for (this.done = !0, e !== void 0 && this.resolveFinalResult(e); this.waiting.length > 0; )
      this.waiting.dequeue()({ value: void 0, done: !0 });
  }
  async *[Symbol.asyncIterator]() {
    for (;;)
      if (this.queue.length > 0) yield this.queue.dequeue();
      else {
        if (this.done) return;
        {
          const e = await new Promise((n) => this.waiting.enqueue(n));
          if (e.done) return;
          yield e.value;
        }
      }
  }
  result() {
    return this.finalResultPromise;
  }
}
class Rp extends Pp {
  #t = Date.now();
  #n = performance.now();
  constructor() {
    super(
      (e) => e.type === "done" || e.type === "error",
      (e) => {
        if (e.type === "done") return e.message;
        if (e.type === "error") return e.error;
        throw new Error("Unexpected event type for final result");
      },
    );
  }
  push(e) {
    e.type === "done" ? this.#e(e.message) : e.type === "error" && this.#e(e.error), super.push(e);
  }
  end(e) {
    e !== void 0 && this.#e(e), super.end(e);
  }
  #e(e) {
    this.done ||
      e.durationMs !== void 0 ||
      e.timestamp < this.#t ||
      (e.durationMs = Math.max(0, Math.round(performance.now() - this.#n)));
  }
}
function xr() {
  return new Rp();
}
function Za(
  t,
  e = `
`,
) {
  return typeof t == "string"
    ? t
    : t
        .filter((n) => n.type === "text")
        .map((n) => n.text)
        .join(e);
}
function $p(t) {
  const e = [Za(t.content)];
  for (const n of Object.values(t.sections ?? {})) n !== null && e.push(n);
  // v14.7：Gi() 的 sections 是构造时刻的快照，会话中途用 extension 工具
  // 新建的 prompt 扩展不会自动出现。这里每次展开都重读 w.extensions，
  // 让「创建即载入运行」以及 enable/disable 在下一轮请求立即生效。
  try {
    if (typeof w !== "undefined" && w && Array.isArray(w.extensions)) {
      for (const x of __piResolveExts(w.extensions).active) {
        if (x.origin === "agent" &&
            (x.kind === "prompt" || !x.kind) && typeof x.prompt === "string") {
          const seg = "<ext_" + x.id + ">\n" + x.prompt + "\n</ext_" + x.id + ">";
          if (!e.some((v) => typeof v === "string" &&
              (v.indexOf(seg) >= 0 || v.indexOf(x.prompt) >= 0))) e.push(seg);
        }
      }
    }
  } catch (err) {}
  return e.filter((n) => n.length > 0).join(`

`);
}
const Op = { name: "pi", url: "https://pi.dev", categories: ["cli-agent"] };
function Lp(...t) {
  let e;
  for (const n of t)
    n &&
      ((e = { ...e }),
      n.userAgent !== void 0 && (e.userAgent = n.userAgent),
      n.attribution !== void 0 && (e.attribution = n.attribution),
      n.version !== void 0 && (e.version = n.version));
  return e;
}
function el(t, e) {
  const n = t !== void 0 && t.length > 0,
    s = e !== void 0 && e.length > 0;
  if (!(!n && !s))
    return { role: "system", content: t ?? "", ...(s ? { toolsAdded: e } : {}), timestamp: 0 };
}
function Mp(t) {
  const e = el(t.systemPrompt, t.tools);
  return { messages: e ? [e, ...t.messages] : t.messages };
}
function tl(t) {
  return t.role === "system";
}
function nl(t) {
  const e = new Map();
  for (const n of t)
    if (tl(n)) {
      for (const s of n.toolsRemoved ?? []) e.delete(s.name);
      for (const s of n.toolsAdded ?? []) e.set(s.name, s);
    }
  return [...e.values()];
}
function Zs(t) {
  const e = [],
    n = new Map();
  let s;
  for (const r of t) {
    if (!tl(r)) continue;
    s ??= r.timestamp;
    const o = Za(r.content);
    o.length > 0 && e.push(o);
    for (const [l, a] of Object.entries(r.sections ?? {})) a === null ? n.delete(l) : n.set(l, a);
  }
  const i = nl(t);
  if (!(s === void 0 && i.length === 0))
    return {
      role: "system",
      content: e.join(`

`),
      ...(n.size > 0 ? { sections: Object.fromEntries(n) } : {}),
      ...(i.length > 0 ? { toolsAdded: i } : {}),
      timestamp: s ?? 0,
    };
}
function Np(t) {
  const e = Zs(t);
  return e ? $p(e) : "";
}
function Dp(t) {
  const e = Zs(t.messages),
    n = t.messages.filter((s) => s.role !== "system");
  return { messages: e ? [e, ...n] : n };
}
function ln(t) {
  return {
    name: t.name,
    description: t.description,
    parameters: JSON.parse(JSON.stringify(t.parameters)),
    ...(t.constrainedSampling === void 0 ? {} : { constrainedSampling: t.constrainedSampling }),
  };
}
function Ho(t, e) {
  return JSON.stringify(ln(t)) === JSON.stringify(ln(e));
}
function jp(t, e) {
  const n = new Map(t.map((i) => [i.name, i])),
    s = new Map(e.map((i) => [i.name, i]));
  return {
    toolsAdded: e
      .filter((i) => {
        const r = n.get(i.name);
        return r === void 0 || !Ho(r, i);
      })
      .map(ln),
    toolsRemoved: t
      .filter((i) => {
        const r = s.get(i.name);
        return r === void 0 || !Ho(i, r);
      })
      .map((i) => ({ name: i.name })),
  };
}
const Fp = [
    /prompt (?:is )?too long/i,
    /prompt exceeds max length/i,
    /request_too_large/i,
    /input is too long for requested model/i,
    /exceeds the context window/i,
    /exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
    /context window exceeded/i,
    /input token count.*exceeds the maximum/i,
    /maximum prompt length is \d+/i,
    /reduce the length of the messages/i,
    /maximum context length is \d+ tokens/i,
    /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
    /input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i,
    /exceeds the limit of \d+/i,
    /exceeds the available context size/i,
    /greater than the context length/i,
    /context window exceeds limit/i,
    /exceeded model token limit/i,
    /too large for model with \d+ maximum context length/i,
    /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
    /model_context_window_exceeded/i,
    /prompt too long; exceeded (?:max )?context length/i,
    /range of input length should be/i,
    /context[_ ]length[_ ]exceeded/i,
    /too many tokens/i,
    /token limit exceeded/i,
    /^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i,
  ],
  Up = /^4(?:00|13)\s*(?:status code)?\s*\(no body\)/i,
  zp = [/^(Throttling error|Service unavailable):/i, /rate limit/i, /too many requests/i];
function qp(t, e) {
  return !!(
    (t.stopReason === "error" &&
      t.errorMessage &&
      !zp.some((s) => s.test(t.errorMessage)) &&
      (Fp.some((s) => s.test(t.errorMessage)) ||
        (t.provider === "cerebras" && Up.test(t.errorMessage)))) ||
    (e && t.stopReason === "stop" && t.usage.input + t.usage.cacheRead > e) ||
    (e &&
      t.stopReason === "length" &&
      t.usage.output === 0 &&
      t.usage.input + t.usage.cacheRead >= e * 0.99)
  );
}
const Xt = () => !0,
  vr = () => !1,
  sl = (t) => typeof t == "string",
  il = (t) => Number.isFinite(t),
  rl = (t) => Number.isInteger(t),
  ol = (t) => typeof t == "boolean",
  al = (t) => t === null,
  ll = (t) => Array.isArray(t),
  Bp = (t) => t instanceof Uint8Array,
  Wp = (t) => typeof t == "bigint",
  Hp = (t) => t === void 0,
  cl = (t) => xe(t);
function xe(t) {
  return typeof t == "object" && t !== null && !Array.isArray(t) && !(t instanceof Uint8Array);
}
const ei = new Map([
    ["string", sl],
    ["number", il],
    ["integer", rl],
    ["boolean", ol],
    ["null", al],
    ["array", ll],
    ["object", cl],
    ["bytes", Bp],
    ["bigint", Wp],
    ["undefined", Hp],
  ]),
  dl = new WeakMap([
    [sl, [1, void 0]],
    [il, [2, void 0]],
    [rl, [3, void 0]],
    [ol, [4, void 0]],
    [al, [5, void 0]],
    [Xt, [6, void 0]],
  ]);
function ul(t) {
  return dl.get(t);
}
function cn(t, e, n) {
  return dl.set(n, [t, e]), n;
}
class pl {
  min;
  max;
  xmin;
  xmax;
  constructor(e, n, s, i) {
    (this.min = e), (this.max = n), (this.xmin = s), (this.xmax = i);
  }
}
function Tr(t, e, n) {
  switch (t) {
    case 1:
      return typeof e == "string";
    case 2:
      return Number.isFinite(e);
    case 3:
      return Number.isInteger(e);
    case 4:
      return typeof e == "boolean";
    case 5:
      return e === null;
    case 7:
      return e === n;
    case 8: {
      const s = n;
      for (let i = 0; i < s.length; i++) if (s[i] === e) return !0;
      return !1;
    }
    case 9:
      return (Sr(e) & n) !== 0;
    case 10:
      return Number.isInteger(e) && Go(e, n);
    case 11:
      return Number.isFinite(e) && Go(e, n);
    case 12:
      return typeof e == "string" && As(e, n.min, n.max);
    case 13:
      return typeof e == "string" && n.test(e);
    default:
      return !0;
  }
}
function Go(t, e) {
  return t >= e.min && t <= e.max && t > e.xmin && t < e.xmax;
}
const ti = 0,
  Ko = 1,
  qn = 2,
  hl = 15,
  Bn = 16,
  fl = 32;
function ws(t) {
  switch (t.length) {
    case 0:
      return Xt;
    case 1:
      return t[0];
    case 2: {
      const [e, n] = t;
      return (s) => e(s) && n(s);
    }
    case 3: {
      const [e, n, s] = t;
      return (i) => e(i) && n(i) && s(i);
    }
    default:
      return (e) => {
        for (let n = 0; n < t.length; n++) if (!t[n](e)) return !1;
        return !0;
      };
  }
}
function Gp(t) {
  return (e) => t.check(e);
}
function Vo(t, e, n) {
  return (s) => {
    t.push(e);
    const i = n(s);
    return t.pop(), i;
  };
}
function Kp(t) {
  return t.length === 1 ? ((typeof t[0] == "string" ? ei.get(t[0]) : void 0) ?? vr) : gl(ml(t));
}
const Vp = new Map([
  ["string", 1],
  ["number", 2],
  ["integer", 4],
  ["boolean", 8],
  ["null", 16],
  ["array", 32],
  ["object", 64],
  ["bytes", 128],
  ["bigint", 256],
  ["undefined", 512],
]);
function ml(t) {
  let e = 0;
  for (const n of t) typeof n == "string" && (e |= Vp.get(n) ?? 0);
  return e;
}
function Sr(t) {
  switch (typeof t) {
    case "string":
      return 1;
    case "number":
      return Number.isInteger(t) ? 6 : Number.isFinite(t) ? 2 : 0;
    case "boolean":
      return 8;
    case "object":
      return t === null ? 16 : Array.isArray(t) ? 32 : t instanceof Uint8Array ? 128 : 64;
    case "bigint":
      return 256;
    case "undefined":
      return 512;
    default:
      return 0;
  }
}
function gl(t) {
  return cn(9, t, (e) => (Sr(e) & t) !== 0);
}
function Yp(t, e) {
  if (e.length === 0) return gl(t);
  const n = e.length === 1 ? e[0] : vl(e);
  return (s) => (Sr(s) & t) !== 0 || n(s);
}
function Jp(t, e) {
  return (n) => n instanceof Uint8Array && n.length >= t && n.length <= e;
}
function sr(t) {
  let e = 0;
  for (let n = 0; n < t.length; n++, e++) {
    const s = t.charCodeAt(n);
    if (s >= 55296 && s <= 56319 && n + 1 < t.length) {
      const i = t.charCodeAt(n + 1);
      i >= 56320 && i <= 57343 && n++;
    }
  }
  return e;
}
function As(t, e, n) {
  const s = t.length;
  return s < e || (s < 2 * e && sr(t) < e) ? !1 : s <= n || sr(t) <= n;
}
function Qp(t, e, n, s, i) {
  return s !== void 0 && e === 0 && n === Number.POSITIVE_INFINITY && i === void 0
    ? t
      ? cn(13, s, (r) => typeof r == "string" && s.test(r))
      : (r) => typeof r != "string" || s.test(r)
    : s === void 0 && i === void 0
      ? t
        ? cn(12, new pl(e, n, 0, 0), (r) => typeof r == "string" && As(r, e, n))
        : (r) => typeof r != "string" || As(r, e, n)
      : (r) =>
          typeof r != "string"
            ? !t
            : As(r, e, n) && (s === void 0 || s.test(r)) && (i === void 0 || i(r));
}
function Xp(t, e, n, s, i, r) {
  const o = (a) =>
    typeof a != "number" && typeof a != "bigint"
      ? t === 0
      : (t === 3 ? typeof a != "bigint" : t !== 0 && !Number.isFinite(a)) ||
          (t === 2 && !Number.isInteger(a))
        ? !1
        : a >= e && a <= n && a > s && a < i && (r === void 0 || yl(a, r));
  return t === 0 ||
    t === 3 ||
    r !== void 0 ||
    !(typeof e == "number" && typeof n == "number" && typeof s == "number" && typeof i == "number")
    ? o
    : cn(t === 2 ? 10 : 11, new pl(e, n, s, i), o);
}
function yl(t, e) {
  if (typeof t == "bigint" || typeof e == "bigint") {
    if (
      (typeof t == "number" && !Number.isInteger(t)) ||
      (typeof e == "number" && !Number.isInteger(e))
    )
      return !1;
    const l = BigInt(e);
    return l !== 0n && BigInt(t) % l === 0n;
  }
  const n = t / e;
  if (Number.isInteger(n)) return !0;
  if (!Number.isFinite(n)) return t % e === 0;
  const [s, i] = Yo(t),
    [r, o] = Yo(e);
  return i >= o ? (s * 10n ** BigInt(i - o)) % r === 0n : s % (r * 10n ** BigInt(o - i)) === 0n;
}
function Yo(t) {
  const [e, n = "0"] = Math.abs(t).toString().split("e"),
    s = e.indexOf("."),
    i = s < 0 ? 0 : e.length - s - 1;
  return [BigInt(e.replace(".", "")), Number(n) - i];
}
function Zp(t, e) {
  return e ? (n) => xe(n) && t(n) : (n) => !xe(n) || t(n);
}
function eh(t, e) {
  return e ? (n) => Array.isArray(n) && t(n) : (n) => !Array.isArray(n) || t(n);
}
function th(t, e, n, s) {
  const i = t.length;
  return (r) => {
    if (s !== ti && !xe(r)) return s === qn;
    const o = r;
    let l = 0,
      a = 0;
    for (const c in o) {
      let d = a;
      if (t[d] !== c) {
        for (d = 0; d < i && t[d] !== c; ) d += 3;
        if (d === i) {
          if (n) return !1;
          continue;
        }
      }
      a = d + 3;
      const u = o[c],
        h = t[d + 2];
      if (u === void 0 && !(h & Bn)) continue;
      const g = h & hl;
      if (g !== 0 ? !Tr(g, u, t[d + 1]) : !t[d + 1](u)) return !1;
      h & Bn && l++;
    }
    return l === e;
  };
}
function nh(t, e, n, s, i, r) {
  const o = s.length > 0 || i !== void 0 ? new Set(e) : void 0;
  return (l) => {
    if (r !== ti && !xe(l)) return r === qn;
    const a = l;
    for (let c = 0; c < t.length; c += 3) {
      const d = t[c],
        u = a[d],
        h = t[c + 2];
      if ((u === void 0 && !(h & Bn && Object.hasOwn(a, d))) || (h & fl && !Object.hasOwn(a, d))) {
        if (h & Bn) return !1;
        continue;
      }
      const g = h & hl;
      if (g !== 0 ? !Tr(g, u, t[c + 1]) : !t[c + 1](u)) return !1;
    }
    for (let c = 0; c < n.length; c++) if (!Object.hasOwn(a, n[c])) return !1;
    if (o === void 0) return !0;
    for (const c of Object.keys(a)) {
      let d = o.has(c);
      for (let u = 0; u < s.length; u++)
        if (s[u][0].test(c) && ((d = !0), !s[u][1](a[c]))) return !1;
      if (!d && i !== void 0 && !i(a[c])) return !1;
    }
    return !0;
  };
}
function sh(t) {
  return (e) => {
    for (const n in e) if (!t(n)) return !1;
    return !0;
  };
}
function ih(t, e) {
  return (n) => {
    let s = 0;
    for (const i in n) s++;
    return s >= t && s <= e;
  };
}
function rh(t) {
  return (e) => {
    const n = e;
    for (const [s, i] of t)
      if (Object.hasOwn(n, s)) {
        for (const r of i) if (!Object.hasOwn(n, r)) return !1;
      }
    return !0;
  };
}
function oh(t) {
  return (e) => {
    for (const [n, s] of t) if (Object.hasOwn(e, n) && !s(e)) return !1;
    return !0;
  };
}
const ah = [0, void 0];
function wl(t, e, n, s, i) {
  const r = s.length,
    [o, l] = (i === void 0 ? void 0 : ul(i)) ?? ah;
  return (a) => {
    if (!Array.isArray(a)) return t === qn;
    const c = a.length;
    if (c < e || c > n) return !1;
    const d = c < r ? c : r;
    for (let u = 0; u < d; u++) if (!s[u](a[u])) return !1;
    if (i === void 0) return !0;
    if (o !== 0) {
      for (let u = r; u < c; u++) if (!Tr(o, a[u], l)) return !1;
      return !0;
    }
    for (let u = r; u < c; u++) if (!i(a[u])) return !1;
    return !0;
  };
}
function lh(t, e) {
  return wl(ti, 0, Number.POSITIVE_INFINITY, t, e);
}
function ch(t, e) {
  return (n) => n.length >= t && n.length <= e;
}
function bl(t, e, n) {
  return (s) => {
    const i = s;
    let r = 0;
    for (let o = 0; o < i.length; o++) if (t(i[o]) && ++r > n) return !1;
    return r >= e;
  };
}
function kl(t) {
  const e = t;
  for (let n = 1; n < e.length; n++) for (let s = 0; s < n; s++) if (Wn(e[n], e[s])) return !1;
  return !0;
}
function Ar(t) {
  const e = t.filter((i) => typeof i != "object" || i === null);
  if (e.length === t.length && e.length <= 8)
    return cn(8, e, (i) => {
      for (let r = 0; r < e.length; r++) if (e[r] === i) return !0;
      return !1;
    });
  const n = new Set(e),
    s = t.filter((i) => typeof i == "object" && i !== null);
  return (i) => n.has(i) || (typeof i == "object" && s.some((r) => Wn(i, r)));
}
function xl(t) {
  return typeof t != "object" || t === null ? cn(7, t, (e) => e === t) : (e) => Wn(e, t);
}
function vl(t) {
  return (e) => {
    for (let n = 0; n < t.length; n++) if (t[n](e)) return !0;
    return !1;
  };
}
function dh(t) {
  return (e) => {
    let n = 0;
    for (let s = 0; s < t.length; s++) if (t[s](e) && ++n > 1) return !1;
    return n === 1;
  };
}
function uh(t) {
  return (e) => !t(e);
}
function ph(t, e, n) {
  return (s) => (t(s) ? e(s) : n(s));
}
function hh(t, e, n) {
  return (s) => {
    if (!xe(s)) return !1;
    const i = s[t];
    for (let r = 0; r < e.length; r++) if (e[r] === i) return n[r](s);
    return !1;
  };
}
function Wn(t, e) {
  if (t === e) return !0;
  if (typeof t != "object" || typeof e != "object" || t === null || e === null) return !1;
  const n = Array.isArray(t);
  if (n !== Array.isArray(e)) return !1;
  if (n) {
    const o = t,
      l = e;
    if (o.length !== l.length) return !1;
    for (let a = 0; a < o.length; a++) if (!Wn(o[a], l[a])) return !1;
    return !0;
  }
  const s = t,
    i = e,
    r = Object.keys(s);
  if (r.length !== Object.keys(i).length) return !1;
  for (const o of r) if (!Object.hasOwn(i, o) || !Wn(s[o], i[o])) return !1;
  return !0;
}
const bs = "https://json-schema.invalid/root.json";
class fh {
  draft;
  rootBase = bs;
  baseOf = new Map();
  dynamicAnchors = new Map();
  root;
  options;
  registry = new Map();
  rejectUnresolved;
  unresolved = new Set();
  resources = new Map();
  anchors = new Map();
  indexed = !1;
  constructor(e, n) {
    (this.draft = n.draft === "7" ? "7" : "2020-12"),
      (this.root = e),
      (this.options = n),
      (this.rejectUnresolved = n.unresolvedRefs === "reject");
  }
  baseFor(e, n) {
    let s = this.baseOf.get(e);
    if (s !== void 0) return s;
    const i = e.$id;
    return typeof i != "string"
      ? n
      : !this.indexed && (this.ensureIndexed(), (s = this.baseOf.get(e)), s !== void 0)
        ? s
        : this.draft === "7" && (typeof e.$ref == "string" || i.startsWith("#"))
          ? n
          : It(Tt(i, n));
  }
  ensureIndexed() {
    if (!this.indexed) {
      this.indexed = !0;
      for (const [e, n] of Object.entries(this.options.schemas ?? {}))
        this.registry.set(It(Tt(e, bs)), n);
      this.resources.set(bs, this.root), this.index(this.root, bs);
    }
  }
  resolve(e, n) {
    if ((this.ensureIndexed(), !this.rejectUnresolved)) return this.find(e, n);
    try {
      return this.find(e, n);
    } catch {
      return this.unresolved.add(Tt(e, n)), { node: !1, base: n };
    }
  }
  isUnresolved(e, n) {
    return this.unresolved.has(Tt(e, n));
  }
  find(e, n) {
    const s = Tt(e, n),
      i = It(s),
      r = s.length > i.length ? decodeURIComponent(s.slice(i.length + 1)) : "",
      o = this.resources.has(i) ? this.resources.get(i) : this.load(i);
    if (o === void 0) throw new Error(`Unresolved $ref ${e} (no schema registered for ${i})`);
    if (r === "") return { node: o, base: i };
    if (r.startsWith("/")) return this.pointer(o, i, r);
    const l = this.anchors.get(`${i}#${r}`);
    if (l === void 0) throw new Error(`Unresolved $ref ${e} (no anchor ${r} in ${i})`);
    return { node: l, base: this.baseOf.get(l) ?? i };
  }
  isResource(e, n) {
    return this.ensureIndexed(), this.resources.get(n) === e;
  }
  index(e, n) {
    if (!N(e) || this.baseOf.has(e)) return;
    let s = n;
    const i = this.draft === "7" && typeof e.$ref == "string";
    if (!i && typeof e.$id == "string")
      if (this.draft === "7" && e.$id.startsWith("#")) this.anchors.set(It(s) + e.$id, e);
      else {
        const r = Tt(e.$id, s);
        (s = It(r)), this.resources.set(s, e), r.length > s.length + 1 && this.anchors.set(r, e);
      }
    if ((this.baseOf.set(e, s), !i)) {
      this.draft !== "7" &&
        (typeof e.$anchor == "string" && this.anchors.set(`${s}#${e.$anchor}`, e),
        typeof e.$dynamicAnchor == "string" &&
          (this.anchors.set(`${s}#${e.$dynamicAnchor}`, e),
          this.dynamicAnchors.set(`${s}#${e.$dynamicAnchor}`, e)));
      for (const r of mh) this.index(e[r], s);
      for (const r of gh) {
        const o = e[r];
        if (N(o)) for (const l of Object.keys(o)) this.index(o[l], s);
      }
      for (const r of yh) {
        const o = e[r];
        if (Array.isArray(o)) for (const l of o) this.index(l, s);
      }
    }
  }
  load(e) {
    const n = this.registry.get(e);
    if (n !== void 0) return this.resources.set(e, n), this.index(n, e), n;
  }
  pointer(e, n, s) {
    let i = e,
      r = n;
    for (const o of s.split("/").slice(1)) {
      const l = o.replace(/~1/g, "/").replace(/~0/g, "~");
      if (
        ((i = typeof i == "object" && i !== null && Object.hasOwn(i, l) ? i[l] : void 0),
        i === void 0)
      )
        throw new Error(`Unresolved $ref #${s} in ${n}`);
      typeof i == "object" && i !== null && (r = this.baseOf.get(i) ?? r);
    }
    return { node: i, base: r };
  }
}
const mh = [
    "additionalProperties",
    "propertyNames",
    "contains",
    "not",
    "if",
    "then",
    "else",
    "unevaluatedProperties",
    "unevaluatedItems",
    "additionalItems",
    "contentSchema",
    "items",
  ],
  gh = [
    "properties",
    "patternProperties",
    "$defs",
    "definitions",
    "dependentSchemas",
    "dependencies",
  ],
  yh = ["allOf", "anyOf", "oneOf", "prefixItems", "items"];
function N(t) {
  return typeof t == "object" && t !== null && !Array.isArray(t);
}
function Tt(t, e) {
  try {
    return new URL(t, e).href;
  } catch {
    return t.startsWith("#") ? It(e) + t : t;
  }
}
function It(t) {
  const e = t.indexOf("#");
  return e < 0 ? t : t.slice(0, e);
}
function ct(t) {
  const e = Bs.get(t)?.deref();
  if (e !== void 0) return e;
  let n;
  try {
    n = new RegExp(t, "u");
  } catch {
    n = new RegExp(t);
  }
  return Bs.set(t, new WeakRef(n)), wh.register(n, t), n;
}
const Bs = new Map(),
  wh = new FinalizationRegistry((t) => {
    Bs.get(t)?.deref() === void 0 && Bs.delete(t);
  });
class bh {
  c;
  schema;
  entered = [];
  cuts = 0;
  memo = void 0;
  constructor(e, n) {
    (this.c = e), (this.schema = n);
  }
  coerce(e) {
    const n = this.c.r.rootBase,
      s = this.dropOptionalNulls(e, this.schema, n);
    return this.coerceTypes(this.convertOnly(s), this.schema, n);
  }
  convertOnly(e) {
    try {
      return this.convert(this.schema, this.c.r.rootBase, e);
    } finally {
      (this.memo = void 0), (this.cuts = 0);
    }
  }
  reenter(e, n, s, i) {
    const r = this.entered;
    for (let c = 0; c < r.length; c += 2)
      if (r[c] === e && Object.is(r[c + 1], s)) return this.cuts++, s;
    const o = i ? this.memo?.get(e) : void 0;
    if (o?.has(s)) return o.get(s);
    const l = this.cuts;
    r.push(e, s);
    let a;
    try {
      a = this.convert(e, n, s);
    } finally {
      r.length -= 2;
    }
    if (i && this.cuts === l) {
      this.memo ??= new Map();
      let c = this.memo.get(e);
      c === void 0 && ((c = new Map()), this.memo.set(e, c)), c.set(s, a);
    }
    return a;
  }
  passes(e, n, s) {
    try {
      return this.c.check(e, this.baseOf(e, n))(s);
    } catch {
      return;
    }
  }
  baseOf(e, n) {
    return N(e) ? this.c.r.baseFor(e, n) : n;
  }
  dropOptionalNulls(e, n, s) {
    if (!N(n)) return e;
    const i = this.baseOf(n, s);
    if (Array.isArray(e))
      return ks(e, (u, h) => {
        const g = Jo(n, h);
        return g === void 0 ? u : this.dropOptionalNulls(u, g, i);
      });
    if (!Is(e)) return e;
    const r = N(n.properties) ? n.properties : {},
      o = N(n.patternProperties)
        ? Object.entries(n.patternProperties).map(([u, h]) => [ct(u), h])
        : [],
      l = N(n.additionalProperties) ? n.additionalProperties : void 0;
    if (o.length === 0 && l === void 0 && !N(n.properties)) return e;
    const a = new Set(Array.isArray(n.required) ? n.required : []);
    let c;
    const d = (u, h) => {
      h !== (c ?? e)[u] && ((c ??= { ...e }), (c[u] = h));
    };
    for (const [u, h] of Object.entries(r)) {
      if (!Object.hasOwn(e, u)) continue;
      const g = N(h) && typeof h.$ref == "string";
      if (e[u] === null && !a.has(u) && !g && this.passes(h, i, null) === !1) {
        (c ??= { ...e }), delete c[u];
        continue;
      }
      d(u, this.dropOptionalNulls(e[u], h, i));
    }
    if (o.length > 0 || l !== void 0)
      for (const u of Object.keys(e)) {
        let h = Object.hasOwn(r, u);
        for (const [g, b] of o)
          g.test(u) && ((h = !0), d(u, this.dropOptionalNulls((c ?? e)[u], b, i)));
        !h && l !== void 0 && d(u, this.dropOptionalNulls(e[u], l, i));
      }
    return c ?? e;
  }
  convert(e, n, s) {
    if (!N(e)) return s;
    const i = this.baseOf(e, n);
    if (typeof e.$ref == "string") {
      let r;
      try {
        r = this.c.r.resolve(e.$ref, i);
      } catch {
        return s;
      }
      return N(r.node) ? this.reenter(r.node, r.base, s, !0) : s;
    }
    return this.convertNode(e, i, s);
  }
  convertNode(e, n, s) {
    if (Object.hasOwn(e, "const")) return Qo(e.const, s);
    if (Array.isArray(e.enum)) return this.convertEnum(e, e.enum, n, s);
    if (Array.isArray(e.anyOf)) return this.convertUnion(e, e.anyOf, n, s);
    if (Array.isArray(e.oneOf)) return this.convertUnion(e, e.oneOf, n, s);
    if (Array.isArray(e.allOf)) {
      let i = s;
      for (const r of e.allOf) i = this.convert(r, n, i);
      return this.convertMembers(e, n, i);
    }
    switch (e.type) {
      case "string":
        return Gt(Tl(s), s);
      case "number":
        return Gt(ir(s), s);
      case "integer": {
        const i = ir(s);
        return i === void 0 ? s : Math.trunc(i.value);
      }
      case "boolean":
        return Gt(Il(s), s);
      case "null":
        return Gt(xh(s), s);
      case "bigint":
        return Gt(Al(s), s);
      case "undefined":
        return Gt(kh(s), s);
      case "array":
        return this.convertArray(e, n, s);
      case "object":
        return this.convertObject(e, n, s);
      case void 0:
        return e.properties !== void 0 || e.patternProperties !== void 0
          ? this.convertObject(e, n, s)
          : e.items !== void 0 || e.prefixItems !== void 0
            ? this.convertArray(e, n, s)
            : s;
      default:
        return s;
    }
  }
  convertEnum(e, n, s, i) {
    if (n.some((r) => r === i)) return i;
    for (const r of n) {
      const o = Qo(r, i);
      if (o !== i && this.passes(e, s, o) === !0) return o;
    }
    return i;
  }
  convertUnion(e, n, s, i) {
    if (n.some((r) => this.passes(r, s, i) === !0)) return this.convertMembers(e, s, i);
    for (const r of n) {
      const o = this.convertMembers(e, s, this.convert(r, s, i));
      if (this.passes(e, s, o) === !0) return o;
    }
    return this.convertMembers(e, s, i);
  }
  convertMembers(e, n, s) {
    return e.properties !== void 0 ||
      e.patternProperties !== void 0 ||
      e.additionalProperties !== void 0
      ? this.convertObject(e, n, s)
      : s;
  }
  convertArray(e, n, s) {
    const i = Array.isArray(e.items)
      ? e.items
      : Array.isArray(e.prefixItems)
        ? e.prefixItems
        : void 0;
    if (i !== void 0) {
      if (!Array.isArray(s)) return s;
      const o = Array.isArray(e.items) ? void 0 : e.items;
      return ks(s, (l, a) => {
        const c = a < i.length ? i[a] : o;
        return c === void 0 ? l : this.convert(c, n, l);
      });
    }
    if (Array.isArray(s)) return e.items === void 0 ? s : ks(s, (o) => this.convert(e.items, n, o));
    const r = e.items;
    return [N(r) ? this.reenter(r, n, s, !1) : s];
  }
  convertObject(e, n, s) {
    if (!Is(s)) return s;
    const i = N(e.properties) ? e.properties : {},
      r = N(e.patternProperties)
        ? Object.entries(e.patternProperties).map(([a, c]) => [ct(a), c])
        : [],
      o = N(e.additionalProperties) ? e.additionalProperties : void 0;
    let l;
    for (const a of Object.keys(s)) {
      if (s[a] === void 0) continue;
      let c = s[a],
        d = Object.hasOwn(i, a);
      d && (c = this.convert(i[a], n, c));
      for (const [u, h] of r) u.test(a) && ((d = !0), (c = this.convert(h, n, c)));
      !d && o !== void 0 && (c = this.convert(o, n, c)),
        c !== s[a] && ((l ??= { ...s }), (l[a] = c));
    }
    return l ?? s;
  }
  coerceTypes(e, n, s) {
    if (!N(n)) return e;
    const i = this.baseOf(n, s);
    let r = e;
    if (Array.isArray(n.allOf)) for (const a of n.allOf) r = this.coerceTypes(r, a, i);
    Array.isArray(n.anyOf) && (r = this.coerceUnion(r, n.anyOf, i)),
      Array.isArray(n.oneOf) && (r = this.coerceUnion(r, n.oneOf, i));
    const o = vh(n),
      l = o.length > 1 && o.some((a) => Th(r, a));
    if (o.length > 0 && !l)
      for (const a of o) {
        const c = Sh(r, a);
        if (c !== r) {
          r = c;
          break;
        }
      }
    return (
      o.includes("object") && Is(r) && (r = this.coerceProperties(r, n, i)),
      o.includes("array") && Array.isArray(r) && (r = this.coerceItems(r, n, i)),
      r
    );
  }
  coerceUnion(e, n, s) {
    for (const i of n) if (this.passes(i, s, e) === !0) return e;
    for (const i of n) {
      const r = this.coerceTypes(e, i, s);
      if (this.passes(i, s, r) === !0) return r;
    }
    return e;
  }
  coerceProperties(e, n, s) {
    const i = N(n.properties) ? n.properties : {},
      r = N(n.patternProperties)
        ? Object.entries(n.patternProperties).map(([c, d]) => [ct(c), d])
        : [],
      o = N(n.additionalProperties) ? n.additionalProperties : void 0;
    let l;
    const a = (c, d) => {
      d !== (l ?? e)[c] && ((l ??= { ...e }), (l[c] = d));
    };
    for (const [c, d] of Object.entries(i)) c in e && a(c, this.coerceTypes(e[c], d, s));
    for (const c of Object.keys(e)) {
      let d = Object.hasOwn(i, c);
      for (const [u, h] of r) u.test(c) && ((d = !0), a(c, this.coerceTypes((l ?? e)[c], h, s)));
      !d && o !== void 0 && a(c, this.coerceTypes(e[c], o, s));
    }
    return l ?? e;
  }
  coerceItems(e, n, s) {
    return ks(e, (i, r) => {
      const o = Jo(n, r);
      return N(o) ? this.coerceTypes(i, o, s) : i;
    });
  }
}
function Jo(t, e) {
  return Array.isArray(t.items)
    ? t.items[e]
    : Array.isArray(t.prefixItems) && e < t.prefixItems.length
      ? t.prefixItems[e]
      : t.items;
}
function ks(t, e) {
  let n;
  for (let s = 0; s < t.length; s++) {
    const i = e(t[s], s);
    i !== t[s] && ((n ??= t.slice()), (n[s] = i));
  }
  return n ?? t;
}
function Gt(t, e) {
  return t === void 0 ? e : t.value;
}
function Qo(t, e) {
  if (t === e) return e;
  const n =
    typeof t == "string"
      ? Tl(e)
      : typeof t == "number"
        ? ir(e)
        : typeof t == "boolean"
          ? Il(e)
          : typeof t == "bigint"
            ? Al(e)
            : void 0;
  return n !== void 0 && n.value === t ? n.value : e;
}
function Tl(t) {
  if (typeof t == "bigint" || typeof t == "boolean" || ts(t)) return { value: String(t) };
  if (t === null) return { value: "null" };
  if (typeof t == "string") return { value: t };
  if (t === void 0) return { value: "" };
}
const Xo = BigInt(Number.MAX_SAFE_INTEGER),
  Zo = BigInt(Number.MIN_SAFE_INTEGER);
function ir(t) {
  if (typeof t == "bigint") return t <= Xo && t >= Zo ? { value: Number(t) } : void 0;
  if (typeof t == "boolean") return { value: t ? 1 : 0 };
  if (ts(t)) return { value: t };
  if (t == null) return { value: 0 };
  if (typeof t != "string") return;
  const e = +t;
  if (Number.isFinite(e)) return { value: e };
  const n = t.toLowerCase();
  if (n === "false") return { value: 0 };
  if (n === "true") return { value: 1 };
  const s = Sl(t);
  return s !== void 0 && s <= Xo && s >= Zo ? { value: Number(s) } : void 0;
}
function Sl(t) {
  if (/^-?(0|[1-9]\d*)n$/.test(t)) return BigInt(t.slice(0, -1));
  if (/^-?(0|[1-9]\d*)\.\d+$/.test(t)) return BigInt(t.split(".")[0]);
  if (/^-?(0|[1-9]\d*)$/.test(t)) return BigInt(t);
}
function Al(t) {
  if (typeof t == "bigint") return { value: t };
  if (typeof t == "boolean") return { value: t ? 1n : 0n };
  if (ts(t)) return { value: BigInt(Math.trunc(t)) };
  if (t == null) return { value: 0n };
  if (typeof t != "string") return;
  const e = Sl(t);
  if (e !== void 0) return { value: e };
  const n = t.toLowerCase();
  return n === "false" ? { value: 0n } : n === "true" ? { value: 1n } : void 0;
}
function kh(t) {
  if (t == null || t === 0n || t === !1 || t === 0) return { value: void 0 };
  if (typeof t != "string") return;
  const e = t.toLowerCase();
  return e === "undefined" || e === "null" || t === "" || t === "0" ? { value: void 0 } : void 0;
}
function Il(t) {
  if (typeof t == "bigint") return t === 0n ? { value: !1 } : t === 1n ? { value: !0 } : void 0;
  if (typeof t == "boolean") return { value: t };
  if (ts(t)) return t === 0 ? { value: !1 } : t === 1 ? { value: !0 } : void 0;
  if (t == null) return { value: !1 };
  if (typeof t != "string") return;
  const e = t.toLowerCase();
  if (e === "false" || t === "0") return { value: !1 };
  if (e === "true" || t === "1") return { value: !0 };
}
function xh(t) {
  if (typeof t == "bigint") return t === 0n ? { value: null } : void 0;
  if (typeof t == "boolean") return t === !1 ? { value: null } : void 0;
  if (ts(t)) return t === 0 ? { value: null } : void 0;
  if (t == null) return { value: null };
  if (typeof t != "string") return;
  const e = t.toLowerCase();
  return e === "undefined" || e === "null" || t === "" || t === "0" ? { value: null } : void 0;
}
function ts(t) {
  return typeof t == "number" && Number.isFinite(t);
}
function vh(t) {
  return typeof t.type == "string"
    ? [t.type]
    : Array.isArray(t.type)
      ? t.type.filter((e) => typeof e == "string")
      : [];
}
function Th(t, e) {
  switch (e) {
    case "number":
      return Number.isFinite(t);
    case "integer":
      return typeof t == "number" && Number.isInteger(t);
    case "boolean":
      return typeof t == "boolean";
    case "string":
      return typeof t == "string";
    case "null":
      return t === null;
    case "bigint":
      return typeof t == "bigint";
    case "undefined":
      return t === void 0;
    case "array":
      return Array.isArray(t);
    case "object":
      return Is(t);
    default:
      return !1;
  }
}
function Sh(t, e) {
  switch (e) {
    case "number":
    case "integer": {
      if (t === null) return 0;
      if (typeof t == "string" && t.trim() !== "") {
        const n = Number(t);
        if (e === "number" ? Number.isFinite(n) : Number.isInteger(n)) return n;
      }
      return typeof t == "boolean" ? (t ? 1 : 0) : t;
    }
    case "boolean":
      return t === null ? !1 : t === "true" || t === 1 ? !0 : t === "false" || t === 0 ? !1 : t;
    case "string":
      return t === null ? "" : typeof t == "number" || typeof t == "boolean" ? String(t) : t;
    case "null":
      return t === "" || t === 0 || t === !1 ? null : t;
    default:
      return t;
  }
}
function Is(t) {
  return typeof t == "object" && t !== null && !Array.isArray(t);
}
function ns() {
  return { props: null, allProps: !1, items: 0, allItems: !1, indexes: null };
}
function Ir(t, e) {
  if (e.props !== null) for (const n of e.props) _l(t, n);
  if (
    ((t.allProps ||= e.allProps),
    e.items > t.items && (t.items = e.items),
    (t.allItems ||= e.allItems),
    e.indexes !== null)
  )
    for (const n of e.indexes) El(t, n);
}
function _l(t, e) {
  t.props === null && (t.props = new Set()), t.props.add(e);
}
function El(t, e) {
  t.indexes === null && (t.indexes = new Set()), t.indexes.add(e);
}
const Ah = () => !0,
  Ih = () => !1;
function _h(t) {
  return (e, n) => t.check(e, n);
}
function Eh(t) {
  return (e) => t(e);
}
function Ch(t) {
  return (e) => t(e, ns());
}
function ea(t, e, n) {
  return (s, i) => {
    t.push(e);
    const r = n(s, i);
    return t.pop(), r;
  };
}
function Ph(t) {
  return (e, n) => {
    const s = ns();
    return t(e, s) ? (Ir(n, s), !0) : !1;
  };
}
function Rh(t, e) {
  return (n, s) => {
    if (!t(n)) return !1;
    for (let i = 0; i < e.length; i++) if (!e[i](n, s)) return !1;
    return !0;
  };
}
function $h(t, e, n) {
  const s = new Set(t.map(([i]) => i));
  return (i, r) => {
    if (!xe(i)) return !0;
    const o = [];
    for (const [l, a] of t)
      if (Object.hasOwn(i, l)) {
        if (!a(i[l])) return !1;
        o.push(l);
      }
    for (const l of Object.keys(i)) {
      let a = s.has(l);
      for (const [c, d] of e)
        if (c.test(l)) {
          if (!d(i[l])) return !1;
          (a = !0), o.push(l);
        }
      if (!a && n !== void 0) {
        if (!n(i[l])) return !1;
        o.push(l);
      }
    }
    for (const l of o) _l(r, l);
    return !0;
  };
}
function Oh(t, e, n, s, i) {
  return (r, o) => {
    if (!Array.isArray(r)) return !0;
    const l = Math.min(r.length, t.length);
    for (let a = 0; a < l; a++) if (!t[a](r[a])) return !1;
    if (e !== void 0) {
      for (let a = t.length; a < r.length; a++) if (!e(r[a])) return !1;
      o.allItems = !0;
    }
    if ((l > o.items && (o.items = l), n !== void 0)) {
      let a = 0;
      for (let c = 0; c < r.length; c++) n(r[c]) && (a++, El(o, c));
      if (a < s || a > i) return !1;
    }
    return !0;
  };
}
function ta(t, e) {
  return (n, s) => {
    let i = 0;
    for (const r of t) {
      const o = ns();
      r(n, o) && (i++, Ir(s, o));
    }
    return e ? i === 1 : i > 0;
  };
}
function Lh(t, e, n) {
  return (s, i) => {
    const r = ns();
    return t(s, r) ? (Ir(i, r), e === void 0 || e(s, i)) : n === void 0 || n(s, i);
  };
}
function Mh(t, e) {
  return (n, s) => !xe(n) || !Object.hasOwn(n, t) || e(n, s);
}
function Nh(t) {
  return (e, n) => {
    if (!xe(e) || n.allProps) return !0;
    for (const s of Object.keys(e)) if (!(n.props?.has(s) ?? !1) && !t(e[s])) return !1;
    return (n.allProps = !0), !0;
  };
}
function Dh(t) {
  return (e, n) => {
    if (!Array.isArray(e) || n.allItems) return !0;
    for (let s = n.items; s < e.length; s++) if (!(n.indexes?.has(s) ?? !1) && !t(e[s])) return !1;
    return (n.allItems = !0), !0;
  };
}
const Cl = Symbol("restart");
class na {
  r;
  draft;
  formats;
  dynamic;
  schema;
  scope;
  cache = new Map();
  annotatingCache = new Map();
  constructor(e, n, s) {
    (this.schema = e),
      (this.r = new fh(e, n)),
      (this.draft = this.r.draft),
      (this.formats = n.formats),
      (this.dynamic = s),
      (this.scope = []);
  }
  root() {
    return this.check(this.schema, this.r.rootBase);
  }
  check(e, n) {
    if (e === !0) return Xt;
    if (e === !1) return vr;
    if (!N(e)) throw new Error(`A schema must be an object or a boolean, got ${JSON.stringify(e)}`);
    const s = this.cache.get(e);
    if (s !== void 0) return s;
    const i = this.bareType(e);
    if (i !== void 0) return i;
    const r = { check: void 0 };
    this.cache.set(e, Gp(r));
    const o = this.build(e, this.r.baseFor(e, n));
    return (r.check = o), this.cache.set(e, o), o;
  }
  build(e, n) {
    if (this.draft === "7" && typeof e.$ref == "string") return this.ref(e.$ref, n);
    if (this.draft !== "7" && (e.unevaluatedProperties !== void 0 || e.unevaluatedItems !== void 0))
      return Ch(this.annotating(e, n));
    const s = this.plain(e, n);
    return this.dynamic && this.r.isResource(e, n) ? Vo(this.scope, n, s) : s;
  }
  bareType(e) {
    let n;
    for (const s in e)
      if (s === "type") n = e.type;
      else if (!Pl.has(s)) return;
    return n === void 0 ? Xt : typeof n == "string" ? ei.get(n) : void 0;
  }
  plain(e, n) {
    const s = [],
      i = e.type === void 0 ? void 0 : Array.isArray(e.type) ? e.type : [e.type],
      r = i?.length === 1 ? i[0] : void 0;
    let o = !1;
    if (r === "bytes")
      s.push(Jp(Ae(e.minLength) ?? 0, Ae(e.maxLength) ?? Number.POSITIVE_INFINITY)), (o = !0);
    else {
      const l = this.stringGroup(e, r === "string");
      l !== void 0 && s.push(l);
      const a = r === "number" || r === "integer" || r === "bigint",
        c = r === "number" ? 1 : r === "integer" ? 2 : r === "bigint" ? 3 : 0,
        d = this.numberGroup(e, c);
      d !== void 0 && s.push(d);
      const u = this.objectGroup(e, n, r === "object");
      u !== void 0 && s.push(u);
      const h = this.arrayGroup(e, n, r === "array");
      h !== void 0 && s.push(h),
        (o =
          (r === "string" && l !== void 0) ||
          (a && d !== void 0) ||
          (r === "object" && u !== void 0) ||
          (r === "array" && h !== void 0));
    }
    return i !== void 0 && !o && s.unshift(Kp(i)), this.inPlace(e, n, s), ws(s);
  }
  inPlace(e, n, s) {
    if (
      (Array.isArray(e.enum) && s.push(Ar(e.enum)),
      Object.hasOwn(e, "const") && s.push(xl(e.const)),
      Array.isArray(e.allOf) && s.push(ws(e.allOf.map((i) => this.check(i, n)))),
      Array.isArray(e.anyOf) && s.push(this.union(e.anyOf, n, !1)),
      Array.isArray(e.oneOf) && s.push(this.union(e.oneOf, n, !0)),
      e.not !== void 0 && s.push(uh(this.check(e.not, n))),
      e.if !== void 0 && (e.then !== void 0 || e.else !== void 0))
    ) {
      const i = e.then === void 0 ? Xt : this.check(e.then, n),
        r = e.else === void 0 ? Xt : this.check(e.else, n);
      s.push(ph(this.check(e.if, n), i, r));
    }
    typeof e.$ref == "string" && s.push(this.ref(e.$ref, n)),
      this.draft !== "7" &&
        typeof e.$dynamicRef == "string" &&
        s.push(this.dynamicRef(e.$dynamicRef, n));
  }
  union(e, n, s) {
    const i = () => e.map((r) => this.check(r, n));
    return Uh(e, s) ?? this.tagged(e, n) ?? (s ? dh(i()) : zh(i()));
  }
  ref(e, n) {
    const s = this.r.resolve(e, n),
      i = this.check(s.node, s.base);
    return this.dynamic && s.base !== n ? Vo(this.scope, s.base, i) : i;
  }
  dynamicRef(e, n) {
    const s = this.bookended(e, n);
    if (s === void 0) return this.ref(e, n);
    const { initial: i, name: r } = s,
      o = this.check(i.node, i.base),
      l = this.dynamicLookup(r, (c, d) => this.check(c, d)),
      a = this.scope;
    return (c) => {
      for (let d = 0; d < a.length; d++) {
        const u = l(a[d]);
        if (u !== null) return u(c);
      }
      return o(c);
    };
  }
  bookended(e, n) {
    const s = this.r.resolve(e, n),
      i = Tt(e, n),
      r = i.slice(It(i).length + 1),
      o = N(s.node) && s.node.$dynamicAnchor === r;
    if (!(r === "" || r.startsWith("/") || !o)) {
      if (!this.dynamic) throw Cl;
      return { initial: s, name: r };
    }
  }
  dynamicLookup(e, n) {
    const s = new Map();
    return (i) => {
      const r = `${i}#${e}`;
      let o = s.get(r);
      if (o === void 0) {
        const l = this.r.dynamicAnchors.get(r);
        (o = l === void 0 ? null : n(l, this.r.baseOf.get(l) ?? i)), s.set(r, o);
      }
      return o;
    };
  }
  tagged(e, n) {
    if (e.length < 2) return;
    const s = [];
    for (const r of e) {
      if (!N(r)) return;
      const o = typeof r.$ref == "string" && Object.keys(r).length === 1 ? r.$ref : void 0,
        l = o === void 0 ? r : this.r.resolve(o, this.r.baseFor(r, n)).node;
      if (!N(l)) return;
      s.push(l);
    }
    const i = s[0].properties;
    if (N(i))
      for (const r of Object.keys(i)) {
        const o = s.map((l) => Bh(l, r));
        if (!(o.some((l) => l === void 0) || new Set(o).size !== o.length))
          return hh(
            r,
            o,
            e.map((l) => this.check(l, n)),
          );
      }
  }
  stringGroup(e, n) {
    const s = Ae(e.minLength) ?? 0,
      i = Ae(e.maxLength) ?? Number.POSITIVE_INFINITY,
      r = typeof e.pattern == "string" ? ct(e.pattern) : void 0,
      o =
        this.formats !== void 0 &&
        typeof e.format == "string" &&
        Object.hasOwn(this.formats, e.format)
          ? this.formats[e.format]
          : void 0;
    if (!(s === 0 && i === Number.POSITIVE_INFINITY && r === void 0 && o === void 0))
      return Qp(n, s, i, r, o);
  }
  numberGroup(e, n) {
    const s = En(e.minimum),
      i = En(e.maximum),
      r = En(e.exclusiveMinimum),
      o = En(e.exclusiveMaximum),
      l = En(e.multipleOf);
    if ([s, i, r, o, l].every((c) => c === void 0)) return;
    const a = Number.POSITIVE_INFINITY;
    return Xp(n, s ?? -a, i ?? a, r ?? -a, o ?? a, l);
  }
  objectGroup(e, n, s) {
    const i = jh.every((u) => e[u] === void 0),
      r = this.objectCore(e, n, i ? (s ? Ko : qn) : ti);
    if (r !== void 0 && i) return r;
    const o = r === void 0 ? [] : [r];
    e.propertyNames !== void 0 && o.push(sh(this.check(e.propertyNames, n)));
    const l = Ae(e.minProperties),
      a = Ae(e.maxProperties);
    (l !== void 0 || a !== void 0) && o.push(ih(l ?? 0, a ?? Number.POSITIVE_INFINITY));
    const c = [],
      d = [];
    if (this.draft !== "7") {
      for (const [u, h] of Kt(e.dependentRequired)) Array.isArray(h) && c.push([u, h]);
      for (const [u, h] of Kt(e.dependentSchemas)) d.push([u, this.check(h, n)]);
    }
    for (const [u, h] of Kt(e.dependencies))
      Array.isArray(h) ? c.push([u, h]) : d.push([u, this.check(h, n)]);
    return (
      c.length > 0 && o.push(rh(c)),
      d.length > 0 && o.push(oh(d)),
      o.length === 0 ? (s ? cl : void 0) : Zp(ws(o), s)
    );
  }
  objectCore(e, n, s) {
    const i = N(e.properties) ? e.properties : {},
      r = Array.isArray(e.required) ? e.required.filter((b) => typeof b == "string") : [],
      o = N(e.patternProperties) ? e.patternProperties : {},
      l = e.additionalProperties,
      a = Object.keys(i),
      c = Object.keys(o);
    if (a.length + r.length + c.length === 0 && (l === void 0 || l === !0)) return;
    const d = [];
    for (const b of a) {
      const y = this.check(i[b], n),
        f = ul(y),
        k = (f?.[0] ?? 0) | (r.includes(b) ? Bn : 0) | (b in Object.prototype ? fl : 0);
      d.push(b, f === void 0 ? y : f[1], k);
    }
    const u = r.filter((b) => !Object.hasOwn(i, b)),
      h = c.map((b) => [ct(b), this.check(o[b], n)]),
      g = l === void 0 || l === !0 ? void 0 : this.check(l, n);
    if (h.length === 0 && u.length === 0 && (g === void 0 || l === !1)) {
      const b = a.filter((y) => r.includes(y)).length;
      return th(d, b, l === !1, s);
    }
    return nh(d, a, u, h, g, s);
  }
  arrayGroup(e, n, s) {
    let i = [],
      r;
    Array.isArray(e.items)
      ? ((i = e.items), (r = e.additionalItems))
      : (this.draft !== "7" && Array.isArray(e.prefixItems) && (i = e.prefixItems), (r = e.items));
    const o = i.map((u) => this.check(u, n)),
      l = r === void 0 || r === !0 ? void 0 : this.check(r, n),
      a = Ae(e.minItems),
      c = Ae(e.maxItems);
    if (e.contains === void 0 && e.uniqueItems !== !0 && (o.length > 0 || l !== void 0))
      return wl(s ? Ko : qn, a ?? 0, c ?? Number.POSITIVE_INFINITY, o, l);
    const d = [];
    if (
      ((o.length > 0 || l !== void 0) && d.push(lh(o, l)),
      (a !== void 0 || c !== void 0) && d.push(ch(a ?? 0, c ?? Number.POSITIVE_INFINITY)),
      e.contains !== void 0)
    ) {
      const u = this.draft === "7" ? 1 : (Ae(e.minContains) ?? 1),
        h =
          this.draft === "7"
            ? Number.POSITIVE_INFINITY
            : (Ae(e.maxContains) ?? Number.POSITIVE_INFINITY);
      d.push(bl(this.check(e.contains, n), u, h));
    }
    return e.uniqueItems === !0 && d.push(kl), d.length === 0 ? (s ? ll : void 0) : eh(ws(d), s);
  }
  annotating(e, n) {
    if (e === !0) return Ah;
    if (e === !1) return Ih;
    if (!N(e)) throw new Error(`A schema must be an object or a boolean, got ${JSON.stringify(e)}`);
    const s = this.annotatingCache.get(e);
    if (s !== void 0) return s;
    const i = { check: void 0 };
    this.annotatingCache.set(e, _h(i));
    const r = this.buildAnnotating(e, this.r.baseFor(e, n));
    return (i.check = r), this.annotatingCache.set(e, r), r;
  }
  buildAnnotating(e, n) {
    const s = {};
    let i = !1;
    for (const c of Object.keys(e)) Fh.has(c) ? (i = !0) : (s[c] = e[c]);
    const r = this.plain(s, n),
      o = [];
    i && this.annotatingParts(e, n, o);
    const l = o.length === 0 ? Eh(r) : Rh(r, o),
      a = e.unevaluatedProperties !== void 0 || e.unevaluatedItems !== void 0 ? Ph(l) : l;
    return this.dynamic && this.r.isResource(e, n) ? ea(this.scope, n, a) : a;
  }
  annotatingParts(e, n, s) {
    if (
      e.properties !== void 0 ||
      e.patternProperties !== void 0 ||
      e.additionalProperties !== void 0
    ) {
      const i = Kt(e.properties).map(([l, a]) => [l, this.check(a, n)]),
        r = Kt(e.patternProperties).map(([l, a]) => [ct(l), this.check(a, n)]),
        o = e.additionalProperties === void 0 ? void 0 : this.check(e.additionalProperties, n);
      s.push($h(i, r, o));
    }
    if (e.prefixItems !== void 0 || e.items !== void 0 || e.contains !== void 0) {
      const i = Array.isArray(e.prefixItems)
          ? e.prefixItems
          : Array.isArray(e.items)
            ? e.items
            : [],
        r = Array.isArray(e.items) ? e.additionalItems : e.items;
      s.push(
        Oh(
          i.map((o) => this.check(o, n)),
          r === void 0 ? void 0 : this.check(r, n),
          e.contains === void 0 ? void 0 : this.check(e.contains, n),
          Ae(e.minContains) ?? 1,
          Ae(e.maxContains) ?? Number.POSITIVE_INFINITY,
        ),
      );
    }
    if (Array.isArray(e.allOf)) for (const i of e.allOf) s.push(this.annotating(i, n));
    if (
      (Array.isArray(e.anyOf) &&
        s.push(
          ta(
            e.anyOf.map((i) => this.annotating(i, n)),
            !1,
          ),
        ),
      Array.isArray(e.oneOf) &&
        s.push(
          ta(
            e.oneOf.map((i) => this.annotating(i, n)),
            !0,
          ),
        ),
      e.if !== void 0)
    ) {
      const i = e.then === void 0 ? void 0 : this.annotating(e.then, n),
        r = e.else === void 0 ? void 0 : this.annotating(e.else, n);
      s.push(Lh(this.annotating(e.if, n), i, r));
    }
    typeof e.$ref == "string" && s.push(this.annotatingRef(e.$ref, n)),
      typeof e.$dynamicRef == "string" && s.push(this.annotatingDynamicRef(e.$dynamicRef, n));
    for (const [i, r] of Kt(e.dependentSchemas)) s.push(Mh(i, this.annotating(r, n)));
    e.unevaluatedProperties !== void 0 && s.push(Nh(this.check(e.unevaluatedProperties, n))),
      e.unevaluatedItems !== void 0 && s.push(Dh(this.check(e.unevaluatedItems, n)));
  }
  annotatingRef(e, n) {
    const s = this.r.resolve(e, n),
      i = this.annotating(s.node, s.base);
    return this.dynamic && s.base !== n ? ea(this.scope, s.base, i) : i;
  }
  annotatingDynamicRef(e, n) {
    const s = this.bookended(e, n);
    if (s === void 0) return this.annotatingRef(e, n);
    const { initial: i, name: r } = s,
      o = this.annotating(i.node, i.base),
      l = this.dynamicLookup(r, (c, d) => this.annotating(c, d)),
      a = this.scope;
    return (c, d) => {
      for (let u = 0; u < a.length; u++) {
        const h = l(a[u]);
        if (h !== null) return h(c, d);
      }
      return o(c, d);
    };
  }
}
const Pl = new Set([
    "$schema",
    "$comment",
    "title",
    "description",
    "default",
    "examples",
    "deprecated",
    "readOnly",
    "writeOnly",
    "$defs",
    "definitions",
    "contentEncoding",
    "contentMediaType",
    "minContains",
    "maxContains",
    "$vocabulary",
  ]),
  jh = [
    "propertyNames",
    "minProperties",
    "maxProperties",
    "dependentRequired",
    "dependentSchemas",
    "dependencies",
  ],
  Fh = new Set([
    "properties",
    "patternProperties",
    "additionalProperties",
    "prefixItems",
    "items",
    "additionalItems",
    "contains",
    "minContains",
    "maxContains",
    "allOf",
    "anyOf",
    "oneOf",
    "if",
    "then",
    "else",
    "$ref",
    "$dynamicRef",
    "dependentSchemas",
    "unevaluatedProperties",
    "unevaluatedItems",
  ]);
function Uh(t, e) {
  const n = [];
  for (const s of t) {
    if (!N(s) || !Object.hasOwn(s, "const")) return;
    for (const i of Object.keys(s)) if (i !== "const" && !Pl.has(i)) return;
    if ((typeof s.const == "object" && s.const !== null) || (e && n.includes(s.const))) return;
    n.push(s.const);
  }
  return Ar(n);
}
function zh(t) {
  const e = [],
    n = [];
  for (const s of t) {
    const i = qh.get(s);
    i === void 0 ? n.push(s) : e.push(i);
  }
  return e.length === 0 ? vl(n) : Yp(ml(e), n);
}
const qh = new Map([...ei].map(([t, e]) => [e, t]));
function Bh(t, e) {
  const n = t.properties;
  if (t.type !== "object" || !Array.isArray(t.required) || !t.required.includes(e)) return;
  const s = N(n) ? n[e] : void 0;
  if (!(!N(s) || !Object.hasOwn(s, "const")))
    return typeof s.const == "object" && s.const !== null ? void 0 : s.const;
}
function En(t) {
  return typeof t == "number" || typeof t == "bigint" ? t : void 0;
}
function Ae(t) {
  return typeof t == "number" ? t : void 0;
}
function Kt(t) {
  return N(t) ? Object.entries(t) : [];
}
class Wh {
  c;
  schema;
  memo = void 0;
  constructor(e, n) {
    (this.c = e), (this.schema = n), e.root();
  }
  errors(e) {
    const n = [];
    try {
      this.walk(this.schema, this.c.r.rootBase, e, "", n);
    } finally {
      this.memo = void 0;
    }
    return n.length === 0 && n.push({ path: "", keyword: "schema", message: "invalid" }), n;
  }
  ok(e, n, s) {
    return this.c.check(e, n)(s);
  }
  walk(e, n, s, i, r) {
    if (e === !0) return;
    if (e === !1) {
      r.push({ path: i, keyword: "false", message: "no value is allowed here" });
      return;
    }
    if (!N(e)) return;
    const o = this.c.r.baseFor(e, n);
    if (this.ok(e, o, s)) return;
    const l = r.length,
      a = (c, d, u = i) => {
        r.push({ path: u, keyword: c, message: d });
      };
    if (this.c.draft === "7" && typeof e.$ref == "string") {
      this.walkRef(e.$ref, o, s, i, r);
      return;
    }
    if (e.type !== void 0) {
      const c = Array.isArray(e.type) ? e.type : [e.type];
      if (!c.map((u) => (typeof u == "string" ? ei.get(u) : void 0) ?? vr).some((u) => u(s))) {
        a("type", `expected ${c.join(" or ")}, got ${Gh(s)}`);
        return;
      }
    }
    if (
      (Array.isArray(e.enum) && !Ar(e.enum)(s) && a("enum", `expected one of ${sa(e.enum)}`),
      Object.hasOwn(e, "const") &&
        !xl(e.const)(s) &&
        a("const", `expected ${JSON.stringify(e.const)}`),
      typeof s == "string" && e.type !== "bytes" && this.walkString(e, s, a),
      s instanceof Uint8Array && e.type === "bytes" && this.walkBytes(e, s, a),
      (typeof s == "number" || typeof s == "bigint") && this.walkNumber(e, s, a),
      xe(s) && this.walkObject(e, o, s, i, r, a),
      Array.isArray(s) && this.walkArray(e, o, s, i, r, a),
      Array.isArray(e.allOf))
    )
      for (const c of e.allOf) this.walk(c, o, s, i, r);
    if (
      (Array.isArray(e.anyOf) && this.walkUnion(e.anyOf, o, s, i, r, !1),
      Array.isArray(e.oneOf) && this.walkUnion(e.oneOf, o, s, i, r, !0),
      e.not !== void 0 && this.ok(e.not, o, s) && a("not", "must not match the schema in not"),
      e.if !== void 0)
    ) {
      const c = this.ok(e.if, o, s) ? e.then : e.else;
      c !== void 0 && this.walk(c, o, s, i, r);
    }
    typeof e.$ref == "string" && this.walkRef(e.$ref, o, s, i, r),
      r.length === l &&
        (e.unevaluatedProperties !== void 0 || e.unevaluatedItems !== void 0) &&
        this.walkUnevaluated(e, o, s, i, r),
      r.length === l &&
        typeof e.$dynamicRef == "string" &&
        a("$dynamicRef", "does not match the dynamically referenced schema");
  }
  walkRef(e, n, s, i, r) {
    const o = this.c.r.resolve(e, n);
    if (o.node === !1 && this.c.r.isUnresolved(e, n)) {
      r.push({ path: i, keyword: "$ref", message: `unresolved reference ${e}` });
      return;
    }
    if (!N(o.node) || typeof s != "object" || s === null) {
      this.walk(o.node, o.base, s, i, r);
      return;
    }
    this.memo ??= new Map();
    let l = this.memo.get(o.node);
    const a = l?.get(s);
    if (a !== void 0 && a.path === i) {
      r.push(...a.errors);
      return;
    }
    const c = [];
    this.walk(o.node, o.base, s, i, c),
      l === void 0 && ((l = new Map()), this.memo.set(o.node, l)),
      l.set(s, { path: i, errors: c }),
      r.push(...c);
  }
  walkString(e, n, s) {
    const i = sr(n);
    typeof e.minLength == "number" &&
      i < e.minLength &&
      s("minLength", `expected at least ${e.minLength} characters`),
      typeof e.maxLength == "number" &&
        i > e.maxLength &&
        s("maxLength", `expected at most ${e.maxLength} characters`),
      typeof e.pattern == "string" &&
        !ct(e.pattern).test(n) &&
        s("pattern", `expected to match ${e.pattern}`);
    const r = this.c.formats,
      o =
        r !== void 0 && typeof e.format == "string" && Object.hasOwn(r, e.format)
          ? r[e.format]
          : void 0;
    o !== void 0 && !o(n) && s("format", `expected format ${e.format}`);
  }
  walkBytes(e, n, s) {
    typeof e.minLength == "number" &&
      n.length < e.minLength &&
      s("minLength", `expected at least ${e.minLength} bytes`),
      typeof e.maxLength == "number" &&
        n.length > e.maxLength &&
        s("maxLength", `expected at most ${e.maxLength} bytes`);
  }
  walkNumber(e, n, s) {
    const { minimum: i, maximum: r, exclusiveMinimum: o, exclusiveMaximum: l, multipleOf: a } = e;
    Cn(i) && n < i && s("minimum", `expected >= ${i}`),
      Cn(r) && n > r && s("maximum", `expected <= ${r}`),
      Cn(o) && n <= o && s("exclusiveMinimum", `expected > ${o}`),
      Cn(l) && n >= l && s("exclusiveMaximum", `expected < ${l}`),
      Cn(a) && !yl(n, a) && s("multipleOf", `expected a multiple of ${a}`);
  }
  walkObject(e, n, s, i, r, o) {
    const l = N(e.properties) ? e.properties : {},
      a = Array.isArray(e.required) ? e.required : [];
    for (const h of a) {
      if (typeof h != "string") continue;
      const g = s[h] === void 0 && Object.hasOwn(l, h) && this.ok(l[h], n, void 0);
      (!Object.hasOwn(s, h) || (s[h] === void 0 && !g)) && o("required", "missing", ze(i, h));
    }
    for (const h of Object.keys(l))
      Object.hasOwn(s, h) && s[h] !== void 0 && this.walk(l[h], n, s[h], ze(i, h), r);
    const c = N(e.patternProperties) ? Object.entries(e.patternProperties) : [];
    for (const h of Object.keys(s)) {
      let g = Object.hasOwn(l, h);
      for (const [b, y] of c) ct(b).test(h) && ((g = !0), this.walk(y, n, s[h], ze(i, h), r));
      !g &&
        e.additionalProperties !== void 0 &&
        (e.additionalProperties === !1
          ? o("additionalProperties", "unknown field", ze(i, h))
          : this.walk(e.additionalProperties, n, s[h], ze(i, h), r)),
        e.propertyNames !== void 0 &&
          !this.ok(e.propertyNames, n, h) &&
          o("propertyNames", "invalid property name", ze(i, h));
    }
    const d = Object.keys(s).length;
    typeof e.minProperties == "number" &&
      d < e.minProperties &&
      o("minProperties", `expected at least ${e.minProperties} properties`),
      typeof e.maxProperties == "number" &&
        d > e.maxProperties &&
        o("maxProperties", `expected at most ${e.maxProperties} properties`);
    const u = {
      ...(this.c.draft === "7" || !N(e.dependentRequired) ? {} : e.dependentRequired),
      ...(N(e.dependencies) ? e.dependencies : {}),
    };
    for (const [h, g] of Object.entries(u))
      if (Object.hasOwn(s, h))
        if (!Array.isArray(g)) this.walk(g, n, s, i, r);
        else
          for (const b of g)
            Object.hasOwn(s, b) ||
              o("dependentRequired", `required when ${h} is present`, ze(i, b));
    if (this.c.draft !== "7" && N(e.dependentSchemas))
      for (const [h, g] of Object.entries(e.dependentSchemas))
        Object.hasOwn(s, h) && this.walk(g, n, s, i, r);
  }
  walkArray(e, n, s, i, r, o) {
    let l = [],
      a;
    Array.isArray(e.items)
      ? ((l = e.items), (a = e.additionalItems))
      : (this.c.draft !== "7" && Array.isArray(e.prefixItems) && (l = e.prefixItems),
        (a = e.items));
    for (let c = 0; c < s.length; c++) {
      const d = c < l.length ? l[c] : a;
      d !== void 0 && this.walk(d, n, s[c], `${i}/${c}`, r);
    }
    if (
      (typeof e.minItems == "number" &&
        s.length < e.minItems &&
        o("minItems", `expected at least ${e.minItems} items`),
      typeof e.maxItems == "number" &&
        s.length > e.maxItems &&
        o("maxItems", `expected at most ${e.maxItems} items`),
      e.uniqueItems === !0 && !kl(s) && o("uniqueItems", "expected unique items"),
      e.contains !== void 0)
    ) {
      const c = this.c.draft === "7",
        d = c || typeof e.minContains != "number" ? 1 : e.minContains,
        u = c || typeof e.maxContains != "number" ? Number.POSITIVE_INFINITY : e.maxContains;
      bl(this.c.check(e.contains, n), d, u)(s) || o("contains", Hh(d, u));
    }
  }
  walkUnion(e, n, s, i, r, o) {
    const l = e.filter((u) => this.ok(u, n, s)).length;
    if (l === 1 || (!o && l > 0)) return;
    const a = o ? "oneOf" : "anyOf";
    if (l > 1) {
      r.push({ path: i, keyword: a, message: "matches more than one alternative" });
      return;
    }
    const c = this.tagOf(e, n);
    if (c !== void 0 && xe(s)) {
      const u = c.values.indexOf(s[c.key]);
      u < 0
        ? r.push({ path: ze(i, c.key), keyword: a, message: `expected one of ${sa(c.values)}` })
        : this.walk(e[u], n, s, i, r);
      return;
    }
    let d;
    for (const u of e) {
      const h = [];
      if ((this.walk(u, n, s, i, h), h.length === 0)) continue;
      const g = xe(s) ? this.declaredKeys(u, n, s) : 0;
      (d === void 0 ||
        g > d.declared ||
        (g === d.declared && h[0].path.length > d.errors[0].path.length)) &&
        (d = { errors: h, declared: g });
    }
    r.push(...(d?.errors ?? [{ path: i, keyword: a, message: "matches no alternative" }]));
  }
  declaredKeys(e, n, s) {
    const i =
        N(e) && typeof e.$ref == "string"
          ? this.c.r.resolve(e.$ref, this.c.r.baseFor(e, n)).node
          : e,
      r = N(i) && N(i.properties) ? i.properties : {};
    return Object.keys(s).filter((o) => Object.hasOwn(r, o)).length;
  }
  tagOf(e, n) {
    const s = e.map((r) =>
        N(r) && typeof r.$ref == "string"
          ? this.c.r.resolve(r.$ref, this.c.r.baseFor(r, n)).node
          : r,
      ),
      i = s[0];
    if (!(!N(i) || !N(i.properties)))
      for (const r of Object.keys(i.properties)) {
        const o = s.map((a) => {
          const c = N(a) && N(a.properties) ? a.properties[r] : void 0;
          return N(c) ? c.const : void 0;
        });
        if (
          o.every((a) => a !== void 0 && (typeof a != "object" || a === null)) &&
          new Set(o).size === o.length
        )
          return { key: r, values: o };
      }
  }
  walkUnevaluated(e, n, s, i, r) {
    const { unevaluatedProperties: o, unevaluatedItems: l, $id: a, ...c } = e,
      d = ns();
    if ((this.c.annotating(c, n)(s, d), xe(s) && o !== void 0 && !d.allProps))
      for (const u of Object.keys(s))
        d.props?.has(u) ||
          (o === !1
            ? r.push({ path: ze(i, u), keyword: "unevaluatedProperties", message: "unknown field" })
            : this.walk(o, n, s[u], ze(i, u), r));
    if (Array.isArray(s) && l !== void 0 && !d.allItems)
      for (let u = d.items; u < s.length; u++)
        d.indexes?.has(u) ||
          (l === !1
            ? r.push({ path: `${i}/${u}`, keyword: "unevaluatedItems", message: "unexpected item" })
            : this.walk(l, n, s[u], `${i}/${u}`, r));
  }
}
const Fi = 20;
function sa(t) {
  return t.length <= Fi
    ? JSON.stringify(t)
    : `${JSON.stringify(t.slice(0, Fi)).slice(0, -1)}, ... and ${t.length - Fi} more]`;
}
function Hh(t, e) {
  return e === Number.POSITIVE_INFINITY
    ? `expected at least ${t} matching ${t === 1 ? "item" : "items"}`
    : t === 0
      ? `expected at most ${e} matching ${e === 1 ? "item" : "items"}`
      : `expected between ${t} and ${e} matching items`;
}
function Cn(t) {
  return typeof t == "number" || typeof t == "bigint";
}
function ze(t, e) {
  return `${t}/${String(e).replace(/~/g, "~0").replace(/\//g, "~1")}`;
}
function Gh(t) {
  return t === null
    ? "null"
    : Array.isArray(t)
      ? "array"
      : t instanceof Uint8Array
        ? "bytes"
        : typeof t == "bigint"
          ? "bigint"
          : typeof t == "number" && Number.isInteger(t)
            ? "integer"
            : typeof t == "number" && !Number.isFinite(t)
              ? String(t)
              : typeof t;
}
function Kh(t, e = Vh) {
  const n = Jh(t, e);
  return e.coerce === !0 ? new Yh(t, e, n) : new Rl(t, e, n);
}
const Vh = Object.freeze({});
class Rl {
  check;
  schema;
  options;
  explainer = void 0;
  constructor(e, n, s) {
    (this.check = s), (this.schema = e), (this.options = n);
  }
  errors(e) {
    return this.check(e)
      ? []
      : ((this.explainer ??= new Wh(_r(this.schema, this.options), this.schema)),
        this.explainer.errors(e));
  }
  validate(e) {
    return this.check(e) ? { ok: !0, value: e } : { ok: !1, errors: this.errors(e) };
  }
}
class Yh extends Rl {
  coercer = void 0;
  coerce(e) {
    return (
      (this.coercer ??= new bh(_r(this.schema, this.options), this.schema)), this.coercer.coerce(e)
    );
  }
  parse(e) {
    return this.validate(this.coerce(e));
  }
}
function Jh(t, e) {
  return _r(t, e).root();
}
function _r(t, e) {
  const n = new na(t, e, !1);
  try {
    return n.root(), n;
  } catch (s) {
    if (s !== Cl) throw s;
    return new na(t, e, !0);
  }
}
const Qh = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31],
  Xh = /^(\d\d\d\d)-(\d\d)-(\d\d)$/;
function Zh(t) {
  return t % 4 === 0 && (t % 100 !== 0 || t % 400 === 0);
}
function $l(t) {
  const e = Xh.exec(t);
  if (!e) return !1;
  const n = +e[1],
    s = +e[2],
    i = +e[3];
  return s >= 1 && s <= 12 && i >= 1 && i <= (s === 2 && Zh(n) ? 29 : Qh[s]);
}
const ef = /^(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:([Zz])|([+-])(\d\d):(\d\d))?$/;
function Ol(t, e = !0) {
  const n = ef.exec(t);
  if (!n || (e && !n[4] && !n[5])) return !1;
  const s = +n[1],
    i = +n[2],
    r = +n[3];
  if (s > 23 || i > 59 || r > 60) return !1;
  if (n[5]) {
    const d = +n[6],
      u = +n[7];
    if (d > 23 || u > 59) return !1;
  }
  if (r < 60) return !0;
  const o = n[5] === "-" ? -1 : 1,
    l = +(n[6] || 0),
    a = +(n[7] || 0);
  return (((s * 60 + i - o * (l * 60 + a)) % 1440) + 1440) % 1440 === 1439;
}
function tf(t) {
  const e = t.split(/T/i);
  return e.length === 2 && $l(e[0]) && Ol(e[1]);
}
const nf =
  /^P((\d+Y(\d+M(\d+D)?)?|\d+M(\d+D)?|\d+D)(T(\d+H(\d+M(\d+S)?)?|\d+M(\d+S)?|\d+S))?|T(\d+H(\d+M(\d+S)?)?|\d+M(\d+S)?|\d+S)|\d+W)$/;
function sf(t) {
  return nf.test(t);
}
const rf =
  /^(?:[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*|"(?:[^"\\]|\\[\x20-\x7e])*")@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*|\[(?:IPv6:[a-f0-9:]+|(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3})\])$/i;
function of(t) {
  return rf.test(t);
}
const af = /^(?!-).*(?<!-)$/,
  lf = /^(?!..--)/,
  cf = /^[a-zA-Z0-9-]*$/,
  Er = /[^\p{ASCII}]/u,
  df = /[0-9]/,
  uf = /[\u{0660}-\u{0669}]/u,
  pf = /[\u{06f0}-\u{06f9}]/u,
  hf = /[\u{002e}\u{002c}\u{003a}\u{002f}]/u,
  ff = /[\u{002d}\u{002b}]/u,
  Ll = /\p{Mn}/u,
  mf = /\p{Mc}/u,
  gf = /[\p{Mn}\p{Mc}\p{Me}]/u,
  Ml = /\p{L}/u,
  yf = /\p{Nd}/u,
  wf = /\p{Script=Greek}/u,
  Nl = /\p{Script=Hebrew}/u,
  bf = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
  kf = /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Mandaic}]/u,
  ia =
    /[\u{094d}\u{09cd}\u{0a4d}\u{0acd}\u{0b4d}\u{0bcd}\u{0c4d}\u{0ccd}\u{0d3b}\u{0d3c}\u{0d4d}\u{0dca}\u{1b44}\u{1baa}\u{1bab}\u{a9c0}\u{11046}\u{1107f}\u{110b9}\u{11133}\u{11134}\u{111c0}\u{11235}\u{1134d}\u{11442}\u{114c2}\u{115bf}\u{1163f}\u{116b6}\u{11c3f}\u{11d44}\u{11d45}]/u,
  xf = /[\u{0640}\u{07fa}\u{302e}\u{302f}\u{3031}\u{3032}\u{3033}\u{3034}\u{3035}\u{303b}]/u,
  vf = /[\u{00b7}\u{0375}\u{05f3}\u{05f4}\u{200c}\u{200d}\u{30fb}]/u,
  Tf = /[\u{00df}\u{03c2}\u{06fd}\u{06fe}\u{0f0b}\u{3007}]/u,
  Sf = new RegExp([df, pf].map((t) => t.source).join("|"), "u"),
  Af = new RegExp([Ml, ff, hf, yf, Ll, mf, vf, Tf].map((t) => t.source).join("|"), "u");
function If(t) {
  return af.test(t) && lf.test(t) && cf.test(t);
}
const Le = 36,
  $n = 1,
  Hn = 26,
  _f = 38,
  Ef = 700,
  Dl = 72,
  jl = 128;
function Ui() {
  throw null;
}
function Fl(t) {
  return t.toLowerCase().startsWith("xn--");
}
function Ul(t, e, n) {
  (t = n ? Math.floor(t / Ef) : t >> 1), (t += Math.floor(t / e));
  let s = 0;
  for (; t > ((Le - $n) * Hn) >> 1; ) (t = Math.floor(t / (Le - $n))), (s += Le);
  return s + Math.floor(((Le - $n + 1) * t) / (t + _f));
}
function zl(t) {
  const e = [];
  let n = jl,
    s = 0,
    i = Dl;
  const r = t.lastIndexOf("-");
  if (r > 0)
    for (let l = 0; l < r; l++) {
      const a = t.charCodeAt(l);
      a >= 128 && Ui(), e.push(a);
    }
  let o = r < 0 ? 0 : r + 1;
  for (; o < t.length; ) {
    const l = s;
    let a = 1,
      c = Le;
    for (;;) {
      o >= t.length && Ui();
      const u = t.charCodeAt(o++);
      let h;
      u >= 97 && u <= 122 ? (h = u - 97) : u >= 48 && u <= 57 ? (h = u - 48 + 26) : Ui(),
        (s += h * a);
      const g = c <= i ? $n : c >= i + Hn ? Hn : c - i;
      if (h < g) break;
      (a *= Le - g), (c += Le);
    }
    const d = e.length + 1;
    (i = Ul(s - l, d, l === 0)), (n += Math.floor(s / d)), (s %= d), e.splice(s, 0, n), s++;
  }
  return String.fromCodePoint(...e);
}
function ra(t) {
  return t < 26 ? String.fromCharCode(t + 97) : String.fromCharCode(t - 26 + 48);
}
const Cf = new RegExp(Er.source, "gu");
function Pf(t) {
  const e = t.replace(Cf, ""),
    n = e.length,
    s = n > 0 ? [e, "-"] : [],
    i = Array.from(t, (c) => c.codePointAt(0));
  let r = jl,
    o = 0,
    l = Dl,
    a = n;
  for (; a < i.length; ) {
    let c = 1 / 0;
    for (const d of i) d >= r && d < c && (c = d);
    (o += (c - r) * (a + 1)), (r = c);
    for (const d of i)
      if ((d < r && o++, d === r)) {
        let u = o;
        for (let h = Le; ; h += Le) {
          const g = h <= l ? $n : h >= l + Hn ? Hn : h - l;
          if (u < g) break;
          const b = g + ((u - g) % (Le - g));
          s.push(ra(b)), (u = Math.floor((u - g) / (Le - g)));
        }
        s.push(ra(u)), (l = Ul(o, a + 1, a === n)), (o = 0), a++;
      }
    o++, r++;
  }
  return s.join("");
}
const Rf = /^(?:R|AL|AN|EN|ES|CS|ET|ON|BN|NSM)$/,
  oa = /^(?:L|EN|ES|CS|ET|ON|BN|NSM)$/,
  $f = /^(?:R|AL|AN)$/;
function Of(t) {
  if (Fl(t))
    try {
      return rr(zl(t.slice(4).toLowerCase()));
    } catch {
      return !1;
    }
  return rr(t);
}
function ql(t) {
  const e = String.fromCodePoint(t);
  return Sf.test(e)
    ? "EN"
    : uf.test(e)
      ? "AN"
      : Ll.test(e)
        ? "NSM"
        : Nl.test(e)
          ? "R"
          : kf.test(e)
            ? "AL"
            : Ml.test(e)
              ? "L"
              : "ON";
}
function rr(t) {
  for (const e of t) if ($f.test(ql(e.codePointAt(0)))) return !0;
  return !1;
}
function Bl(t) {
  let e = !1,
    n = oa,
    s = !1,
    i = !1,
    r = !0;
  for (const o of t) {
    const l = ql(o.codePointAt(0));
    if (r) {
      if (l !== "L" && l !== "R" && l !== "AL") return !1;
      (e = l === "R" || l === "AL"), (n = e ? Rf : oa), (r = !1);
    }
    if (!n.test(l)) return !1;
    l === "EN" ? (s = !0) : l === "AN" && (i = !0);
  }
  return !(e && s && i);
}
function Lf(t) {
  return Er.test(t) && Pf(t).length + 4 > 63;
}
function Mf(t) {
  return t[0] === "-" || t[t.length - 1] === "-" ? !0 : t.slice(2).join("").startsWith("--");
}
function Wl(t) {
  if (Lf(t) || (rr(t) && !Bl(t))) return !1;
  const e = [...t],
    n = e.map((r) => r.codePointAt(0)),
    s = n.length;
  if (Mf(e) || gf.test(e[0])) return !1;
  let i = !1;
  for (let r = 0; r < s; r++) {
    const o = n[r],
      l = e[r];
    if (xf.test(l) || !Af.test(l)) return !1;
    bf.test(l) && (i = !0);
    const a = n[r - 1],
      c = n[r + 1];
    switch (o) {
      case 183:
        if (a !== 108 || c !== 108) return !1;
        break;
      case 885:
        if (!c || !wf.test(e[r + 1])) return !1;
        break;
      case 1523:
      case 1524:
        if (!a || !Nl.test(e[r - 1])) return !1;
        break;
      case 8204:
        if (!a || (a < 128 && !ia.test(e[r - 1]))) return !1;
        break;
      case 8205:
        if (!a || !ia.test(e[r - 1])) return !1;
        break;
    }
  }
  return !(t.includes("・") && !i);
}
function Hl(t) {
  if (!Fl(t)) return !1;
  try {
    const e = t.slice(4).toLowerCase();
    if (e.lastIndexOf("-") === 0) return !1;
    const n = zl(e);
    return Er.test(n) ? Wl(n) : !1;
  } catch {
    return !1;
  }
}
function Nf(t) {
  return t.length > 0 && t.length <= 63;
}
function Df(t) {
  return Nf(t) && (Hl(t) || If(t));
}
function jf(t) {
  return t.length === 0 || t.length > 253 || t.charCodeAt(t.length - 1) === 46
    ? !1
    : t.split(".").every((e) => Df(e));
}
function Ff(t) {
  return t.length > 0 && t.length <= 63;
}
function Uf(t) {
  return Ff(t) && (Hl(t) || Wl(t));
}
function zf(t) {
  return t
    .replace(/[\uff01-\uff5e]/g, (e) => String.fromCharCode(e.charCodeAt(0) - 65248))
    .normalize("NFC")
    .replace(/[\u00ad\u034f\u180b-\u180d\u200b\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu, "")
    .replace(/[\u002E\u3002\uFF0E\uFF61]/g, ".");
}
function qf(t) {
  if (t.length === 0 || t.includes(" ")) return !1;
  const e = zf(t);
  if (e.length > 253) return !1;
  const n = e.split("."),
    s = n.some((i) => Of(i));
  return n.every((i) => Uf(i) && (!s || Bl(i)));
}
function Bf(t) {
  return jf(t);
}
const Wf =
  /^(?:[A-Za-z0-9!#$%&'*+/=?^_`{|}~\u{0080}-\u{10FFFF}-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~\u{0080}-\u{10FFFF}-]+)*|"(?:[^"\\]|\\.)*")@[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})(?<!-)(?:\.[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})(?<!-))*$/iu;
function Hf(t) {
  return Wf.test(t.normalize("NFC"));
}
function Gf(t) {
  return qf(t);
}
const Kf = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
function Vf(t) {
  return Kf.test(t);
}
const Yf =
  /^(?:(?:(?:[0-9a-f]{1,4}:){6}|::(?:[0-9a-f]{1,4}:){5}|(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){4}|(?:(?:[0-9a-f]{1,4}:)?[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){3}|(?:(?:[0-9a-f]{1,4}:){0,2}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){2}|(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?::[0-9a-f]{1,4}:|(?:(?:[0-9a-f]{1,4}:){0,4}[0-9a-f]{1,4})?::)(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})?::[0-9a-f]{1,4}|(?:(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::)$/i;
function Jf(t) {
  return Yf.test(t);
}
const Qf = 2048,
  Xf = /\[[vV][0-9a-fA-F]+\.[^\]]+\]/,
  Zf = /[\x00-\x20<>^`{|}\\]/,
  em = /%(?![0-9a-fA-F]{2})/;
function tm(t) {
  return t.length < Qf ? t.replace(Xf, "[::1]") : t;
}
function nm(t) {
  return Zf.test(t) || em.test(t) ? !1 : URL.canParse(tm(t));
}
const sm = /[\x00-\x20\x7F\\]|%(?![0-9a-fA-F]{2})/,
  im = /^[a-zA-Z][a-zA-Z0-9+\-.]*\/\//;
function rm(t) {
  return !sm.test(t) && !im.test(t) && URL.canParse(t, "http://example.com");
}
const om = /^(?:\/(?:[^~/]|~0|~1)*)*$/;
function am(t) {
  return om.test(t);
}
const lm = /^#(?:\/(?:[a-z0-9_\-.!$&'()*+,;:=@]|%[0-9a-f]{2}|~0|~1)*)*$/i;
function cm(t) {
  return lm.test(t);
}
function dm(t) {
  try {
    return new RegExp(t, "u"), !0;
  } catch {
    return !1;
  }
}
const um = /^(?:0|[1-9][0-9]*)(?:#|(?:\/(?:[^~/]|~0|~1)*)*)$/;
function pm(t) {
  return um.test(t);
}
const hm =
  /^[a-z][a-z0-9+\-.]*:(?:\/\/(?:(?:[-a-z0-9._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:[\da-f]{1,4}:){6}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|::(?:[\da-f]{1,4}:){5}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:[\da-f]{1,4})?::(?:[\da-f]{1,4}:){4}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,1}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){3}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,2}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){2}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,3}[\da-f]{1,4})?::[\da-f]{1,4}:(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,4}[\da-f]{1,4})?::(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,5}[\da-f]{1,4})?::[\da-f]{1,4}|(?:(?:[\da-f]{1,4}:){0,6}[\da-f]{1,4})?::)|v[0-9a-f]+\.[-a-z0-9._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[-a-z0-9._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?(?:\?(?:[-a-z0-9._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[-a-z0-9._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?$/i;
function fm(t) {
  return hm.test(t);
}
const mm =
  /^(?:[a-z][a-z0-9+\-.]*:(?:\/\/(?:(?:[-a-z0-9._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:[\da-f]{1,4}:){6}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|::(?:[\da-f]{1,4}:){5}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:[\da-f]{1,4})?::(?:[\da-f]{1,4}:){4}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,1}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){3}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,2}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){2}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,3}[\da-f]{1,4})?::[\da-f]{1,4}:(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,4}[\da-f]{1,4})?::(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,5}[\da-f]{1,4})?::[\da-f]{1,4}|(?:(?:[\da-f]{1,4}:){0,6}[\da-f]{1,4})?::)|v[0-9a-f]+\.[-a-z0-9._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[-a-z0-9._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:\/\/(?:(?:[-a-z0-9._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\[(?:(?:(?:[\da-f]{1,4}:){6}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|::(?:[\da-f]{1,4}:){5}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:[\da-f]{1,4})?::(?:[\da-f]{1,4}:){4}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,1}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){3}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,2}[\da-f]{1,4})?::(?:[\da-f]{1,4}:){2}(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,3}[\da-f]{1,4})?::[\da-f]{1,4}:(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,4}[\da-f]{1,4})?::(?:[\da-f]{1,4}:[\da-f]{1,4}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))|(?:(?:[\da-f]{1,4}:){0,5}[\da-f]{1,4})?::[\da-f]{1,4}|(?:(?:[\da-f]{1,4}:){0,6}[\da-f]{1,4})?::)|v[0-9a-f]+\.[-a-z0-9._~!$&'()*+,;=:]+)\]|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|(?:[-a-z0-9._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\d*)?(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\/(?:(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[-a-z0-9._~!$&'()*+,;=@]|%[0-9a-f]{2})+(?:\/(?:[-a-z0-9._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?)(?:\?(?:[-a-z0-9._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[-a-z0-9._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?$/i;
function gm(t) {
  return mm.test(t);
}
const ym =
  /^(?:(?:[^\x00-\x20"<>%\\^`{|}\x7f]|%[0-9a-f]{2})|\{[+#./;?&=,!@|]?(?:[a-z0-9_]|%[0-9a-f]{2})+(?:\.(?:[a-z0-9_]|%[0-9a-f]{2})+)*(?::[1-9]\d{0,3}|\*)?(?:,(?:[a-z0-9_]|%[0-9a-f]{2})+(?:\.(?:[a-z0-9_]|%[0-9a-f]{2})+)*(?::[1-9]\d{0,3}|\*)?)*\})*$/i;
function wm(t) {
  return ym.test(t);
}
function bm(t) {
  return URL.canParse(t);
}
const km = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function xm(t) {
  return km.test(t);
}
const vm = Object.freeze({
    date: $l,
    "date-time": tf,
    duration: sf,
    email: of,
    hostname: Bf,
    "idn-email": Hf,
    "idn-hostname": Gf,
    ipv4: Vf,
    ipv6: Jf,
    iri: nm,
    "iri-reference": rm,
    "json-pointer": am,
    "json-pointer-uri-fragment": cm,
    regex: dm,
    "relative-json-pointer": pm,
    time: Ol,
    uri: fm,
    "uri-reference": gm,
    "uri-template": wm,
    url: bm,
    uuid: xm,
  }),
  aa = new WeakMap();
function Tm(t) {
  const e = aa.get(t);
  if (e) return e;
  const n = Kh(t, { formats: vm, coerce: !0, unresolvedRefs: "reject" });
  return aa.set(t, n), n;
}
function Sm(t) {
  return t === ""
    ? "root"
    : t
        .slice(1)
        .split("/")
        .map((e) => e.replace(/~1/g, "/").replace(/~0/g, "~"))
        .join(".");
}
function Am(t, e) {
  if (e.argumentsError)
    throw new Error(`Invalid arguments for tool "${e.name}": ${e.argumentsError}`);
  const n = Tm(t.parameters).parse(structuredClone(e.arguments));
  if (n.ok) return n.value;
  const s = n.errors.map((r) => `  - ${Sm(r.path)}: ${r.message}`).join(`
`),
    i = `Validation failed for tool "${e.name}":
${s}

Received arguments:
${JSON.stringify(e.arguments, null, 2)}`;
  throw new Error(i);
}
function Cr() {
  throw new Error(
    "No default stream function configured. Pass streamFn explicitly or call setDefaultStreamFn().",
  );
}
const Im = { attribution: Op };
async function _m(t, e, n, s, i, r) {
  const o = Kl(e, t),
    l = [...o],
    a = { ...e, messages: [...e.messages, ...o] };
  await s({ type: "agent_start" }), await s({ type: "turn_start" });
  for (const c of o)
    await s({ type: "message_start", message: c }), await s({ type: "message_end", message: c });
  return await Gl(a, l, n, i, s, r ?? Cr()), l;
}
async function Em(t, e, n, s, i) {
  if (t.messages.length === 0) throw new Error("Cannot continue: no messages in context");
  if (t.messages[t.messages.length - 1].role === "assistant")
    throw new Error("Cannot continue from message role: assistant");
  const r = [],
    o = { ...t };
  return (
    await n({ type: "agent_start" }),
    await n({ type: "turn_start" }),
    await Gl(o, r, e, s, n, i ?? Cr()),
    r
  );
}
async function Gl(t, e, n, s, i, r) {
  let o = t,
    l = n,
    a,
    c = !1,
    d = (await l.getSteeringMessages?.()) || [];
  for (;;) {
    let u = !0;
    for (; u || d.length > 0; ) {
      let g = [];
      if (a) {
        const _ = await l.prepareNextTurn?.(a);
        _ &&
          ((o = _.context ?? o),
          (g = _.messages ?? []),
          (l = {
            ...l,
            model: _.model ?? l.model,
            reasoning:
              _.thinkingLevel === void 0
                ? l.reasoning
                : _.thinkingLevel === "off"
                  ? void 0
                  : _.thinkingLevel,
          })),
          d.length === 0 && (d = (await l.getSteeringMessages?.()) || []),
          await i({ type: "turn_start" });
      }
      for (const _ of Kl(o, [...g, ...d]))
        await i({ type: "message_start", message: _ }),
          await i({ type: "message_end", message: _ }),
          o.messages.push(_),
          e.push(_);
      d = [];
      const b = await l.prepareRequest?.(
        { context: o, model: l.model, thinkingLevel: l.reasoning ?? "off" },
        s,
      );
      b &&
        ((o = b.context ?? o),
        (l = {
          ...l,
          model: b.model ?? l.model,
          reasoning:
            b.thinkingLevel === void 0
              ? l.reasoning
              : b.thinkingLevel === "off"
                ? void 0
                : b.thinkingLevel,
        }));
      const y = await Pm(o, l, s, i, r);
      if ((e.push(y), y.stopReason === "error" || y.stopReason === "aborted")) {
        (a = { message: y, toolResults: [], context: o, newMessages: e }),
          await l.finishTurn?.(a, s),
          await i({ type: "turn_end", message: y, toolResults: [] }),
          await i({ type: "agent_end", messages: e });
        return;
      }
      const f = y.content.filter((_) => _.type === "toolCall"),
        k = [];
      if (((u = !1), f.length > 0)) {
        const _ = y.stopReason === "length" ? await Rm(f, i) : await $m(o, y, l, s, i);
        k.push(..._.messages), (u = !_.terminate);
        for (const P of k) o.messages.push(P), e.push(P);
      }
      a = { message: y, toolResults: k, context: o, newMessages: e };
      const T = await l.finishTurn?.(a, s);
      if ((await i({ type: "turn_end", message: y, toolResults: k }), T?.action === "end")) {
        await i({ type: "agent_end", messages: e });
        return;
      }
      (c = T?.action === "continue"),
        (d = (await l.getSteeringMessages?.()) || []),
        (u || d.length > 0) && (c = !1);
    }
    const h = (await l.getFollowUpMessages?.()) || [];
    if (h.length > 0) {
      (c = !1), (d = h);
      continue;
    }
    if (c) {
      c = !1;
      continue;
    }
    break;
  }
  await i({ type: "agent_end", messages: e });
}
function Kl(t, e) {
  let n = -1;
  for (let d = e.length - 1; d >= 0; d--)
    if (e[d].role === "system") {
      n = d;
      break;
    }
  const s = e[n],
    i = s ? e.map((d, u) => (u === n ? zi(s, Cm) : d)) : e,
    r = jp(nl([...t.messages, ...i]), (t.tools ?? []).map(ln)),
    o = r.toolsAdded.length === 0 && r.toolsRemoved.length === 0;
  if (s)
    return o && !s.toolsAdded?.length && !s.toolsRemoved?.length
      ? e
      : i.map((d, u) => (u === n ? zi(s, r) : d));
  if (o) return e;
  const l = zi({ role: "system", content: "", timestamp: Date.now() }, r),
    a = e.findIndex((d) => d.role !== "system"),
    c = a === -1 ? e.length : a;
  return [...e.slice(0, c), l, ...e.slice(c)];
}
const Cm = { toolsAdded: [], toolsRemoved: [] };
function zi(t, { toolsAdded: e, toolsRemoved: n }) {
  const { toolsAdded: s, toolsRemoved: i, ...r } = t;
  return {
    ...r,
    ...(e.length > 0 ? { toolsAdded: e } : {}),
    ...(n.length > 0 ? { toolsRemoved: n } : {}),
  };
}
async function Pm(t, e, n, s, i) {
  let r = t.messages;
  e.transformContext && (r = await e.transformContext(r, n));
  const __p1c = await __piP1Run("context", { messages: r, context: t, sessionId: s && s.sessionId || "" });
  if (__p1c.patches.length && __p1c.ctx.messages) r = __p1c.ctx.messages;
  let o = await e.convertToLlm(r);
  const __p1cs = await __piP1Run("context_with_system", { context: { messages: o, system: e.systemPrompt || "" }, messages: o, sessionId: s && s.sessionId || "" });
  if (__p1cs.patches.length && __p1cs.ctx.context && Array.isArray(__p1cs.ctx.context.messages)) o = __p1cs.ctx.context.messages;
    l = Mp({ messages: o }),
    a = (e.getApiKey ? await e.getApiKey(e.model.provider) : void 0) || e.apiKey,
    c = await i(e.model, l, { ...e, apiKey: a, identity: Lp(Im, e.identity), signal: n }),
    d = async () => Object.assign(await c.result(), { thinkingLevel: e.reasoning ?? "off" });
  let u = null,
    h = !1;
  for await (const b of c)
    switch (b.type) {
      case "start":
        (u = b.partial),
          t.messages.push(u),
          (h = !0),
          await s({ type: "message_start", message: { ...u } });
        break;
      case "text_start":
      case "text_delta":
      case "text_end":
      case "thinking_start":
      case "thinking_delta":
      case "thinking_end":
      case "toolcall_start":
      case "toolcall_delta":
      case "toolcall_end":
        u &&
          ((u = b.partial),
          (t.messages[t.messages.length - 1] = u),
          await s({ type: "message_update", assistantMessageEvent: b, message: { ...u } }));
        break;
      case "done":
      case "error": {
        const y = await d();
        return (
          h ? (t.messages[t.messages.length - 1] = y) : t.messages.push(y),
          h || (await s({ type: "message_start", message: { ...y } })),
          await s({ type: "message_end", message: y }),
          y
        );
      }
    }
  const g = await d();
  return (
    h
      ? (t.messages[t.messages.length - 1] = g)
      : (t.messages.push(g), await s({ type: "message_start", message: { ...g } })),
    await s({ type: "message_end", message: g }),
    g
  );
}
async function Rm(t, e) {
  const n = [];
  for (const s of t) {
    await e({
      type: "tool_execution_start",
      toolCallId: s.id,
      toolName: s.name,
      args: s.arguments,
    });
    const i = {
      toolCall: s,
      result: Je(
        `Tool call "${s.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
      ),
      isError: !0,
    };
    await On(i, e);
    const r = Pr(i);
    await Rr(r, e), n.push(r);
  }
  return { messages: n, terminate: !1 };
}
async function $m(t, e, n, s, i) {
  const r = e.content.filter((l) => l.type === "toolCall"),
    o = r.some((l) => t.tools?.find((a) => a.name === l.name)?.executionMode === "sequential");
  return n.toolExecution === "sequential" || o ? Om(t, e, r, n, s, i) : Lm(t, e, r, n, s, i);
}
async function Om(t, e, n, s, i, r) {
  const o = [],
    l = [];
  for (const a of n) {
    await r({
      type: "tool_execution_start",
      toolCallId: a.id,
      toolName: a.name,
      args: a.arguments,
    });
    const c = await Yl(t, e, a, s, i);
    let d;
    if (c.kind === "immediate") d = { toolCall: a, result: c.result, isError: c.isError };
    else {
      const h = await Ql(c, i, Jl(a, r));
      d = await Xl(t, e, c, h, s, i);
    }
    await On(d, r);
    const u = Pr(d);
    if ((await Rr(u, r), o.push(d), l.push(u), i?.aborted)) break;
  }
  return { messages: l, terminate: Vl(o) };
}
async function Lm(t, e, n, s, i, r) {
  const o = [];
  for (const c of n) {
    await r({
      type: "tool_execution_start",
      toolCallId: c.id,
      toolName: c.name,
      args: c.arguments,
    });
    const d = await Yl(t, e, c, s, i);
    if (d.kind === "immediate") {
      const u = { toolCall: c, result: d.result, isError: d.isError };
      if ((await On(u, r), o.push(u), i?.aborted)) break;
      continue;
    }
    if (
      (o.push(async () => {
        if (i?.aborted) {
          const g = { toolCall: c, result: Je("Operation aborted"), isError: !0 };
          return await On(g, r), g;
        }
        const u = await Ql(d, i, Jl(c, r)),
          h = await Xl(t, e, d, u, s, i);
        return await On(h, r), h;
      }),
      i?.aborted)
    )
      break;
  }
  const l = await Promise.all(o.map((c) => (typeof c == "function" ? c() : Promise.resolve(c)))),
    a = [];
  for (const c of l) {
    const d = Pr(c);
    await Rr(d, r), a.push(d);
  }
  return { messages: a, terminate: Vl(l) };
}
function Vl(t) {
  return t.length > 0 && t.every((e) => e.result.terminate === !0);
}
function Mm(t, e) {
  if (!t.prepareArguments) return e;
  const n = t.prepareArguments(e.arguments);
  return n === e.arguments ? e : { ...e, arguments: n };
}
async function Yl(t, e, n, s, i, r = t.tools ?? []) {
  const o = r.find((l) => l.name === n.name);
  if (!o) return { kind: "immediate", result: Je(`Tool ${n.name} not found`), isError: !0 };
  try {
    const l = Mm(o, n);
    let a = Am(o, l);
    const __p1tc = await __piP1Run("tool_call", { toolCall: n, args: a, assistantMessage: e, context: t });
    if (__p1tc.control === "bail") {
      const d = Je((__p1tc.result && __p1tc.result.reason) || "tool_call blocked");
      if (__p1tc.result && __p1tc.result.terminate === true) d.terminate = !0;
      return { kind: "immediate", result: d, isError: !0 };
    }
    if (__p1tc.result && __p1tc.result.args && typeof __p1tc.result.args === "object") a = __p1tc.result.args;
    if (s.beforeToolCall) {
      const c = await s.beforeToolCall(
        { assistantMessage: e, toolCall: n, args: a, context: t },
        i,
      );
      if (i?.aborted) return { kind: "immediate", result: Je("Operation aborted"), isError: !0 };
      if (c?.block) {
        const d = Je(c.reason || "Tool execution was blocked");
        return (
          c.terminate === !0 && (d.terminate = !0), { kind: "immediate", result: d, isError: !0 }
        );
      }
    }
    return i?.aborted
      ? { kind: "immediate", result: Je("Operation aborted"), isError: !0 }
      : { kind: "prepared", toolCall: n, tool: o, args: a };
  } catch (l) {
    return {
      kind: "immediate",
      result: Je(l instanceof Error ? l.message : String(l)),
      isError: !0,
    };
  }
}
function Jl(t, e) {
  return (n) =>
    e({
      type: "tool_execution_update",
      toolCallId: t.id,
      toolName: t.name,
      args: t.arguments,
      partialResult: n,
    });
}
async function Ql(t, e, n) {
  const s = [];
  let i = !0;
  const r = performance.now(),
    o = () => Math.round(performance.now() - r);
  try {
    const l = await t.tool.execute(t.toolCall.id, t.args, e, (c) => {
        i && s.push(Promise.resolve(n(c)));
      }),
      a = o();
    return (i = !1), await Promise.all(s), { result: l, isError: l.isError === !0, durationMs: a };
  } catch (l) {
    const a = o();
    return (
      (i = !1),
      await Promise.all(s),
      { result: Je(l instanceof Error ? l.message : String(l)), isError: !0, durationMs: a }
    );
  } finally {
    i = !1;
  }
}
async function Xl(t, e, n, s, i, r) {
  let o = s.result,
    l = s.isError;
  if (i.afterToolCall)
    try {
      const a = await i.afterToolCall(
        {
          assistantMessage: e,
          toolCall: n.toolCall,
          args: n.args,
          result: o,
          isError: l,
          context: t,
        },
        r,
      );
      if (a) {
        const c = a.structuredContent ?? (a.content ? void 0 : o.structuredContent);
        (o = {
          ...o,
          content: a.content ?? o.content,
          details: a.details ?? o.details,
          usage: a.usage ?? o.usage,
          terminate: a.terminate ?? o.terminate,
        }),
          c === void 0 ? delete o.structuredContent : (o.structuredContent = c),
          (l = a.isError ?? l);
      }
    } catch (a) {
      (o = Je(a instanceof Error ? a.message : String(a))), (l = !0);
    }
  const __p1tr = await __piP1Run("tool_result", { toolCall: n.toolCall, result: o, isError: l, details: o && o.details, usage: o && o.usage, context: t });
  if (__p1tr.votes.length && __p1tr.result) {
    const x = __p1tr.result;
    if ("content" in x) o = Object.assign({}, o, { content: x.content });
    if ("details" in x) o = Object.assign({}, o, { details: x.details });
    if ("usage" in x) o = Object.assign({}, o, { usage: x.usage });
    if ("isError" in x) l = !!x.isError;
  }
  return { toolCall: n.toolCall, result: o, isError: l, durationMs: s.durationMs };
}
function Je(t) {
  return { content: [{ type: "text", text: t }], details: {} };
}
async function On(t, e) {
  await e({
    type: "tool_execution_end",
    toolCallId: t.toolCall.id,
    toolName: t.toolCall.name,
    result: t.result,
    isError: t.isError,
    ...(t.durationMs === void 0 ? {} : { durationMs: t.durationMs }),
  });
}
function Pr(t) {
  return {
    role: "toolResult",
    toolCallId: t.toolCall.id,
    toolName: t.toolCall.name,
    content: t.result.content ?? [],
    details: t.result.details,
    usage: t.result.usage,
    isError: t.isError,
    ...(t.durationMs === void 0 ? {} : { durationMs: t.durationMs }),
    timestamp: Date.now(),
  };
}
async function Rr(t, e) {
  await e({ type: "message_start", message: t }), await e({ type: "message_end", message: t });
}
function Nm(t) {
  return t.filter(
    (e) =>
      e.role === "system" || e.role === "user" || e.role === "assistant" || e.role === "toolResult",
  );
}
const Dm = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  jm = {
    id: "unknown",
    name: "unknown",
    api: "unknown",
    provider: "unknown",
    baseUrl: "",
    reasoning: !1,
    input: [],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: 0,
  };
function Fm(t) {
  let e = t?.tools?.slice() ?? [],
    n = t?.messages?.slice() ?? [];
  const s = el(t?.systemPrompt, e.map(ln));
  return (
    n[0]?.role !== "system" && s && n.unshift(s),
    {
      get systemPrompt() {
        return Np(n);
      },
      model: t?.model ?? jm,
      thinkingLevel: t?.thinkingLevel ?? "off",
      get tools() {
        return e;
      },
      set tools(i) {
        e = i.slice();
      },
      get messages() {
        return n;
      },
      set messages(i) {
        n = i.slice();
      },
      isStreaming: !1,
      streamingMessage: void 0,
      pendingToolCalls: new Set(),
      errorMessage: void 0,
    }
  );
}
class la {
  messages = [];
  mode;
  constructor(e) {
    this.mode = e;
  }
  enqueue(e) {
    this.messages.push(e);
  }
  hasItems() {
    return this.messages.length > 0;
  }
  peek() {
    if (this.mode === "all") return this.messages.slice();
    const e = this.messages[0];
    return e ? [e] : [];
  }
  drain() {
    const e = this.peek();
    return (this.messages = this.messages.slice(e.length)), e;
  }
  clear() {
    this.messages = [];
  }
}
class Um {
  _state;
  listeners = new Set();
  steeringQueue;
  followUpQueue;
  convertToLlm;
  transformContext;
  streamFunction;
  getApiKey;
  onPayload;
  onResponse;
  onProviderStreamEvent;
  beforeToolCall;
  afterToolCall;
  finishTurn;
  prepareRequest;
  prepareNextTurn;
  prepareNextTurnWithContext;
  activeRun;
  sessionId;
  thinkingBudgets;
  transport;
  maxRetryDelayMs;
  toolExecution;
  identity;
  constructor(e) {
    const n = e ?? {};
    (this._state = Fm(n.initialState)),
      (this.convertToLlm = n.convertToLlm ?? Nm),
      (this.transformContext = n.transformContext),
      (this.streamFunction = n.streamFn ?? Cr()),
      (this.getApiKey = n.getApiKey),
      (this.onPayload = n.onPayload),
      (this.onResponse = n.onResponse),
      (this.onProviderStreamEvent = n.onProviderStreamEvent),
      (this.beforeToolCall = n.beforeToolCall),
      (this.afterToolCall = n.afterToolCall),
      (this.finishTurn = n.finishTurn),
      (this.prepareRequest = n.prepareRequest),
      (this.prepareNextTurn = n.prepareNextTurn),
      (this.prepareNextTurnWithContext = n.prepareNextTurnWithContext),
      (this.steeringQueue = new la(n.steeringMode ?? "one-at-a-time")),
      (this.followUpQueue = new la(n.followUpMode ?? "one-at-a-time")),
      (this.sessionId = n.sessionId),
      (this.thinkingBudgets = n.thinkingBudgets),
      (this.transport = n.transport ?? "auto"),
      (this.maxRetryDelayMs = n.maxRetryDelayMs),
      (this.toolExecution = n.toolExecution ?? "parallel"),
      (this.identity = n.identity);
  }
  subscribe(e) {
    return this.listeners.add(e), () => this.listeners.delete(e);
  }
  get state() {
    return this._state;
  }
  set steeringMode(e) {
    this.steeringQueue.mode = e;
  }
  get steeringMode() {
    return this.steeringQueue.mode;
  }
  set followUpMode(e) {
    this.followUpQueue.mode = e;
  }
  get followUpMode() {
    return this.followUpQueue.mode;
  }
  steer(e) {
    this.steeringQueue.enqueue(e);
  }
  followUp(e) {
    this.followUpQueue.enqueue(e);
  }
  clearSteeringQueue() {
    this.steeringQueue.clear();
  }
  clearFollowUpQueue() {
    this.followUpQueue.clear();
  }
  clearAllQueues() {
    this.clearSteeringQueue(), this.clearFollowUpQueue();
  }
  hasQueuedMessages() {
    return this.steeringQueue.hasItems() || this.followUpQueue.hasItems();
  }
  peekQueuedMessages() {
    const e = this.steeringQueue.peek();
    return e.length > 0 ? e : this.followUpQueue.peek();
  }
  get signal() {
    return this.activeRun?.abortController.signal;
  }
  abort() {
    this.activeRun?.abortController.abort();
  }
  waitForIdle() {
    return this.activeRun?.promise ?? Promise.resolve();
  }
  reset() {
    if (this.activeRun)
      throw new Error("Agent is already processing. Wait for completion before resetting.");
    const e = Zs(this._state.messages);
    (this._state.messages = e ? [e] : []),
      (this._state.isStreaming = !1),
      (this._state.streamingMessage = void 0),
      (this._state.pendingToolCalls = new Set()),
      (this._state.errorMessage = void 0),
      this.clearFollowUpQueue(),
      this.clearSteeringQueue();
  }
  async prompt(e, n) {
    if (this.activeRun)
      throw new Error(
        "Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
      );
    const s = this.normalizePromptInput(e, n);
    await this.runPromptMessages(s);
  }
  async continue() {
    if (this.activeRun)
      throw new Error("Agent is already processing. Wait for completion before continuing.");
    const e = this._state.messages[this._state.messages.length - 1];
    if (!e || this._state.messages.every((n) => n.role === "system"))
      throw new Error("No messages to continue from");
    if (e.role === "assistant") {
      const n = this.steeringQueue.drain();
      if (n.length > 0) {
        await this.runPromptMessages(n, { skipInitialSteeringPoll: !0 });
        return;
      }
      const s = this.followUpQueue.drain();
      if (s.length > 0) {
        await this.runPromptMessages(s);
        return;
      }
      throw new Error("Cannot continue from message role: assistant");
    }
    await this.runContinuation();
  }
  normalizePromptInput(e, n) {
    if (Array.isArray(e)) return e;
    if (typeof e != "string") return [e];
    const s = [{ type: "text", text: e }];
    return n && n.length > 0 && s.push(...n), [{ role: "user", content: s, timestamp: Date.now() }];
  }
  async runPromptMessages(e, n = {}) {
    await this.runWithLifecycle(async (s) => {
      await _m(
        e,
        this.createContextSnapshot(),
        this.createLoopConfig(n),
        (i) => this.processEvents(i),
        s,
        this.streamFunction,
      );
    });
  }
  async runContinuation() {
    await this.runWithLifecycle(async (e) => {
      await Em(
        this.createContextSnapshot(),
        this.createLoopConfig(),
        (n) => this.processEvents(n),
        e,
        this.streamFunction,
      );
    });
  }
  createContextSnapshot() {
    return { messages: this._state.messages.slice(), tools: this._state.tools.slice() };
  }
  createLoopConfig(e = {}) {
    let n = e.skipInitialSteeringPoll === !0;
    return {
      model: this._state.model,
      reasoning: this._state.thinkingLevel === "off" ? void 0 : this._state.thinkingLevel,
      sessionId: this.sessionId,
      onPayload: this.onPayload,
      onResponse: this.onResponse,
      onProviderStreamEvent: this.onProviderStreamEvent,
      transport: this.transport,
      thinkingBudgets: this.thinkingBudgets,
      maxRetryDelayMs: this.maxRetryDelayMs,
      identity: this.identity,
      toolExecution: this.toolExecution,
      beforeToolCall: this.beforeToolCall,
      afterToolCall: this.afterToolCall,
      finishTurn: this.finishTurn,
      prepareRequest: this.prepareRequest,
      prepareNextTurn:
        this.prepareNextTurnWithContext || this.prepareNextTurn
          ? async (s) =>
              this.prepareNextTurnWithContext
                ? await this.prepareNextTurnWithContext(s, this.signal)
                : await this.prepareNextTurn?.(this.signal)
          : void 0,
      convertToLlm: this.convertToLlm,
      transformContext: this.transformContext,
      getApiKey: this.getApiKey,
      getSteeringMessages: __piHookBus.chain("getSteeringMessages", async () => (n ? ((n = !1), []) : this.steeringQueue.drain())),
      getFollowUpMessages: async () => this.followUpQueue.drain(),
    };
  }
  async runWithLifecycle(e) {
    if (this.activeRun) throw new Error("Agent is already processing.");
    const n = new AbortController();
    let s = () => {};
    const i = new Promise((r) => {
      s = r;
    });
    (this.activeRun = { promise: i, resolve: s, abortController: n }),
      (this._state.isStreaming = !0),
      (this._state.streamingMessage = void 0),
      (this._state.errorMessage = void 0);
    try {
      await e(n.signal);
    } catch (r) {
      await this.handleRunFailure(r, n.signal.aborted);
    } finally {
      this.finishRun();
    }
  }
  async handleRunFailure(e, n) {
    const s = {
      role: "assistant",
      content: [{ type: "text", text: "" }],
      api: this._state.model.api,
      provider: this._state.model.provider,
      model: this._state.model.id,
      usage: Dm,
      stopReason: n ? "aborted" : "error",
      errorMessage: e instanceof Error ? e.message : String(e),
      timestamp: Date.now(),
    };
    await this.processEvents({ type: "message_start", message: s }),
      await this.processEvents({ type: "message_end", message: s }),
      await this.processEvents({ type: "turn_end", message: s, toolResults: [] }),
      await this.processEvents({ type: "agent_end", messages: [s] });
  }
  finishRun() {
    (this._state.isStreaming = !1),
      (this._state.streamingMessage = void 0),
      (this._state.pendingToolCalls = new Set()),
      this.activeRun?.resolve(),
      (this.activeRun = void 0);
  }
  async processEvents(e) {
    await __piP1DispatchEvent(e, this);
    switch (e.type) {
      case "message_start":
        this._state.streamingMessage = e.message;
        break;
      case "message_update":
        this._state.streamingMessage = e.message;
        break;
      case "message_end":
        (this._state.streamingMessage = void 0), this._state.messages.push(e.message);
        break;
      case "tool_execution_start": {
        const s = new Set(this._state.pendingToolCalls);
        s.add(e.toolCallId), (this._state.pendingToolCalls = s);
        break;
      }
      case "tool_execution_end": {
        const s = new Set(this._state.pendingToolCalls);
        s.delete(e.toolCallId), (this._state.pendingToolCalls = s);
        break;
      }
      case "turn_end":
        e.message.role === "assistant" &&
          e.message.errorMessage &&
          (this._state.errorMessage = e.message.errorMessage);
        break;
      case "agent_end":
        this._state.streamingMessage = void 0;
        break;
    }
    const n = this.activeRun?.abortController.signal;
    if (!n) throw new Error("Agent listener invoked outside active run");
    for (const s of this.listeners) await s(e, n);
  }
}
const Ln = new WeakSet();
function ca(t) {
  if (Ln.has(t)) throw new Error("会话正在运行或压缩。");
  return Ln.add(t), () => Ln.delete(t);
}
function hn(t, e) {
  const n = e.id || et("e"),
    s = e.parentId !== void 0 ? e.parentId : t.leafId;
  if (t.entries.some((r) => r.id === n)) throw new Error("会话节点 ID 重复。");
  if (s !== null && !t.entries.some((r) => r.id === s)) throw new Error("会话父节点不存在。");
  // v49: Pi 的 11 种 entry 共享 id/parentId/timestamp，各自另有字段。原实现只透传
  // message/summary/firstKeptId/meta，新 entry 的 payload 会被静默丢掉。
  const __v49 = {};
  for (const __k of [
    "provider", "modelId", "thinkingLevel", "kind", "model", "usage", "note",
    "customType", "data", "content", "display", "details", "targetId",
    "replacement", "label", "name", "fromId", "tokensBefore", "fromHook",
    "systemMessage",
  ])
    e[__k] !== void 0 && (__v49[__k] = e[__k]);
  const i = JSON.parse(
    JSON.stringify({
      id: n,
      parentId: s,
      type: e.type,
      message: e.message,
      summary: e.summary,
      firstKeptId: e.firstKeptId,
      meta: e.meta,
      time: e.time ?? Date.now(),
      ...__v49,
    }),
  );
  return t.entries.push(i), (t.leafId = i.id), (t.updated = Date.now()), i;
}
function zm(t, e) {
  return hn(t, { type: "message", message: e });
}
function qi(t, e) {
  // v17.1 fix: refresh()/config-change 等路径会反复调用本函数。原实现每次都 append
  // 一个 system_checkpoint 节点，导致会话树堆积大量重复的 system 消息（会话节点面板里
  // 出现多条 "You are a minimal..."/"系统配置检查点"）。改为 upsert：
  // 当前祖先链里已有 checkpoint 就就地更新它（内容随配置刷新），不再新增节点。
  const __chain = mt(t);
  for (let __i = __chain.length - 1; __i >= 0; __i--) {
    const __n = __chain[__i];
    if (__n.type === "system_checkpoint" && __n.meta && __n.meta.checkpoint === !0) {
      __n.message = e;
      __n.meta = { checkpoint: !0 };
      __n.time = Date.now();
      t.updated = Date.now();
      return __n;
    }
  }
  return hn(t, { type: "system_checkpoint", message: e, meta: { checkpoint: !0 } });
}
function mt(t) {
  const e = new Map(t.entries.map((r) => [r.id, r]));
  if (e.size !== t.entries.length) throw new Error("会话节点 ID 重复。");
  const n = [],
    s = new Set();
  let i = t.leafId;
  for (; i !== null; ) {
    const r = e.get(i);
    if (!r || s.has(i)) throw new Error("会话祖先链损坏。");
    s.add(i), n.push(r), (i = r.parentId);
  }
  return n.reverse();
}
function $r(t, e) {
  return Ln.has(t) || !t.entries.some((n) => n.id === e)
    ? !1
    : ((t.leafId = e), (t.updated = Date.now()), !0);
}
function qm(t, e) {
  if (Ln.has(t)) return 0;
  const n = t.entries.find((o) => o.id === e);
  if (!n) return 0;
  const s = new Map();
  for (const o of t.entries) {
    if (o.parentId === null) continue;
    const l = s.get(o.parentId);
    l ? l.push(o.id) : s.set(o.parentId, [o.id]);
  }
  const i = new Set(),
    r = [e];
  for (; r.length; ) {
    const o = r.pop();
    if (!i.has(o)) {
      i.add(o);
      for (const l of s.get(o) || []) r.push(l);
    }
  }
  return (
    (t.entries = t.entries.filter((o) => !i.has(o.id))),
    t.leafId !== null && i.has(t.leafId) && (t.leafId = n.parentId),
    (t.updated = Date.now()),
    i.size
  );
}
function or(t) {
  const e = mt(t),
    n = new Set(),
    __v49edits = new Map();
  let s = -1,
    i = 0;
  for (let c = 0; c < e.length; c++) {
    const d = e[c];
    // v49: context_edit 是 append-only 的「改写旧 entry 的上下文贡献」，取分支上最新一条。
    d.type === "context_edit" && typeof d.targetId == "string" && __v49edits.set(d.targetId, d);
    if (
      (d.type === "compaction" && (s = c),
      d.type === "system_checkpoint" && d.meta?.checkpoint === !0 && (i = c),
      d.meta?.omission === !0 && Array.isArray(d.meta.entryIds))
    )
      for (const u of d.meta.entryIds) typeof u == "string" && n.add(u);
  }
  const r = [],
    o = e.slice(i).filter((c) => c.message?.role === "system"),
    l = Zs(o.map((c) => c.message));
  l && r.push({ entryId: o[o.length - 1].id, message: l });
  let a = 0;
  if (s >= 0) {
    const c = e[s],
      d = e.findIndex(
        (u, h) =>
          h < s && u.id === c.firstKeptId && u.type === "message" && u.message?.role !== "system",
      );
    d >= 0 &&
      ((a = d),
      n.has(c.id) ||
        r.push({
          entryId: c.id,
          isSummary: !0,
          message: {
            role: "user",
            content: `[此前对话的压缩摘要]
${c.summary || ""}`,
            timestamp: c.time,
          },
        }));
  }
  for (const c of e.slice(a)) {
    if (n.has(c.id) || c.type === "compaction" || c.type === "context_edit") continue;
    const __v49m = __piV49ProjectEntry(c, __v49edits.get(c.id));
    __v49m &&
      r.push({
        entryId: c.id,
        message: __v49m,
        ...(c.type === "custom_message" ? { customMessage: !0 } : {}),
      });
  }
  return JSON.parse(JSON.stringify(r));
}
function Bm(t, e, n) {
  if (!mt(t).some((s) => s.id === n && s.type === "message" && s.message?.role !== "system"))
    throw new Error("压缩切点必须是当前分支的消息节点。");
  return hn(t, { type: "compaction", summary: e, firstKeptId: n, meta: { chars: e.length } });
}
function Wm(t, e) {
  const n = Dt();
  (n.title = `${t.title} · 副本`), (n.mode = t.mode), (n.workspace = t.workspace);
  let s = null;
  const i = new Map();
  for (const r of mt(t)) {
    const o = { ...JSON.parse(JSON.stringify(r)), id: et("e"), parentId: s };
    i.set(r.id, o.id), n.entries.push(o), (s = o.id);
  }
  for (const r of n.entries)
    r.firstKeptId && (r.firstKeptId = i.get(r.firstKeptId) || r.firstKeptId),
      // v49: context_edit / label 指向的旧 entry 若也在复制路径里，按新 id 重映射。
      r.targetId && i.get(r.targetId) && (r.targetId = i.get(r.targetId)),
      r.meta?.omission === !0 &&
        Array.isArray(r.meta.entryIds) &&
        (r.meta.entryIds = r.meta.entryIds.map((o) => i.get(o) || o));
  return (n.leafId = s), n;
}
function Hm(t) {
  return (
    t.entries.map((e) => JSON.stringify(e)).join(`
`) +
    `
`
  );
}
function Gm(t) {
  const e = {
      type: "session",
      version: 3,
      id: t.id,
      timestamp: new Date(t.created).toISOString(),
      cwd: t.workspace,
      // v49: fork/clone 的父会话指针（Pi header.parentSession；浏览器里是源 session id）
      ...(t.parentSession ? { parentSession: t.parentSession } : {}),
    },
    n = [JSON.stringify(e)];
  for (const s of t.entries) {
    const i = { id: s.id, parentId: s.parentId, timestamp: new Date(s.time).toISOString() };
    // v49: 11 种 entry 逐类型映射，未知类型仍走 meta.piRaw 原样保留。
    n.push(JSON.stringify(__piV49ToPiEntry(s, i)));
  }
  return (
    n.join(`
`) +
    `
`
  );
}
function Zl(t) {
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}
function Km(t, e, n) {
  const s = Dt();
  typeof e.id == "string" && e.id && (s.id = e.id),
    typeof e.cwd == "string" && e.cwd && (s.workspace = e.cwd),
    // v49: fork/clone header.parentSession
    typeof e.parentSession == "string" && e.parentSession && (s.parentSession = e.parentSession);
  const i = Date.parse(e.timestamp);
  Number.isFinite(i) && i > 0 && (s.created = i), (s.title = n);
  for (const r of t.split(/\r?\n/).slice(1)) {
    if (!r.trim()) continue;
    const o = Zl(r);
    if (!o || typeof o.id != "string" || !o.id || typeof o.type != "string") continue;
    const l = o.parentId ?? null;
    if (
      (l !== null && typeof l != "string") ||
      s.entries.some((d) => d.id === o.id) ||
      (l !== null && !s.entries.some((d) => d.id === l))
    )
      continue;
    const a = Date.parse(o.timestamp),
      c = { id: o.id, parentId: l, time: Number.isFinite(a) && a > 0 ? a : Date.now() };
    if (o.type === "message" && o.message) {
      const d = o.message.role;
      if (d === "system")
        (c.type = "system_checkpoint"), (c.message = o.message), (c.meta = { checkpoint: !0 });
      else if (["user", "assistant", "toolResult"].includes(d))
        (c.type = "message"), (c.message = o.message);
      // v49: Pi 的 CustomMessage 也可能以 message 条目落盘（role:"custom"）
      else if (d === "custom")
        (c.type = "custom_message"),
          (c.customType = String(o.message.customType || "")),
          (c.content = o.message.content ?? ""),
          (c.display = o.message.display === !0),
          (c.details = o.message.details);
      else continue;
    } else if (o.type === "compaction")
      (c.type = "compaction"),
        (c.summary = String(o.summary || "")),
        (c.firstKeptId = typeof o.firstKeptEntryId == "string" ? o.firstKeptEntryId : void 0),
        (c.tokensBefore = typeof o.tokensBefore == "number" ? o.tokensBefore : void 0),
        (c.details = o.details),
        (c.usage = o.usage && typeof o.usage == "object" ? o.usage : void 0),
        (c.fromHook = typeof o.fromHook == "boolean" ? o.fromHook : void 0),
        (c.systemMessage = o.systemMessage && typeof o.systemMessage == "object" ? o.systemMessage : void 0),
        (c.meta = { chars: c.summary.length });
    else if (o.type === "custom" && o.customType === "pi_web_context_omission")
      (c.type = "context_omission"),
        (c.meta = {
          omission: !0,
          entryIds: Array.isArray(o.data?.entryIds)
            ? o.data.entryIds.filter((d) => typeof d == "string")
            : [],
          reason: String(o.data?.reason || ""),
        });
    else if (o.type === "branch_summary")
      (c.type = "branch_summary"),
        (c.fromId = String(o.fromId || "root")),
        (c.summary = String(o.summary || "")),
        (c.details = o.details),
        (c.usage = o.usage && typeof o.usage == "object" ? o.usage : void 0),
        (c.fromHook = typeof o.fromHook === "boolean" ? o.fromHook : void 0);
    else if (o.type === "model_change")
      (c.type = "model_change"),
        (c.provider = String(o.provider || "")),
        (c.modelId = String(o.modelId || ""));
    else if (o.type === "thinking_level_change")
      (c.type = "thinking_level_change"),
        (c.thinkingLevel = String(o.thinkingLevel || "off"));
    else if (o.type === "usage")
      (c.type = "usage"),
        (c.kind = String(o.kind || "")),
        (c.provider = String(o.provider || "")),
        (c.model = String(o.model || "")),
        (c.usage = o.usage && typeof o.usage == "object" ? o.usage : {}),
        typeof o.note == "string" && o.note && (c.note = o.note);
    else if (o.type === "custom")
      (c.type = "custom"),
        (c.customType = String(o.customType || "")),
        (c.data = o.data);
    else if (o.type === "custom_message")
      (c.type = "custom_message"),
        (c.customType = String(o.customType || "")),
        (c.content = o.content ?? ""),
        (c.display = o.display === !0),
        (c.details = o.details);
    else if (o.type === "context_edit") {
      const __ok =
        o.replacement === null ||
        (o.replacement &&
          typeof o.replacement == "object" &&
          (typeof o.replacement.content == "string" || Array.isArray(o.replacement.content)));
      if (!__ok) continue;
      (c.type = "context_edit"),
        (c.targetId = String(o.targetId || "")),
        (c.replacement =
          o.replacement === null ? null : { content: o.replacement.content });
    }
    else if (o.type === "label")
      (c.type = "label"),
        (c.targetId = String(o.targetId || "")),
        (c.label = typeof o.label == "string" ? o.label : void 0);
    else if (o.type === "session_info")
      (c.type = "session_info"),
        (c.name = typeof o.name == "string" ? o.name : void 0),
        c.name && (s.title = c.name);
    else
      (c.type = o.type),
        (c.meta = { piRaw: o }),
        o.type === "session_info" && typeof o.name == "string" && o.name && (s.title = o.name);
    try {
      hn(s, c);
    } catch {
      continue;
    }
  }
  return s;
}
function Vm(t, e = "导入会话") {
  const n = t.split(/\r?\n/, 1)[0] || "",
    s = n.trim() ? Zl(n) : null;
  if (s && s.type === "session") return Km(t, s, e);
  const i = Dt();
  i.title = e;
  for (const r of t.split(/\r?\n/)) {
    if (!r.trim()) continue;
    let o;
    try {
      o = JSON.parse(r);
    } catch {
      continue;
    }
    !o ||
      typeof o.id != "string" ||
      !o.id ||
      typeof o.type != "string" ||
      (o.parentId !== null && typeof o.parentId != "string") ||
      i.entries.some((l) => l.id === o.id) ||
      (o.parentId !== null && !i.entries.some((l) => l.id === o.parentId)) ||
      hn(i, o);
  }
  return i;
}
function Ym(t) {
  const e = t.replace(/\s+/g, " ").trim();
  return e.length > 28 ? e.slice(0, 28) + "…" : e || "新会话";
}
const xs = 15e4;
async function Jm(t) {
  return new Uint8Array(await t.arrayBuffer());
}
async function Qm(t) {
  const e = globalThis.DecompressionStream;
  if (!e) throw new Error("当前环境不支持 DecompressionStream，无法解压 docx");
  const n = new Blob([t]).stream().pipeThrough(new e("deflate-raw")),
    s = await new Response(n).arrayBuffer();
  return new Uint8Array(s);
}
async function Xm(t, e) {
  const n = new DataView(t.buffer, t.byteOffset, t.byteLength),
    s = new TextDecoder(),
    i = (() => {
      const l = Math.max(0, t.length - 66);
      for (let a = t.length - 22; a >= l; a--) if (n.getUint32(a, !0) === 101010256) return a;
      return -1;
    })();
  if (i < 0) return null;
  const r = n.getUint16(i + 10, !0);
  let o = n.getUint32(i + 16, !0);
  for (let l = 0; l < r && o + 46 <= t.length && n.getUint32(o, !0) === 33639248; l++) {
    const a = n.getUint16(o + 10, !0),
      c = n.getUint32(o + 20, !0),
      d = n.getUint16(o + 28, !0),
      u = n.getUint16(o + 30, !0),
      h = n.getUint16(o + 32, !0),
      g = n.getUint32(o + 42, !0),
      b = s.decode(t.subarray(o + 46, o + 46 + d));
    if (((o += 46 + d + u + h), b !== e || g + 30 > t.length || n.getUint32(g, !0) !== 67324752))
      continue;
    const y = n.getUint16(g + 26, !0),
      f = n.getUint16(g + 28, !0),
      k = g + 30 + y + f,
      T = t.subarray(k, k + c);
    return a === 0 ? s.decode(T) : a === 8 ? s.decode(await Qm(T)) : null;
  }
  return null;
}
function Zm(t) {
  const n = new globalThis.DOMParser().parseFromString(t, "text/xml")?.documentElement;
  if (!n) return [{ type: "meta", text: "docx：正文 XML 解析失败。" }];
  const r =
      ((n.getElementsByTagName ? n.getElementsByTagName("w:body") : [])[0] || n)?.children || [],
    o = [];
  for (const l of r) {
    const a = l.nodeName || (l.tagName ?? "");
    if (a === "w:p") {
      const c = (l.textContent || "").replace(/\s+/g, " ").trim();
      c && o.push({ type: "text", text: c });
    } else if (a === "w:tbl") {
      const c = l.getElementsByTagName("w:tr"),
        d = [];
      c.forEach((u, h) => {
        const b = u
          .getElementsByTagName("w:tc")
          .map((y) => (y.textContent || "").replace(/\s+/g, " ").trim());
        d.push("| " + b.join(" | ") + " |"),
          h === 0 && d.push("| " + b.map(() => "---").join(" | ") + " |");
      }),
        d.length &&
          o.push({
            type: "table",
            text: d.join(`
`),
          });
    }
  }
  return o;
}
async function eg(t, e) {
  if (typeof e == "string")
    return e.length <= xs
      ? [{ type: "text", text: e }]
      : [{ type: "text", text: e.slice(0, xs) + "…(已截断)" }];
  if (t === "text" || t === "md" || t === "csv" || t === "json" || t === "html") {
    const n = await e.text();
    return n.length <= xs
      ? [{ type: "text", text: n }]
      : [{ type: "text", text: n.slice(0, xs) + "…(已截断)" }];
  }
  if (t === "docx")
    try {
      const n = await Jm(e),
        s = await Xm(n, "word/document.xml");
      return s
        ? Zm(s)
        : [
            {
              type: "meta",
              text: "docx：未找到 word/document.xml（可能是老版 .doc 或加密文档）。",
            },
          ];
    } catch (n) {
      return [{ type: "meta", text: `docx 解析失败：${String(n?.message || n)}` }];
    }
  return t === "xlsx"
    ? [
        {
          type: "meta",
          text: "xlsx：二进制表格已入会话（/artifacts/**）。Python（pyodide + openpyxl）可真实读取与计算，或在提示中要求逐行粘贴后处理。",
        },
      ]
    : t === "pptx"
      ? [
          {
            type: "meta",
            text: "pptx：二进制演示文稿已入会话（/artifacts/**）。可要求作者粘贴大纲，或用 Python（python-pptx 思路）解析。",
          },
        ]
      : t === "pdf"
        ? [
            {
              type: "meta",
              text: "PDF：二进制 PDF 已入会话（/artifacts/**）。文本层无法零依赖提取，可要求粘贴关键段落，或走 pdf 处理流程（Python + pypdf）。",
            },
          ]
        : t === "image"
          ? [
              {
                type: "meta",
                text: "图像：已作为图像内容块发送给多模态模型；文件保存在 /artifacts/**，可用 write/read 工具引用路径。",
              },
            ]
          : [{ type: "meta", text: "该类型不做内容提取，文件已保存到 /artifacts/**。" }];
}
const ec = 1e4;

// ── v3 Python 运行时预热 ────────────────────────────────────────────────
// 根因：Pyodide 原先只在 language="python" 的 pi-execute 内按需加载，首次加载
//（/proxy/pyodide 回源 + WASM 编译）会占住 iframe 消息循环，使 pi-init→pi-ready
// 握手在 ec=10s 内回不来，被误报成「执行超时（10 秒），沙箱已终止」并顺手销毁
// iframe，运行时缓存一起丢失，越重试越慢。这里把加载提前到空闲期。
const __PI_INIT_TIMEOUT = 3e4;
// v48: 预热状态必须与「具体哪个 iframe」绑定。Nn() 销毁 iframe 后如果 warmState
// 仍停在 ready，重试时 __piWarmup 会直接返回 true、不再发 pi-warmup，Pyodide 冷启动
// 就落进执行预算里（超时→kill→再冷启动），这就是 issue #14 的「越重试越慢」。
let __piWarmState = "idle",
  __piWarmPromise = null,
  __piWarmWin = null,
  __piWarmGen = 0,
  __piSandboxPhase = "",
  __piSandboxPhaseAt = 0,
  __piSoftCount = 0;
// 沙箱加载预算：pi-warmup 自身等 90s，这里给「仍在 boot/packages」多留 30s 余量。
// 超过这个预算还报「沙箱忙」，说明上一次执行确实卡死，才允许销毁沙箱。
const __PI_SANDBOX_LOAD_BUDGET = 12e4;
function __piWarmInvalidate() {
  __piWarmGen++;
  __piWarmState = "idle";
  __piWarmPromise = null;
  __piWarmWin = null;
  __piSandboxPhase = "";
  __piSandboxPhaseAt = 0;
  __piSoftCount = 0;
}
// 阶段跟踪必须是常驻监听：软超时后本次调用的 da() 监听已移除，但沙箱仍在推进
// （boot → packages → execute）。只靠单次调用的监听会错过这些阶段，导致「沙箱忙」
// 时把已进入 execute 的卡死误判为「仍在加载」。
function __piPhaseOnMsg(ev) {
  const u = ev && ev.data;
  if (!u || typeof u !== "object" || u.type !== "pi-phase") return;
  const ph = String(u.phase || "");
  __piSandboxPhase = ph;
  __piSandboxPhaseAt = Date.now();
  try {
    window.__piSandboxPhase = ph;
    window.__piSandboxPhaseAt = __piSandboxPhaseAt;
  } catch (e) {}
}
typeof window < "u" && window.addEventListener("message", __piPhaseOnMsg);
function __piWarmup(n) {
  if (__piWarmWin && __piWarmWin !== n) __piWarmInvalidate();
  if (__piWarmState === "ready" && __piWarmWin === n) return Promise.resolve(!0);
  if (__piWarmState === "loading" && __piWarmWin === n)
    return __piWarmPromise || Promise.resolve(!1);
  __piWarmState = "loading";
  __piWarmWin = n;
  const gen = __piWarmGen;
  const token = Fs();
  __piWarmPromise = new Promise((resolve) => {
    let done = !1,
      timer = null;
    const fin = (ok) => {
      if (done) return;
      (done = !0), clearTimeout(timer), window.removeEventListener("message", onMsg);
      // 旧 iframe 的预热结果不能覆盖新 iframe 的状态（代际守卫）
      if (gen === __piWarmGen) __piWarmState = ok ? "ready" : "failed";
      resolve(ok);
    };
    const onMsg = (ev) => {
      const u = ev.data;
      if (!u || typeof u !== "object" || u.token !== token) return;
      if (u.type === "pi-progress") {
        // 预热阶段的下载/编译进度透出，便于状态栏展示（不改变 warm 状态）
        try {
          window.__piSandboxPhase = "warmup";
          window.__piSandboxMessage = String(u.message || "");
        } catch (e) {}
        return;
      }
      if (u.type !== "pi-warm") return;
      fin(!!u.ok);
    };
    window.addEventListener("message", onMsg);
    timer = setTimeout(() => fin(!1), 9e4);
    try {
      n.postMessage({ type: "pi-warmup", token }, "*");
    } catch (e) {
      fin(!1);
    }
  });
  return __piWarmPromise;
}
function __piHasPyContext() {
  try {
    const fs = typeof Lr === "function" ? Lr() : [];
    if (fs.some((f) => /\.py$/i.test(String((f && f.path) || "")))) return !0;
  } catch (e) {}
  try {
    if (/\.py$/i.test(String(typeof ue < "u" ? ue : ""))) return !0;
    const txt = (document.body && document.body.innerText) || "";
    if (/```python|language\s*[:=]\s*["']?python/i.test(txt.slice(-20000))) return !0;
  } catch (e) {}
  return !1;
}
async function __piScheduleWarmup() {
  if (typeof window > "u" || window.__piPyPreload === !1) return !1;
  if (__piWarmState === "ready" || __piWarmState === "loading") return !0;
  if (!__piHasPyContext()) return !1;
  try {
    await tg();
    const f = Mn;
    if (f && f.contentWindow) return await __piWarmup(f.contentWindow);
  } catch (e) {}
  return !1;
}
window.__piPreloadPy = __piScheduleWarmup;
window.__piPyWarmState = () => __piWarmState;
(function __piBootWarmup() {
  if (typeof window > "u") return;
  const tick = () => {
    __piScheduleWarmup();
  };
  const idle = (fn) =>
    window.requestIdleCallback ? window.requestIdleCallback(fn, { timeout: 8e3 }) : setTimeout(fn, 2500);
  idle(tick);
  // .py 文件往往在首屏之后才出现：前 3 分钟每 20 秒再探一次，命中即预热，成功后停止
  let n = 0;
  const iv = setInterval(() => {
    if (__piWarmState === "ready" || ++n > 9) return clearInterval(iv);
    __piWarmState !== "loading" && tick();
  }, 2e4);
})();
// ── /v3 Python 运行时预热 ───────────────────────────────────────────────
let Mn = null,
  Jt = null;
function Nn() {
  Mn && (Mn.remove(), (Mn = null)), (Jt = null);
  // v48: 销毁沙箱即失效预热状态，否则新 iframe 会继承旧 iframe 的 ready
  __piWarmInvalidate();
  try {
    window.__piSandboxPhase = "";
    window.__piSandboxMessage = "";
  } catch (e) {}
}
function tg() {
  return (
    Jt ||
    ((Jt = new Promise((t, e) => {
      try {
        const n = document.createElement("iframe");
        (n.hidden = !0), n.setAttribute("sandbox", "allow-scripts"), (n.src = "/sandbox");
        const s = setTimeout(() => {
            Nn(), e(new Error("沙箱页面加载超时"));
          }, ec),
          i = () => {
            clearTimeout(s), t();
          };
        n.addEventListener("load", i, { once: !0 }), document.body.append(n), (Mn = n);
      } catch (n) {
        Nn(), e(n);
      }
    })),
    Jt.catch(() => Nn()),
    Jt)
  );
}
function da(t, e, n, s, killOnTimeout = true, phaseRef) {
  return new Promise((i, r) => {
    let o = !1;
    const l = (d) => {
        const u = d.data;
        if (!(!u || typeof u != "object" || u.token !== e)) {
          if (u.type === "pi-progress") {
            s && s(String(u.message || ""));
            return;
          }
          if (u.type === "pi-phase") {
            // v48: 沙箱显式上报阶段（boot / packages / execute），宿主据此区分超时语义。
            // 模块级阶段由常驻监听 __piPhaseOnMsg 维护，这里只记录本次调用的阶段。
            phaseRef && (phaseRef.phase = String(u.phase || ""));
            return;
          }
          t(u) && ((o = !0), u.type === "pi-result" && (__piSoftCount = 0), c(), i(u));
        }
      },
      a = setTimeout(() => {
        if (o) return;
        (o = !0), c();
        // 本次调用没收到任何阶段消息时，用模块级「最后一次阶段」兜底：
        // 消息循环被卡死（收到 boot 后什么都不再发）才是真正需要预算兜底的场景。
        const ph = (phaseRef && phaseRef.phase) || __piSandboxPhase;
        // v48: boot / packages 阶段的超时只结束本次调用，不销毁沙箱：
        // Pyodide 的 WASM 编译会阻塞 iframe 消息循环，运行时/依赖其实还在加载，
        // kill 只会把已下载的内容和编译结果一起丢掉。连续第二次软超时才 kill 兜底
        // （计数在沙箱级而不是单次调用级，否则「每次重试都算第一次」会被无限续期）。
        const soft = killOnTimeout && (ph === "boot" || ph === "packages");
        if (soft) __piSoftCount++;
        phaseRef && (phaseRef.soft = __piSoftCount);
        const keep = soft && __piSoftCount < 2;
        keep || (killOnTimeout && Nn());
        const err = new Error(
          keep
            ? `沙箱仍在准备 Python 运行时/依赖（${Math.round(n / 1e3)} 秒，阶段：${ph === "boot" ? "运行时加载" : "依赖安装"}）；已保留沙箱，请稍候重试——重试会复用已加载的运行时，不会重新下载`
            : killOnTimeout
              ? `执行超时（${Math.round(n / 1e3)} 秒），沙箱已终止；请检查代码或加大 timeout 参数`
              : `沙箱启动超时（${Math.round(n / 1e3)} 秒）；已保留沙箱，Python 运行时可能仍在加载，请稍候重试`,
        );
        err.softTimeout = keep;
        err.phase = ph || "execute";
        r(err);
      }, n);
    function c() {
      clearTimeout(a), window.removeEventListener("message", l);
    }
    window.addEventListener("message", l);
  });
}
async function ng(t) {
  if (typeof document > "u") throw new Error("沙箱仅在浏览器环境可用");
  const e = String(t.code || "");
  if (!e.trim()) return { logs: [], error: "代码为空", files: [] };
  await tg();
  const n = Mn.contentWindow;
  if (!n) throw new Error("沙箱不可用");
  // Python 任务先等运行时预热完成，加载耗时不再挤占握手与执行预算
  if (t.language === "python") await __piWarmup(n);
  const s = Fs(),
    i = da((u) => u.type === "pi-ready", s, __PI_INIT_TIMEOUT, null, !1);
  n.postMessage({ type: "pi-init", token: s, files: t.files.slice(0, 500) }, "*"), await i;
  const r = [],
    o = Fs(),
    phaseRef = { phase: "", soft: 0 },
    l = da(
      (u) => u.type === "pi-result",
      o,
      t.timeoutMs,
      (u) => {
        r.push(u), t.onProgress?.(u);
      },
      !0,
      phaseRef,
    );
  n.postMessage({ type: "pi-execute", token: o, language: t.language, code: e }, "*");
  const a = await l,
    c = [...r, ...(Array.isArray(a.logs) ? a.logs.slice(0, 400).map(String) : [])],
    d = Array.isArray(a.files)
      ? a.files
          .filter(
            (u) =>
              u && typeof u.path == "string" && typeof u.content == "string" && u.path.length < 400,
          )
          .slice(0, 200)
          .map((u) => ({ path: u.path, content: u.content }))
      : [];
  // v48: 软超时保留了沙箱，但上一次执行仍占着 busy。是否销毁要看「卡在哪一阶段」：
  //   · 仍在 boot/packages → 运行时/依赖还在加载，busy 是正常的，销毁等于把已下载的
  //     wasm 和编译结果全丢掉（issue #14 的「越重试越慢」就是这条链）；保留并如实告知。
  //   · 已在 execute、阶段未知或已超出加载预算 → 认为上一次执行卡死，销毁后从干净 iframe 重试。
  if (a && typeof a.error === "string" && a.error.indexOf("沙箱忙") === 0) {
    const ph = __piSandboxPhase,
      age = Date.now() - (__piSandboxPhaseAt || 0),
      loading = (ph === "boot" || ph === "packages") && age < __PI_SANDBOX_LOAD_BUDGET;
    if (loading) {
      a.error =
        "沙箱仍在" +
        (ph === "boot" ? "加载 Python 运行时" : "安装依赖包") +
        "（已等待 " +
        Math.round(age / 1e3) +
        " 秒），上一次执行尚未结束；已保留沙箱，请稍候重试（不会重新下载）";
      a.phase = ph;
      a.softTimeout = !0;
    } else {
      __piWarmInvalidate();
      Nn();
    }
  }
  return a && a.softTimeout
    ? { logs: c, error: a.error || null, files: d, softTimeout: !0, phase: a.phase || __piSandboxPhase }
    : { logs: c, error: a.error || null, files: d };
}
typeof window < "u" && window.addEventListener("beforeunload", () => { __piP1Emit("session_shutdown", { reason: "quit" }); Nn(); });
function de(t, e = {}) {
  return { content: [{ type: "text", text: t }], details: e };
}
function X(t) {
  return { content: [{ type: "text", text: `错误：${t}` }], details: { error: t }, isError: !0 };
}
const sg = (t) =>
  t
    .replace(/\n$/, "")
    .split(
      `
`,
    )
    .map((e, n) => `${String(n + 1).padStart(4)} | ${e}`).join(`
`);

// ── v36: read 分页（大文件可寻址读取）──
// 对标 Claude Code / OpenAI Codex CLI / Aider / SWE-agent 的 read(offset, limit)。
// 旧实现在 60000 字符处硬截断且没有续读入口，大文件尾部/日志后段对模型不可达。
const __piReadPagingV36 = { defaultLimit: 400, maxLines: 2000, maxChars: 6e4 };
function __piReadNumV36(v) {
  if (v === null || v === void 0 || v === "") return null;
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? n : null;
}
function __piReadPageV36(content, offset, limit) {
  const raw = String(content == null ? "" : content).replace(/\n$/, "");
  const lines = raw === "" ? [] : raw.split("\n");
  const totalLines = lines.length;
  const __o = __piReadNumV36(offset),
    __l = __piReadNumV36(limit);
  const start = __o === null || __o < 1 ? 1 : Math.min(__o, 1e9);
  const want =
    __l === null || __l < 1
      ? __piReadPagingV36.defaultLimit
      : Math.min(__l, __piReadPagingV36.maxLines);
  if (totalLines === 0)
    return {
      text: "(空文件)",
      totalLines: 0,
      startLine: 0,
      endLine: 0,
      truncated: !1,
      nextOffset: null,
    };
  if (start > totalLines)
    return {
      text: `(offset=${start} 超出文件末尾：文件共 ${totalLines} 行，可用 1..${totalLines})`,
      totalLines,
      startLine: 0,
      endLine: 0,
      truncated: !1,
      nextOffset: null,
    };
  const out = [];
  let used = 0,
    idx = start - 1,
    capped = !1;
  while (idx < totalLines && out.length < want) {
    const line = `${String(idx + 1).padStart(4)} | ${lines[idx]}`;
    const add = (out.length ? 1 : 0) + line.length;
    if (out.length > 0 && used + add > __piReadPagingV36.maxChars) {
      capped = !0;
      break;
    }
    if (out.length === 0 && line.length > __piReadPagingV36.maxChars) {
      // 单行就超过字符上限：返回截断后的该行并前进一行，避免原地循环。
      out.push(line.slice(0, __piReadPagingV36.maxChars));
      capped = !0;
      idx++;
      break;
    }
    out.push(line);
    used += add;
    idx++;
  }
  const endLine = idx;
  const truncated = idx < totalLines;
  const nextOffset = truncated ? idx + 1 : null;
  let text = out.join("\n");
  if (truncated)
    text += `\n…(本段 ${start}-${endLine} 行，共 ${totalLines} 行${
      capped ? "；单行或本段超过 60000 字符上限" : ""
    }；用 offset=${nextOffset} 继续读取)`;
  return { text, totalLines, startLine: start, endLine, truncated, nextOffset };
}

// ── v37: edit 工具升级（多段批量 / replace_all / 容错匹配 / 失败诊断）──
// 对标 Cline replace_in_file 的多 SEARCH/REPLACE 块、Aider editblock 的缩进归一化模糊匹配、
// Claude Code Edit 的 replace_all + 最近似片段提示。旧实现只支持「一次性精确唯一替换」。
const __piEditV37 = { maxEdits: 20, hintLines: 8, hintMax: 700 };
function __piEditEolV37(s) {
  return String(s == null ? "" : s).indexOf("\r\n") >= 0 ? "\r\n" : "\n";
}
function __piEditLfV37(s) {
  return String(s == null ? "" : s).replace(/\r\n/g, "\n");
}
function __piEditWithEolV37(s, eol) {
  const lf = __piEditLfV37(s);
  return eol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}
function __piEditStripLnV37(s) {
  const lines = String(s == null ? "" : s).split("\n");
  let hit = 0;
  const out = lines.map((l) => {
    const m = /^[ \t]{0,10}(\d{1,7}) \| ?([\s\S]*)$/.exec(l);
    if (m) {
      hit++;
      return m[2];
    }
    return l;
  });
  return { text: out.join("\n"), hit: hit };
}
function __piEditIndentV37(l) {
  const m = /^[ \t]*/.exec(l);
  return m ? m[0] : "";
}
function __piEditShiftIndentV37(l, delta, unit) {
  if (!l.trim() || !delta) return l;
  const ind = __piEditIndentV37(l);
  const n = Math.max(0, ind.length + delta);
  return unit.repeat(n) + l.slice(ind.length);
}
function __piEditLineNosV37(work, posList) {
  return posList.slice(0, 8).map((p) => work.slice(0, p).split("\n").length);
}
function __piEditExactV37(work, oldText, newText, replaceAll, mode) {
  const pos = [];
  let i = work.indexOf(oldText);
  while (i >= 0 && pos.length <= 500) {
    pos.push(i);
    i = work.indexOf(oldText, i + oldText.length);
  }
  if (!pos.length) return { error: "未找到 old_text" };
  const totalHits = replaceAll ? work.split(oldText).length - 1 : pos.length;
  if (pos.length > 1 && !replaceAll)
    return {
      error:
        `old_text 在文件中出现 ${pos.length} 处（行 ${__piEditLineNosV37(work, pos).join(", ")}）。` +
        `请提供更长的上下文保证唯一，或用 replace_all=true 全部替换`,
    };
  if (!replaceAll)
    return { text: work.slice(0, pos[0]) + newText + work.slice(pos[0] + oldText.length), count: 1, mode: mode };
  return {
    text: work.split(oldText).join(newText),
    count: totalHits,
    mode: mode === "exact" ? "exact-all" : mode + "-all",
  };
}
function __piEditHintsV37(work, oldText) {
  const fileLines = work.split("\n");
  const keys = __piEditLfV37(oldText)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l);
  if (!keys.length) return "";
  const n = Math.max(1, Math.min(keys.length, 6));
  const scored = [];
  for (let i = 0; i + n <= fileLines.length; i++) {
    let s = 0;
    for (let j = 0; j < n; j++) if (fileLines[i + j].trim() === keys[j]) s++;
    if (s > 0) scored.push({ i: i, s: s });
  }
  scored.sort((a, b) => b.s - a.s || a.i - b.i);
  const parts = scored.slice(0, 2).map((t) => {
    const a = Math.max(0, t.i - 1),
      b = Math.min(fileLines.length, t.i + n + 1);
    const snip = fileLines
      .slice(a, b)
      .map((l, x) => `${String(a + x + 1).padStart(4)} | ${l}`)
      .join("\n");
    return `最接近的片段（${a + 1}-${b} 行，相似 ${t.s}/${n} 行）：\n${snip.slice(0, __piEditV37.hintMax)}`;
  });
  if (parts.length) return parts.join("\n");
  // 兜底：整行都不完全相等时，用「公共前缀 + 词元交集」给出最接近的行
  const want = keys[0];
  const words = (x) => x.split(/[^A-Za-z0-9_一-龥]+/).filter((w) => w.length > 1);
  const bw = words(want);
  const near = [];
  for (let i = 0; i < fileLines.length; i++) {
    const l = fileLines[i].trim();
    if (!l) continue;
    let p = 0;
    const n2 = Math.min(l.length, want.length);
    while (p < n2 && l.charAt(p) === want.charAt(p)) p++;
    const sim = p / Math.max(1, Math.max(l.length, want.length));
    const aw = words(l);
    let inter = 0;
    for (const w of aw) if (bw.indexOf(w) >= 0) inter++;
    const tok = bw.length ? inter / bw.length : 0;
    const score = Math.max(sim, tok * 0.9);
    if (score >= 0.4) near.push({ i: i, score: score });
  }
  near.sort((a, b) => b.score - a.score || a.i - b.i);
  return near
    .slice(0, 2)
    .map(
      (t) =>
        `最接近的行（第 ${t.i + 1} 行，相似度 ${(t.score * 100).toFixed(0)}%）：\n` +
        `${String(t.i + 1).padStart(4)} | ${fileLines[t.i].slice(0, 300)}`,
    )
    .join("\n");
}
function __piEditFuzzyV37(work, oldText, newText, replaceAll) {
  const keys = oldText.split("\n").map((l) => l.trim());
  if (!keys.some((k) => k)) return { error: "未找到 old_text" };
  const fileLines = work.split("\n");
  const hits = [];
  for (let i = 0; i + keys.length <= fileLines.length; i++) {
    let ok = !0;
    for (let j = 0; j < keys.length; j++)
      if (fileLines[i + j].trim() !== keys[j]) {
        ok = !1;
        break;
      }
    if (ok) {
      hits.push(i);
      if (hits.length > 1 && !replaceAll) break;
    }
  }
  if (!hits.length) return { error: "未找到 old_text", hint: __piEditHintsV37(work, oldText) };
  if (hits.length > 1 && !replaceAll)
    return {
      error:
        `old_text 按缩进/空白归一化后仍有 ${hits.length} 处匹配（行 ` +
        `${hits.slice(0, 8).map((h) => h + 1).join(", ")}）。请提供更长上下文，或用 replace_all=true`,
    };
  const newLines = newText.split("\n");
  const out = fileLines.slice();
  for (let h = hits.length - 1; h >= 0; h--) {
    const at = hits[h];
    const fileInd = __piEditIndentV37(fileLines[at]);
    const inInd = __piEditIndentV37(keys[0]);
    const delta = fileInd.length - inInd.length;
    const unit = fileInd.charAt(0) === "\t" ? "\t" : " ";
    const block = newLines.map((l) => __piEditShiftIndentV37(l, delta, unit));
    out.splice(at, keys.length, ...block);
  }
  return { text: out.join("\n"), count: hits.length, mode: replaceAll ? "fuzzy-all" : "fuzzy" };
}
function __piEditApplyV37(work, oldTextIn, newTextIn, replaceAll) {
  const oldText = __piEditLfV37(oldTextIn),
    newText = __piEditLfV37(newTextIn);
  let r = __piEditExactV37(work, oldText, newText, replaceAll, "exact");
  if (!r.error) return r;
  const first = r;
  const st = __piEditStripLnV37(oldText);
  if (st.hit > 0 && st.text !== oldText) {
    // new_text 常来自同一段 read 输出，同样带行号前缀；否则会把 `  1 | ` 写进文件
    const stNew = __piEditStripLnV37(newText);
    const nt = stNew.hit > 0 ? stNew.text : newText;
    r = __piEditExactV37(work, st.text, nt, replaceAll, "line-number");
    if (!r.error) return r;
  }
  r = __piEditFuzzyV37(work, oldText, newText, replaceAll);
  if (!r.error) return r;
  const hint =
    r.hint ||
    first.hint ||
    __piEditHintsV37(work, oldText) ||
    "";
  const tip = "提示：read 输出的「行号 | 」是显示用的，old_text 不要带行号；也请核对缩进与行尾（CRLF/LF）。";
  return { error: first.error === "未找到 old_text" ? r.error : first.error, hint: hint ? hint + "\n" + tip : tip };
}


// ── v38: 检索工具（grep 上下文/输出模式/分页/长行窗口 + 正则安全） ──────────
// 纯函数，便于单测；默认参数（context=0/outputMode=content/limit=200/offset=0，
// 且命中数不超过 200）时输出与旧实现逐字节一致。
function __piGrepV38Int(v, d, lo, hi) {
  const n = Number(v);
  if (!isFinite(n)) return d;
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}
function __piGrepV38GlobList(g) {
  return String(g == null ? "" : g)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      let t = s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      t = t.replace(/\*\*/g, "\u0001").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0001/g, ".*");
      try { return new RegExp("(^|/)" + t + "$", "i"); } catch (e) { return null; }
    })
    .filter(Boolean);
}
function __piGrepV38GlobOk(list, path) {
  if (!list || !list.length) return true;
  return list.some((re) => re.test(path));
}
// 回溯爆炸的静态风险（best-effort，不追求完备；用于挡住最常见的 UI 冻结形态）。
// 覆盖：分组内已有量词再被重复、分组内分支可匹配相同文本、多个 .* / .+ 串联。
function __piGrepV38Risk(p) {
  const grp = /\((?:[^()\\]|\\.|\([^()]*\))*\)\s*[*+{]/g;
  let m;
  while ((m = grp.exec(p))) {
    const whole = m[0];
    const close = whole.lastIndexOf(")");
    const inner = whole.slice(1, close);
    if (/[*+{]/.test(inner)) return "分组内部已有量词，外层又重复（嵌套量词）";
    if (inner.indexOf("|") >= 0) {
      const br = inner.split("|").map((s) => s.trim()).filter(Boolean);
      const cls = (c) => c === "." || c === "\\" || c === "[";
      for (let i = 0; i < br.length; i++) {
        for (let j = i + 1; j < br.length; j++) {
          const a = br[i], b = br[j];
          if (a === b || a.startsWith(b) || b.startsWith(a)) return "分组内的分支可匹配相同文本";
          if (cls(a[0]) && cls(b[0])) return "分组内的分支含重叠字符类";
        }
      }
    }
  }
  const dots = (p.match(/\.\*/g) || []).length + (p.match(/\.\+/g) || []).length;
  if (dots >= 2) return "多个 .* / .+ 串联会指数回溯";
  return "";
}
function __piGrepV38Compile(p, flags, allow) {
  const src = String(p == null ? "" : p);
  if (src.length > 500) return { error: "pattern 过长（上限 500 字符），请缩小搜索范围" };
  let re;
  try {
    re = new RegExp(src, flags);
  } catch (e) {
    const lit = src.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return {
      re: new RegExp(lit, flags),
      literal: true,
      note: "[grep] pattern 不是合法正则（" + String((e && e.message) || e) + "），已按字面量搜索",
    };
  }
  if (!allow) {
    const risk = __piGrepV38Risk(src);
    if (risk) {
      return {
        error:
          "已拒绝执行存在回溯爆炸风险的正则：" + risk +
          "。请简化模式（避免「分组+重复」、重叠分支与多个 .* 串联），或显式传 allowComplexRegex=true。",
      };
    }
  }
  return { re: re, literal: false, note: "" };
}
function __piGrepV38Preview(line, idx) {
  const L = String(line);
  if (L.length <= 300) return L;
  let start = Math.max(0, Math.min(idx - 120, L.length - 300));
  start = Math.max(0, Math.min(start, L.length - 300));
  return (
    (start > 0 ? "…" : "") +
    L.slice(start, start + 300) +
    (start + 300 < L.length ? "…(+" + (L.length - start - 300) + " 字符)" : "")
  );
}
function __piGrepV38Collect(files, re, opt) {
  const rows = [];
  const perFile = [];
  let scanned = 0;
  let budgetHit = false;
  const BUDGET = 8e6;
  for (const G of files) {
    const content = String(G.content == null ? "" : G.content);
    if (scanned + content.length > BUDGET) { budgetHit = true; break; }
    scanned += content.length;
    const lines = content.split("\n");
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      const m = re.exec(lines[i]);
      if (!m) continue;
      count++;
      rows.push({ path: G.path, line: i + 1, idx: m.index, lines: lines });
    }
    if (count) perFile.push({ path: G.path, count: count });
  }
  const total = rows.length;
  const page = rows.slice(opt.offset, opt.offset + opt.limit);
  const perPage = perFile.slice(opt.offset, opt.offset + opt.limit);
  return {
    page: page,
    perPage: perPage,
    total: total,
    fileHits: perFile.length,
    perFile: perFile,
    budgetHit: budgetHit,
    scanned: scanned,
  };
}
function __piGrepV38Render(r, opt) {
  const out = [];
  if (opt.note) out.push(opt.note);
  if (opt.mode === "count" || opt.mode === "files") {
    for (const f of r.perPage) {
      out.push(opt.mode === "count" ? f.path + ": " + f.count + " 处" : f.path + "  ·  " + f.count + " 处命中");
    }
    if (!r.perPage.length) out.push("(没有匹配)");
    if (r.total)
      out.push(
        "…(合计 " + r.total + " 处命中 / " + r.fileHits + " 个文件" +
          (r.fileHits > opt.offset + r.perPage.length
            ? "；继续用 offset=" + (opt.offset + r.perPage.length)
            : opt.offset > 0 ? "；已跳过前 " + opt.offset + " 个文件" : "") + ")",
      );
  } else if (opt.context > 0) {
    // 先按文件归并命中行，再合并区间，保证重叠上下文不重复、每条命中仍以 `:` 标出
    const byFile = new Map();
    for (const row of r.page) {
      if (!byFile.has(row.path)) byFile.set(row.path, { lines: row.lines, matches: new Map() });
      byFile.get(row.path).matches.set(row.line - 1, row.idx);
    }
    const emit = (path, f, from, to) => {
      for (let i = from; i <= to; i++) {
        const isMatch = f.matches.has(i);
        out.push(
          path + (isMatch ? ":" : "-") + (i + 1) + (isMatch ? ":" : "-") + " " +
            (isMatch ? __piGrepV38Preview(f.lines[i], f.matches.get(i)) : String(f.lines[i]).slice(0, 300)),
        );
      }
    };
    let firstFile = true;
    for (const [path, f] of byFile) {
      if (!firstFile) out.push("--");
      firstFile = false;
      const ranges = [];
      for (const ln of f.matches.keys())
        ranges.push([Math.max(0, ln - opt.context), Math.min(f.lines.length - 1, ln + opt.context)]);
      ranges.sort((a, b) => a[0] - b[0]);
      let cur = null, emitted = false;
      const flush = () => {
        if (!cur) return;
        if (emitted) out.push("--");
        emit(path, f, cur[0], cur[1]);
        emitted = true;
        cur = null;
      };
      for (const rg of ranges) {
        if (!cur) cur = [rg[0], rg[1]];
        else if (rg[0] <= cur[1] + 1) cur[1] = Math.max(cur[1], rg[1]);
        else { flush(); cur = [rg[0], rg[1]]; }
      }
      flush();
    }
  } else {
    for (const row of r.page)
      out.push(row.path + ":" + row.line + ": " + __piGrepV38Preview(row.lines[row.line - 1], row.idx));
    if (!r.page.length) out.push(r.total ? "(offset 超出命中范围)" : "(没有匹配)");
    const next = opt.offset + r.page.length;
    if (r.total > next || opt.offset > 0) {
      out.push(
        "…(共 " + r.total + " 处命中 / " + r.fileHits + " 个文件；本次显示第 " +
          (opt.offset + 1) + "-" + next + " 条" +
          (r.total > next ? "；继续用 offset=" + next : "") + ")",
      );
    }
  }
  if (r.budgetHit) out.push("…(已扫描 " + r.scanned + " 字符达到预算上限，结果可能不完整；请用 path/glob 缩小范围)");
  return out.join("\n");
}

function igBase(t) {
  const e = (y) => Bo(t().workspace, y),
    n = () => t().sessionId,
    s = async (y) => (await re(n(), y)) || (lt(y) ? await re(H, y) : void 0);
  return [
    {
      name: "read",
      label: "读取文件",
      description:
        "读取虚拟文件系统中的文本文件（返回带行号的内容）。文件按会话隔离，共享引导文件只读可见。大文件用 offset/limit 分段读取：默认最多返回前 60000 字符，截断时会提示下一个 offset；指定 offset 时按行读取（默认 400 行，上限 2000 行），行号为文件绝对行号。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径，相对 /workspace 或绝对路径" },
          offset: {
            type: "number",
            description: "可选：起始行号，从 1 开始。读取大文件后半段/日志尾部时使用",
          },
          limit: {
            type: "number",
            description: "可选：最多返回多少行（默认 400，最大 2000）",
          },
        },
        required: ["path"],
      },
      async execute(y, f) {
        const k = e(String(f.path || "")),
          T = await s(k);
        if (!T) return X(`文件不存在：${k}`);
        if (T.blob)
          return X(
            "此文件是二进制附件。请在文件面板下载查看；/artifacts/ 下的文件任务可用 extract 工具提取内容。read 仅读取文本。",
          );
        const __content = String(T.content == null ? "" : T.content);
        if (f.offset !== void 0 || f.limit !== void 0) {
          const __p = __piReadPageV36(__content, f.offset, f.limit);
          return de(`文件 ${k}：
${__p.text}`, {
            path: k,
            bytes: __content.length,
            totalLines: __p.totalLines,
            startLine: __p.startLine,
            endLine: __p.endLine,
            truncated: __p.truncated,
            nextOffset: __p.nextOffset,
          });
        }
        const _ = __content.length > 6e4 ? __content.slice(0, 6e4) : __content;
        let __body = `文件 ${k}：
${sg(_)}`;
        if (__content.length > 6e4) {
          const __total = __content.replace(/\n$/, "").split("\n").length;
          __body +=
            _.indexOf("\n") === -1
              ? "\n…(已在 60000 字符处截断：该文件只有 1 行且超过 60000 字符，无法整行返回；请用 grep 定位或把文件拆成多行)"
              : `\n…(已在 60000 字符处截断，共 ${__total} 行；用 offset=${_.split("\n").length} 继续读取，或用 offset/limit 分段读取大文件)`;
        }
        return de(__body, { path: k, bytes: __content.length });
      },
    },
    {
      name: "write",
      label: "写入文件",
      description:
        "在当前会话的文件空间中新建或整体覆盖一个文件。生成可运行网页时写入单个自包含 HTML。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径" },
          content: { type: "string", description: "完整文件内容" },
        },
        required: ["path", "content"],
      },
      async execute(y, f) {
        const k = e(String(f.path || ""));
        if (!k || k === "/") return X("非法路径");
        const T = String(f.content ?? "");
        return (
          await ne(n(), {
            path: k,
            content: T,
            updated: Date.now(),
            mime: k.endsWith(".html")
              ? "text/html"
              : k.endsWith(".md")
                ? "text/markdown"
                : "text/plain",
          }),
          t().onFileChange(k),
          de(`已写入 ${k}（${T.length} 字符）`, { path: k, bytes: T.length, action: "write" })
        );
      },
    },
    {
      name: "edit",
      label: "编辑文件",
      description:
        "局部修改文件：把一段旧文本替换成新文本。\n" +
        "· 默认要求 old_text 在文件中唯一；要重命名多处用 replace_all=true。\n" +
        "· 一次改多处用 edits:[{old_text,new_text,replace_all?}]，全部成功才写盘（原子）。\n" +
        "· 容错：old_text 带 read 输出左侧的行号前缀、缩进/行尾空格与文件不一致、CRLF 文件，\n" +
        "  都会按文件真实内容匹配（归一化后仍需唯一）。\n" +
        "· old_text 不要写行号前缀；不要用 shell/fs.writeFileSync 重写整份文件来改几行。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string" },
          old_text: { type: "string", description: "要替换的原文（单段修改时用）" },
          new_text: { type: "string", description: "替换后的新文（单段修改时用）" },
          replace_all: {
            type: "boolean",
            description: "默认 false：old_text 必须唯一；true 时替换全部出现",
          },
          edits: {
            type: "array",
            description: "一次多段修改（最多 20 段，原子应用：任一段失败则整份不写）",
            items: {
              type: "object",
              properties: {
                old_text: { type: "string" },
                new_text: { type: "string" },
                replace_all: { type: "boolean" },
              },
              required: ["old_text", "new_text"],
            },
          },
        },
        required: ["path"],
      },
      async execute(y, f) {
        const k = e(String(f.path || "")),
          T = await s(k);
        if (!T) return X(`文件不存在：${k}`);
        const arr = Array.isArray(f.edits) && f.edits.length ? f.edits : null;
        if (arr && arr.length > __piEditV37.maxEdits)
          return X(`一次最多 ${__piEditV37.maxEdits} 段修改，请分批调用`);
        const list = (arr || [
          { old_text: f.old_text, new_text: f.new_text, replace_all: f.replace_all },
        ]).map((x, i) => ({
          i: i,
          oldText: String((x && x.old_text) ?? ""),
          newText: String((x && x.new_text) ?? ""),
          all: !!(x && x.replace_all),
        }));
        for (const it of list)
          if (!it.oldText) return X(`第 ${it.i + 1} 段修改失败：old_text 不能为空`);
        const eol = __piEditEolV37(T.content);
        const src = __piEditLfV37(T.content);
        let work = src;
        const applied = [];
        let total = 0;
        for (const it of list) {
          const r = __piEditApplyV37(work, it.oldText, it.newText, it.all);
          if (r.error)
            return X(`第 ${it.i + 1} 段修改失败：${r.error}${r.hint ? "\n" + r.hint : ""}`);
          work = r.text;
          total += r.count;
          applied.push({ index: it.i + 1, mode: r.mode, count: r.count });
        }
        if (work === src)
          return de(`未修改 ${k}（old_text 与 new_text 相同）`, {
            path: k,
            action: "edit",
            changed: !1,
            count: 0,
            modes: applied.map((a) => a.mode),
          });
        const before = src === "" ? 0 : src.split("\n").length;
        const after = work === "" ? 0 : work.split("\n").length;
        const D = __piEditWithEolV37(work, eol);
        await ne(n(), { ...T, content: D, updated: Date.now() });
        t().onFileChange(k);
        const single = !arr && total === 1;
        const text = single
          ? `已编辑 ${k}`
          : `已编辑 ${k}（${total} 处，+${Math.max(0, after - before)}/-${Math.max(0, before - after)} 行）`;
        return de(text, {
          path: k,
          action: "edit",
          oldText: list[0].oldText.slice(0, 2e3),
          newText: list[0].newText.slice(0, 2e3),
          changed: !0,
          count: total,
          modes: applied.map((a) => a.mode),
          edits: applied,
        });
      },
    },
    {
      name: "list",
      label: "列出文件",
      description: "列出当前会话的文件（可按路径前缀过滤），另附只读的共享引导/技能文件。",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "可选前缀，如 /workspace" } },
        required: [],
      },
      async execute(y, f) {
        const k = f.path ? e(String(f.path)) : "",
          T = await te(n()),
          _ = (await te(H)).filter((D) => lt(D.path)).map((D) => ({ ...D, shared: !0 })),
          P = [...T, ..._].filter((D) => !k || D.path.startsWith(k));
        if (!P.length) return de("(工作区为空)", { count: 0 });
        const R = P.map(
          (D) =>
            `${D.path}  ·  ${D.content.length} B${"shared" in D && D.shared ? "  · 共享只读" : ""}`,
        );
        return de(
          R.join(`
`),
          { count: P.length },
        );
      },
    },
    {
      name: "delete",
      label: "删除文件",
      description: "删除当前会话中的一个文件（共享资源不可删除）。",
      parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      async execute(y, f) {
        const k = e(String(f.path || ""));
        return (await re(n(), k))
          ? (await Mt(n(), k), t().onFileChange(), de(`已删除 ${k}`, { path: k, action: "delete" }))
          : X(`文件不存在：${k}（共享资源只读，无法删除）`);
      },
    },
    {
      name: "preview",
      label: "登记资源",
      description:
        "把指定文件登记为对话末尾的资源卡片（不弹窗）。生成 html / md / 图像等产物后应调用，供用户查看与下载。",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "要展示的文件路径" } },
        required: ["path"],
      },
      async execute(y, f) {
        const k = e(String(f.path || ""));
        return (await s(k))
          ? (t().onPreview(k),
            de(`已把 ${k} 登记到对话末尾的资源卡片（artifacts.md）`, { path: k, previewPath: k }))
          : X(`文件不存在：${k}`);
      },
    },
    {
      name: "skill",
      label: "加载 Skill",
      description:
        "仅当系统提示词 <available_skills> 中明确列出某个 skill 时，才按该确切名称加载其完整指令。若列表为空或显示「无」，禁止调用本工具，也禁止编造 skill 名称；请直接用 read/write/edit/shell/preview 完成任务。",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "必须是 <available_skills> 中 <name> 列出的确切名称；列表为空时不要调用本工具",
          },
        },
        required: ["name"],
      },
      async execute(y, f) {
        const r = __PI_V2.executeSkillTool(t().skills, f.name);
        return r.ok ? de(r.text, r.meta) : X(r.text);
      },
    },
    {
      name: "shell",
      label: "运行代码",
      description:
        "在持久隔离沙箱中执行 JavaScript 或 Python 并返回输出。JS 运行在浏览器 Web Worker：只有 fs.readFileSync/writeFileSync/existsSync/list、console、标准 JS 与定时器；没有 require/module/exports/process/Buffer/DOM/npm 包/网络，不要使用 Node.js 专有语法；需要库或文件解析请改用 python。执行前会静态预检 npm/第三方 require/DOM/ESM 包导入并直接给出降级建议。fs 支持相对路径与 readFileSync/writeFileSync/appendFileSync/existsSync/mkdirSync/readdirSync/statSync/copyFileSync/list，另有 console.assert/table/time/timeEnd。language=python 走 Pyodide v314.0.7（按需加载：仅执行 python 时才启动运行时；发行版内置包自动加载，其他纯 Python 包在代码里用 import micropip; await micropip.install('包名') 从 PyPI 安装）。执行前会话文本文件与共享引导/技能文件全量同步进沙箱（JS 用 fs.readFileSync/writeFileSync；Python 直接 open() 绝对路径，如 /workspace/a.md），执行后 /workspace/** 的变更自动写回。超时：JS 默认 10 秒、Python 默认 90 秒，可用 timeout 毫秒调整（1000-180000）。涉及 npm 依赖、多文件 Node 工程、构建工具或 Node CLI 等复杂代码时，直接调用 deploy 工具启动 WebContainer 运行时（真实 npm install / spawn；外部数据用 fetch 经 /api/proxy 取回后 mount 成文件替代 curl）。",
      parameters: {
        type: "object",
        properties: {
          code: { type: "string", description: "要执行的代码" },
          language: {
            type: "string",
            enum: ["javascript", "python"],
            description: "执行语言，默认 javascript",
          },
          timeout: { type: "number", description: "可选超时毫秒（1000-180000）" },
        },
        required: ["code"],
      },
      async execute(y, f) {
        const k = String(f.code || "");
        if (!k.trim()) return X("code 不能为空");
        if (k.length > 2e5) return X("代码过长（200KB 上限）");
        const T = f.language === "python" ? "python" : "javascript",
          _ = Math.min(
            Math.max(Math.round(Number(f.timeout) || (T === "python" ? 9e4 : 1e4)), 1e3),
            18e4,
          );
        let P;
        try {
          const L = await og(n());
          P = await ng({ language: T, code: k, timeoutMs: _, files: L });
        } catch (L) {
          return X(String(L?.message || L));
        }
        const R = [];
        for (const L of P.files) {
          const G = L.path.startsWith("/") ? L.path : Bo("/workspace", L.path);
          if (!(!G.startsWith("/workspace/") && !lt(G)) && !(L.content.length > 2 * 1024 * 1024))
            try {
              await ne(n(), {
                path: G,
                content: L.content,
                updated: Date.now(),
                mime: "text/plain",
              }),
                R.push(G),
                t().onFileChange(G);
            } catch {}
        }
        if (P.error) {
          const L =
            (P.logs.length
              ? `输出：
${P.logs.join(`
`)}

`
              : "") + `执行出错：${String(P.error)}`;
          return X(L);
        }
        const D = [];
        return (
          P.logs.length &&
            D.push(`输出：
${P.logs.join(`
`)}`),
          R.length && D.push(`已写回文件：${R.join("、")}`),
          de(
            (D.length
              ? D.join(`

`)
              : "(无输出)") +
              (P.durationMs != null
                ? `

耗时 ${P.durationMs}ms · 写回 ${R.length} 个文件`
                : ""),
            { language: T, logs: P.logs.slice(0, 50), written: R },
          )
        );
      },
    },
    {
      name: "grep",
      label: "搜索文件内容",
      description:
        "在当前会话与共享只读文件的文本内容中按正则搜索。默认输出「路径:行号: 行」，命中行超过 300 字符时以命中位置为中心取窗口并标注省略量。\n" +
        "· 需要看上下文用 context=2（前后各 N 行，0-10），上下文行为「路径-行号- 行」，分组间用 -- 分隔。\n" +
        "· 只想知道文件清单/每文件条数用 outputMode=files / count，避免把整行都灌进上下文。\n" +
        "· 命中多时用 limit(1-500，默认 200) 与 offset 分页；尾部会给 total 与 nextOffset。\n" +
        "· glob 按路径过滤（如 \"*.js,**/src/*.ts\"）；二进制附件跳过。非法正则会按字面量搜索。\n" +
        "· 回溯爆炸风险的正则会被拒绝（allowComplexRegex=true 可显式放行）。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "正则表达式，如 console\\.(log|error)" },
          path: { type: "string", description: "可选：只搜索该前缀下的文件，如 /workspace" },
          glob: { type: "string", description: "可选：按路径 glob 过滤，逗号分隔，如 *.js,**/src/*.ts" },
          caseSensitive: { type: "boolean", description: "是否区分大小写，默认不区分" },
          context: { type: "number", description: "可选：每处命中前后各显示几行上下文（0-10，默认 0）" },
          outputMode: {
            type: "string",
            enum: ["content", "files", "count"],
            description: "content=命中行（默认）；files=只列含命中的文件；count=每个文件的命中数",
          },
          limit: { type: "number", description: "可选：本次最多返回多少条命中/多少个文件（1-500，默认 200）" },
          offset: { type: "number", description: "可选：跳过前 N 条命中，用于分页（默认 0）" },
          allowComplexRegex: {
            type: "boolean",
            description: "默认 false：拒绝有回溯爆炸风险的正则；确认安全时可显式放行",
          },
        },
        required: ["pattern"],
      },
      async execute(y, f) {
        const k = String(f.pattern || "");
        if (!k) return X("pattern 不能为空");
        const mode = String(f.outputMode || "content");
        if (["content", "files", "count"].indexOf(mode) < 0)
          return X("outputMode 只能是 content / files / count");
        const limit = __piGrepV38Int(f.limit, 200, 1, 500);
        const offset = __piGrepV38Int(f.offset, 0, 0, 1e6);
        const context = __piGrepV38Int(f.context, 0, 0, 10);
        if (f.context !== void 0 && Number(f.context) > 10)
          return X("context 上限为 10 行；需要整段内容请用 read offset/limit");
        const globs = __piGrepV38GlobList(f.glob);
        const cmp = __piGrepV38Compile(k, f.caseSensitive ? "" : "i", f.allowComplexRegex === !0);
        if (cmp.error) return X(cmp.error);
        const _ = f.path ? e(String(f.path)) : "",
          P = await te(n()),
          R = (await te(H)).filter((G) => lt(G.path)),
          D = [...P, ...R].filter(
            (G) => (!_ || G.path.startsWith(_)) && __piGrepV38GlobOk(globs, G.path),
          ),
          files = D.filter((G) => !G.blob);
        const r = __piGrepV38Collect(files, cmp.re, { limit, offset, context });
        const text = __piGrepV38Render(r, {
          mode: mode,
          limit: limit,
          offset: offset,
          context: context,
          note: cmp.note,
        });
        const nextOffset =
          mode === "content"
            ? (r.total > offset + r.page.length ? offset + r.page.length : null)
            : (r.fileHits > offset + r.perPage.length ? offset + r.perPage.length : null);
        return de(text, {
          count: mode === "content" ? r.page.length : r.perPage.length,
          matched: r.total,
          total: r.total,
          fileHits: r.fileHits,
          offset: offset,
          nextOffset: nextOffset,
          truncated: nextOffset != null || r.budgetHit,
          mode: mode,
          context: context,
          literal: cmp.literal === !0,
          glob: String(f.glob || ""),
        });
      },
    },
    {
      name: "find",
      label: "查找文件名",
      description:
        "按正则过滤当前会话与共享资源的文件路径，快速定位文件。默认最多返回 200 个（limit 1-1000）；" +
        "超过时尾部给出总数与 nextOffset，用 offset 继续翻页，避免一次灌入几千行路径。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "匹配文件路径的正则表达式，如 \\.html$" },
          path: { type: "string", description: "可选：只在该前缀下查找" },
          limit: { type: "number", description: "可选：本页最多返回多少个文件（1-1000，默认 200）" },
          offset: { type: "number", description: "可选：跳过前 N 个匹配文件，用于翻页（默认 0）" },
        },
        required: ["pattern"],
      },
      async execute(y, f) {
        const k = String(f.pattern || "");
        if (!k) return X("pattern 不能为空");
        let T;
        try {
          T = new RegExp(k, "i");
        } catch (L) {
          return X(`正则表达式无效：${L?.message || L}`);
        }
        const limit = __piGrepV38Int(f.limit, 200, 1, 1000),
          offset = __piGrepV38Int(f.offset, 0, 0, 1e6),
          _ = f.path ? e(String(f.path)) : "",
          P = await te(n()),
          R = (await te(H)).filter((L) => lt(L.path)),
          D = [...P, ...R].filter((L) => (!_ || L.path.startsWith(_)) && T.test(L.path));
        if (!D.length) return de("(没有匹配的文件)", { count: 0, matched: 0, total: 0, offset, nextOffset: null });
        const page = D.slice(offset, offset + limit);
        const rows = page.map(
          (L) => `${L.path}  ·  ${L.blob ? `二进制 ${L.blob.size} B` : `${L.content.length} B`}`,
        );
        const next = offset + page.length;
        if (D.length > next || offset > 0)
          rows.push(
            `…(共 ${D.length} 个匹配文件；本次显示第 ${offset + 1}-${next} 个` +
              (D.length > next ? `；继续用 offset=${next}` : "") +
              ")",
          );
        return de(rows.join("\n"), {
          count: page.length,
          matched: D.length,
          total: D.length,
          offset: offset,
          nextOffset: D.length > next ? next : null,
          truncated: D.length > next,
        });
      },
    },
    {
      name: "extract",
      label: "提取附件内容",
      description:
        "提取 /artifacts/ 下一个文件任务的内容：docx/xlsx/pptx 解析为正文、标题与 Markdown 表格，文本类直接读取，pdf/image 返回说明。处理用户上传的附件前应先调用。",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "文件任务路径，如 /artifacts/合同.docx（见消息中的 <file path=.../>）",
          },
        },
        required: ["path"],
      },
      async execute(y, f) {
        const k = e(String(f.path || ""));
        if (!k.startsWith("/artifacts/"))
          return X(
            "extract 仅处理 /artifacts/ 下的文件任务（用户上传的附件）；其他文件请用 read。",
          );
        const T = (await Qs(n())).find((P) => P.path === k),
          _ = await re(n(), k);
        if (!_) return X(`文件不存在：${k}`);
        T && ((T.status = "processing"), (T.updatedAt = Date.now()), await Ss(T));
        try {
          const P = T?.detected_type || es(k, _.mime),
            R = await eg(P, _.blob ? _.blob : _.content);
          T && ((T.status = "processed"), (T.blocks = R), (T.updatedAt = Date.now()), await Ss(T));
          const D = R.map(
              (
                G,
                st,
              ) => `[${st + 1}] ${G.type === "table" ? "表格" : G.type === "heading" ? "标题" : G.type === "meta" ? "说明" : "文本"}：
${G.text}`,
            ).join(`

`),
            L =
              D.length > 12e3
                ? D.slice(0, 12e3) +
                  `
…(对话内已截断，完整内容已存入文件任务，需要时可指定更小的段落再次处理)`
                : D;
          return de(
            `已提取 ${k}（${R.length} 个内容块，类型 ${P}）：

${L}`,
            { path: k, file_id: T?.file_id, detected_type: P, blocks: R.length, action: "extract" },
          );
        } catch (P) {
          return (
            T &&
              ((T.status = "failed"),
              (T.meta = { ...T.meta, error: String(P?.message || P).slice(0, 300) }),
              (T.updatedAt = Date.now()),
              await Ss(T)),
            X(`提取失败：${P?.message || P}`)
          );
        }
      },
    },
    {
      name: "crawl",
      label: "运行爬虫",
      description: "抓取外部 https 网页并多轮回灌：经同源 /api/proxy（内置 SSRF 白名单）代取，解析标题/链接/摘要，原文落盘 /workspace/crawl/ 供 read 读取。可反复调用，调整 urls/depth/maxPages/selector/sameHost 重试直到取回目标内容。",
      parameters: {
        type: "object",
        properties: {
          urls: { type: "array", items: { type: "string" }, description: "起始 https 网页 URL 列表（必填，最多 8 条）" },
          depth: { type: "number", description: "按页面链接继续抓取的轮数 0..2，默认 0" },
          maxPages: { type: "number", description: "每轮最多抓取页数 1..8，默认 4" },
          sameHost: { type: "boolean", description: "下一批链接是否限定与起始页同主机，默认 true" },
          selector: { type: "string", description: "可选 CSS 选择器，只抽取匹配元素的文本" }
        },
        required: ["urls"]
      },
      async execute(y, f) {
        const BAN = new Set(["key", "api_key", "apikey", "access_key", "access_token", "token", "secret", "password", "signature"]);
        const SEG = new Set(["admin", "debug", "metrics", "internal", "actuator", "management", "_admin"]);
        const safe = (raw) => {
          let u; try { u = new URL(raw); } catch (e2) { return { ok: false, why: "URL 无效" }; }
          if (u.protocol !== "https:") return { ok: false, why: "仅允许 https" };
          if (u.username || u.password) return { ok: false, why: "URL 带凭据" };
          let h = u.hostname.toLowerCase(); if (h.endsWith(".")) h = h.slice(0, -1);
          if (h === "localhost" || h.endsWith(".localhost")) return { ok: false, why: "内网地址" };
          if (/\.(nip\.io|sslip\.io|loca\.lt|trycloudflare\.com)$/.test(h)) return { ok: false, why: "DNS 重绑定域名" };
          if (/^\d+(\.\d+)*$/.test(h) || /^0x[0-9a-f]+$/i.test(h) || (/^[0-9a-f.]+$/i.test(h) && /\d/.test(h) && h.includes("."))) return { ok: false, why: "内网地址" };
          const segs = u.pathname.toLowerCase().split("/").filter(Boolean);
          if (segs.some((q) => SEG.has(q) || q.startsWith("_ah") || q.startsWith("__"))) return { ok: false, why: "管理路径" };
          for (const k of u.searchParams.keys()) if (BAN.has(k.toLowerCase())) return { ok: false, why: "URL 携带密钥参数" };
          return { ok: true, url: u.href };
        };
        const get = async (u) => {
          const r = await fetch("/api/proxy", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: u, headers: { "User-Agent": "one-agent-crawler/1.0", "Accept-Language": "zh-CN,zh;q=0.9" } })
          });
          if (!r.ok) throw new Error("HTTP " + r.status + " " + (await r.text()).slice(0, 120));
          return await r.text();
        };
        const start = Array.isArray(f.urls) ? f.urls.map(String) : [];
        if (!start.length) return X("urls 不能为空");
        const depth = Math.max(0, Math.min(2, Number(f.depth) || 0));
        const cap = Math.max(1, Math.min(8, Number(f.maxPages) || 4));
        const same = f.sameHost !== false;
        const first = safe(start[0]);
        const home = first.ok ? new URL(first.url).hostname : null;
        const seen = new Set(), rounds = [], saved = [];
        let cur = start.slice(0, cap);
        for (let d = 0; d <= depth && cur.length; d++) {
          const pages = [];
          for (const raw of cur) {
            const s = safe(raw);
            if (!s.ok) { pages.push({ url: raw, error: s.why }); continue; }
            if (seen.has(s.url)) { pages.push({ url: s.url, error: "已抓取" }); continue; }
            seen.add(s.url);
            try {
              const html = await get(s.url);
              const doc = new DOMParser().parseFromString(html, "text/html");
              const title = (doc.querySelector("title") || {}).textContent || "";
              const links = [];
              doc.querySelectorAll("a[href]").forEach((a) => {
                try { const v = new URL(a.getAttribute("href"), s.url).href; if (v.startsWith("https://")) links.push(v); } catch (e3) {}
              });
              let excerpt = (doc.body ? doc.body.textContent : "").trim().replace(/\s+/g, " ").slice(0, 260);
              if (f.selector) {
                const picked = [];
                try { doc.querySelectorAll(String(f.selector)).forEach((n) => picked.push((n.textContent || "").trim())); } catch (e4) {}
                if (picked.length) excerpt = picked.filter(Boolean).join(" | ").slice(0, 400);
              }
              const p = "/workspace/crawl/r" + d + "_" + saved.length + ".html";
              const k = e(p);
              await ne(n(), { path: k, content: html, updated: Date.now(), mime: "text/html" });
              t().onFileChange(k);
              saved.push(k);
              pages.push({ url: s.url, status: "ok", bytes: html.length, title, links: links.length, file: k, excerpt, _links: links });
            } catch (err) {
              pages.push({ url: s.url, error: String(err && err.message || err).slice(0, 140) });
            }
          }
          rounds.push(pages);
          const next = [];
          for (const p of pages) for (const l of (p._links || [])) {
            if (next.length >= cap) break;
            const s = safe(l);
            if (!s.ok || seen.has(s.url)) continue;
            if (same && home && new URL(s.url).hostname !== home) continue;
            next.push(s.url);
          }
          cur = next;
        }
        const all = rounds.flat();
        const okc = all.filter((p) => p.status === "ok").length;
        const failc = all.length - okc;
        const lines = ["爬虫完成：成功 " + okc + " 页 / 跳过 " + failc + " 页，共 " + rounds.length + " 轮。"];
        rounds.forEach((pages, i) => {
          lines.push("\n[第 " + i + " 轮]");
          pages.forEach((p) => {
            lines.push(p.status === "ok"
              ? "  OK   " + p.url + " | " + p.bytes + " B | " + (p.title || "(无标题)").slice(0, 60) + " | 链接 " + p.links + " | " + p.file + "\n       " + (p.excerpt || "").slice(0, 110)
              : "  SKIP " + p.url + " <- " + p.error);
          });
        });
        lines.push("\n原文已落盘 /workspace/crawl/，可用 read 读取；需要更多内容就调整 urls/depth/selector 再调用本工具。");
        const details = {
          action: "crawl", rounds: rounds.length, saved: saved,
          pages: all.map((p) => ({ url: p.url, status: p.status || "error", bytes: p.bytes || 0,
            title: p.title || "", links: p.links || 0, file: p.file || null, error: p.error || null }))
        };
        return de(lines.join("\n").slice(0, 12000), details);
      }
    },
    {
      name: "deploy",
      label: "部署预览",
      description: "把 /workspace 中的项目挂载到浏览器内 WebContainer，安装依赖并启动开发服务器，返回可访问预览地址并在前端打开预览卡片。仅当用户明确要求运行/部署/预览项目时调用。",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "启动命令，默认 npm" },
          args: { type: "array", items: { type: "string" }, description: '例如 ["run","dev"]' },
          install: { type: "boolean", description: "启动前是否执行 npm install，默认 true" }
        }
      },
      async execute(y, f) {
        var panel = window.__piDeployPanel;
        function fail(msg) {
          try { if (panel) panel('error', msg); } catch (e) {}
          return X(msg);
        }
        try { if (panel) panel('open'); } catch (e) {}
        var sid = t().sessionId;
        var rows = await te(sid);
        var files = {};
        for (var r of rows) {
          if (r.blob || !r.path.startsWith("/workspace/")) continue;
          if (r.path === "/workspace/artifacts.md") continue;
          files[r.path] = r.content;
        }
        if (!files["/workspace/package.json"]) return fail("未找到 /workspace/package.json，无法部署");
        if (f.install !== false) {
          var ir = await window.__piContainerRun({
            files: files, command: "npm", args: ["install"], timeoutMs: 180000
          });
          if (ir.error) return fail("依赖安装失败：" + ir.error + "\n" + (ir.logs || []).join(""));
        }
        var res = await window.__piContainerDeploy({
          files: files, command: f.command || "npm", args: f.args || ["run", "dev"]
        });
        if (res.error || !res.url) return fail("部署失败：" + (res.error || "未拿到预览地址"));
        try { if (panel) panel('ready', { url: res.url, port: res.port }); } catch (e) {}
        return de("已启动 WebContainer 预览：" + res.url + "（端口 " + res.port + "）", {
          previewUrl: res.url, port: res.port, logs: res.logs
        });
      }
    },
    {
      name: "extension",
      label: "创建/管理扩展",
      description: "创建并立即载入运行 one-agent 声明式扩展，也可列出/启用/停用/删除。action=create/list/enable/disable/remove；create 需要 name、prompt、kind(prompt|context|before-tool)，可选 denyTools、maxToolChars。模型创建的扩展立即 trusted+enabled，从下一轮请求起注入系统提示生效，用户可在「扩展与模板」面板关闭或删除。仅限声明式纯数据，不执行任意代码。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["create", "list", "enable", "disable", "remove"], description: "操作类型，默认 create" },
          name: { type: "string", description: "create 必填：扩展名称（<=80 字符）" },
          prompt: { type: "string", description: "create 必填：扩展提示文本（<=16000 字符）；prompt 类会注入系统提示的 ext_<id> 段" },
          kind: { type: "string", enum: ["prompt", "context", "before-tool"], description: "create 必填：prompt 注入提示词；context 截断工具输出；before-tool 按 denyTools 屏蔽工具" },
          denyTools: { type: "array", items: { type: "string" }, description: "before-tool 可选：要从工具声明里移除的工具名" },
          maxToolChars: { type: "number", description: "context 可选：工具输出字符上限 500..60000" },
          id: { type: "string", description: "enable/disable/remove 必填：扩展 id（由 create / list 返回）" }
        },
        required: ["action"]
      },
      async execute(y, f) {
        const A = String(f.action || "create").toLowerCase();
        const exts = (t() && typeof t().getExtensions === "function")
          ? t().getExtensions()
          : (typeof w !== "undefined" && w && Array.isArray(w.extensions)
              ? w.extensions : null);
        if (!Array.isArray(exts)) return X("扩展列表不可用");
        const brief = (x) => ({ id: x.id, name: x.name, kind: x.kind || "prompt",
          enabled: !!x.enabled, trusted: !!x.trusted, origin: x.origin || "ui" });
        if (A === "list") {
          const rows = exts.map(brief);
          const body = rows.length
            ? rows.map((r, i) => "  " + (i + 1) + ". " + r.id + " | " + r.name + " | " + r.kind
                + " | " + (r.enabled && r.trusted ? "已生效" : "未生效") + " | 来源 " + r.origin).join("\n")
            : "  （无）";
          return de("当前扩展 " + rows.length + " 个：\n" + body,
            { action: "extension.list", count: rows.length, extensions: rows });
        }
        if (A === "create") {
          const KINDS = ["prompt", "context", "before-tool"];
          const nm = String(f.name || "").trim();
          const pr = String(f.prompt || "");
          const kd = String(f.kind || "prompt");
          if (!nm || !pr) return X("create 需要 name 与 prompt");
          if (KINDS.indexOf(kd) < 0) return X("kind 只能是 prompt / context / before-tool");
          if (exts.length >= 24) return X("扩展数量已达上限 24，请先用 action=remove 清理");
          const ALLOW = ["read", "write", "edit", "list", "delete", "preview", "skill",
            "shell", "grep", "find", "extract", "crawl", "deploy", "extension"];
          const deny = Array.isArray(f.denyTools)
            ? f.denyTools.map(String).filter((s) => ALLOW.indexOf(s) >= 0) : [];
          const maxChars = Math.min(6e4, Math.max(500, Number(f.maxToolChars) || 5e3));
          const id = "ext-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
          exts.push({ id: id, name: nm.slice(0, 80), prompt: pr.slice(0, 16e3),
            enabled: !0, trusted: !0, kind: kd, origin: "agent",
            config: { denyTools: deny, maxToolChars: maxChars } });
          await pe();
          C("扩展「" + nm.slice(0, 40) + "」已创建并启用");
          return de("扩展已创建并立即载入运行：id=" + id + " | name=" + nm + " | kind=" + kd
            + " | enabled=true | trusted=true | origin=agent。\n从下一轮模型请求起，prompt 类扩展会注入系统提示的 ext_"
            + id + " 段并生效；before-tool 的 denyTools 会在工具集装配时生效；context 的 maxToolChars 会在请求投影时生效。"
            + "用户可在「扩展与模板」面板关闭或删除。可用 action=list 复核。",
            { action: "extension.create", id: id, name: nm, kind: kd,
              enabled: !0, trusted: !0, origin: "agent", total: exts.length });
        }
        const id = String(f.id || "");
        const ix = exts.findIndex((x) => x.id === id);
        if (ix < 0) return X("找不到扩展 id：" + id + "（先用 action=list 查看）");
        if (A === "remove") {
          const g = exts.splice(ix, 1)[0];
          await pe();
          C("扩展「" + g.name + "」已删除");
          return de("已删除扩展 " + id + "（" + g.name + "）",
            { action: "extension.remove", id: id, total: exts.length });
        }
        if (A === "enable" || A === "disable") {
          const on = A === "enable";
          exts[ix].enabled = on;
          if (on) exts[ix].trusted = !0;
          await pe();
          C("扩展「" + exts[ix].name + "」已" + (on ? "启用" : "停用"));
          return de("扩展 " + id + " 已" + (on ? "启用" : "停用") + "（下一轮请求起生效）",
            { action: "extension." + A, id: id, enabled: on,
              trusted: !!exts[ix].trusted, total: exts.length });
        }
        return X("未知 action：" + A + "（可用 create/list/enable/disable/remove）");
      }
    },
  ];
}
function rg(t, e) {
  return t.filter((n) =>
    n.allowedToolsInclude ? n.allowedToolsInclude.some((s) => e.includes(s)) : e.includes(n.name),
  );
}
async function og(t) {
  const e = [],
    n = new Set();
  let s = 0;
  const i = (r) => {
    r.blob ||
      e.length >= 400 ||
      n.has(r.path) ||
      r.content.length > 512 * 1024 ||
      s + r.content.length > 4 * 1024 * 1024 ||
      (n.add(r.path), (s += r.content.length), e.push({ path: r.path, content: r.content }));
  };
  for (const r of await te(t))
    (r.path.startsWith("/workspace/") || r.path.startsWith("/artifacts/")) && i(r);
  for (const r of (await te(H)).filter((o) => lt(o.path))) i(r);
  return e;
}
function tc(t) {
  let e = (t || "").trim().replace(/\s+/g, "");
  e || (e = "https://api.openai.com/v1"), /^https?:\/\//i.test(e) || (e = "https://" + e);
  let n;
  try {
    n = new URL(e);
  } catch {
    n = new URL("https://api.openai.com/v1");
  }
  const s = `${n.protocol}//${n.host}`,
    i = [];
  for (const l of n.pathname.split("/").filter(Boolean)) i[i.length - 1] !== l && i.push(l);
  const r = i.length ? "/" + i.join("/") : "",
    o = /generativelanguage\.googleapis\.com/i.test(n.host);
  return {
    root: s,
    openaiBase: r ? s + r : s + "/v1",
    geminiBase: r ? s + r : s + "/v1beta",
    ollamaBase: r ? s + r : s,
    azureBase: /\/openai$/i.test(r) ? s + r.replace(/\/openai$/i, "") : s + r,
  };
}
function ag(t) {
  if (!t) return "";
  return $p(t);
}
function lg() {
  return { input: 0, output: 0, totalTokens: 0, cost: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}
function be(t) {
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}
// [DSML 兼容] DeepSeek 新版模型把工具调用包在 DSML 信封里（<｜DSML｜tool_calls> /
// <｜DSML｜invoke name="..."> / <｜DSML｜parameter ...>value</...>），部分 OpenAI 兼容网关
// 会把这段信封直接泄漏进 content 文本。前端原本只认 <tool_call> 与原生 tool_calls，
// 于是整段被当正文、stopReason 判成 stop、工具不执行、回合直接终止。
// 这里做一次旁路还原：把泄漏的 DSML 信封解析成结构化 toolCall，并从正文剥离标签。
// 兼容：全角｜(U+FF5C)/ASCII |、连续竖线、tool_calls 与 calls 两种 wrapper、
// 完整与畸形/缺失闭合标签、string=true/false、多个 invoke；正文不含 DSML 时零改动。
function __dsmlHeal(text) {
  if (!text || text.indexOf("DSML") < 0) return { text: text || "", calls: [] };
  var tagRe = /<\s*(\/)?\s*[\uff5c|]+\s*DSML\s*[\uff5c|]+\s*([\s\S]*?)>/g;
  var tags = [], m;
  while ((m = tagRe.exec(text)))
    tags.push({ start: m.index, end: m.index + m[0].length, close: !!m[1], body: m[2].trim() });
  if (!tags.length) return { text: text, calls: [] };
  var calls = [], cut = [], i, g, b;
  for (i = 0; i < tags.length; i++) cut.push([tags[i].start, tags[i].end]);
  var curCall = null, curParam = null, valStart = -1;
  for (i = 0; i < tags.length; i++) {
    g = tags[i];
    b = g.body.replace(/^[\uff5c|\s]+/, "");
    if (/^(tool_calls|calls|tool_call)\b/i.test(b)) continue;
    if (/^parameter\b/i.test(b)) {
      if (g.close || curParam) {
        if (curParam && valStart >= 0 && curCall) {
          var raw = text.slice(valStart, g.start), val = raw;
          if (curParam.json) {
            try {
              val = JSON.parse(raw.trim());
            } catch (e) {
              val = raw;
            }
          }
          curCall.arguments[curParam.name] = val;
          cut.push([valStart, g.start]);
        }
        curParam = null, valStart = -1;
      } else {
        var pm = /^parameter\b[^>]*?\bname\s*=\s*"([^"]+)"/i.exec(b);
        if (pm) {
          curParam = { name: pm[1], json: /\bstring\s*=\s*"false"/i.test(b) };
          valStart = g.end;
        }
      }
      continue;
    }
    if (/^invoke\b/i.test(b)) {
      var nm = /^invoke\b[^>]*?\bname\s*=\s*"([^"]+)"/i.exec(b);
      if (g.close || (curCall && !nm)) {
        curCall = null, curParam = null;
      } else if (nm) {
        curCall = {
          type: "toolCall",
          id: "call_dsml_" + (calls.length + 1),
          name: nm[1],
          arguments: {},
        };
        calls.push(curCall);
      }
    }
  }
  // 畸形信封缺闭合标签时，把最后一个参数值收到文末
  if (curParam && valStart >= 0 && curCall) {
    var raw2 = text.slice(valStart), val2 = raw2;
    if (curParam.json) {
      try {
        val2 = JSON.parse(raw2.trim());
      } catch (e) {
        val2 = raw2;
      }
    }
    curCall.arguments[curParam.name] = val2;
    cut.push([valStart, text.length]);
  }
  if (!calls.length) return { text: text, calls: [] };
  // 剥离所有 DSML 标签与参数值区间，剩余即为真正的正文
  cut.sort(function (x, y) {
    return x[0] - y[0];
  });
  var out = [], pos = 0;
  for (i = 0; i < cut.length; i++) {
    if (cut[i][0] > pos) out.push(text.slice(pos, cut[i][0]));
    pos = Math.max(pos, cut[i][1]);
  }
  out.push(text.slice(pos));
  var clean = out.join("").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  return { text: clean, calls: calls };
}
const _s = "<tool_call>",
  Rn = "</tool_call>";
function cg(t) {
  const e = [];
  let n = "",
    s = 0;
  for (; s < t.length; ) {
    const i = t.indexOf(_s, s);
    if (i < 0) {
      n += t.slice(s);
      break;
    }
    const r = t.indexOf(Rn, i + _s.length);
    if (r < 0) {
      n += t.slice(s);
      break;
    }
    const o = t.slice(i + _s.length, r).trim(),
      l = be(o);
    let a = null;
    if (
      (l && typeof l == "object" && (a = Array.isArray(l) ? l : [l]),
      a && a.length && a.every((c) => c && typeof c.name == "string"))
    ) {
      n += t.slice(s, i);
      for (const c of a) {
        let d = c.arguments ?? c.args ?? {};
        typeof d == "string" && (d = be(d) ?? { _raw: d }),
          (!d || typeof d != "object" || Array.isArray(d)) && (d = { value: d }),
          e.push({
            type: "toolCall",
            id: c.id || `call_${e.length + 1}`,
            name: c.name,
            arguments: d,
          });
      }
      s = r + Rn.length;
    } else (n += t.slice(s, r + Rn.length)), (s = r + Rn.length);
  }
  return { text: n, calls: e };
}
function dg(t) {
  return t.length
    ? `

## 工具调用协议
本次对话支持以下工具（由运行时真实执行）：
${t.map(
  (n) => `- ${n.name}：${n.description}
  参数：${JSON.stringify(n.parameters)}`,
).join(`
`)}
需要调用时，在回复中输出调用语法（独立成行，可一次输出多个调用）：
${_s}{"name":"工具名","arguments":{参数}}${Rn}
等待工具结果返回后再继续。不要伪造工具结果，也不要在工具结果之外重复编造运行效果。`
    : "";
}
function Pe(t) {
  return typeof t == "string"
    ? t
    : Array.isArray(t)
      ? t.map((e) => (typeof e == "string" ? e : (e?.text ?? ""))).join("")
      : "";
}
function vs(t) {
  return Array.isArray(t)
    ? t
        .filter((e) => e?.type === "image")
        .map((e) => ({ mimeType: e.mimeType || "image/png", data: e.data || "" }))
        .filter((e) => e.data)
    : [];
}
function ss(t, e, n, s, i) {
  // v46: 出站前修工具消息配对（悬空/零结果/孤立/重复 → 上游 400）
  s = __piToolPairV46(s);
  const r = tc(t.baseUrl),
    o = t.format,
    l = t.apiKey || "",
    a = t.tools !== "prompt" && n.length > 0,
    c = t.tools === "prompt" && n.length > 0;
  if (o === "openai" || o === "azure" || o === "prompt") {
    const h = [],
      g = c ? e + dg(n) : e;
    g !== void 0 && g !== ""
      ? h.push({ role: "system", content: g })
      : s.some((f) => f.role !== "system") && h.push({ role: "system", content: e });
    let b = null;
    for (const f of s) {
      const k = f.role;
      if (k !== "system")
        if (k === "user") {
          const T = vs(f.content);
          T.length
            ? h.push({
                role: "user",
                content: [
                  ...(typeof f.content == "string"
                    ? [{ type: "text", text: f.content }]
                    : Array.isArray(f.content)
                      ? f.content
                          .filter((_) => _.type === "text")
                          .map((_) => ({ type: "text", text: _.text }))
                      : []),
                  ...T.map((_) => ({
                    type: "image_url",
                    image_url: { url: `data:${_.mimeType};base64,${_.data}` },
                  })),
                ],
              })
            : h.push({ role: "user", content: Pe(f.content) });
        } else if (k === "assistant") {
          const T = Array.isArray(f.content) ? f.content : [];
          let _ = T.filter((R) => R.type === "text")
            .map((R) => R.text)
            .join("");
          const P = T.filter((R) => R.type === "toolCall"),
            __rs =
              typeof f.reasoning == "string" && f.reasoning
                ? f.reasoning
                : /deepseek/i.test(`${t.baseUrl || ""} ${t.model || ""}`)
                  ? ""
                  : void 0;
          __rs && _ && _.startsWith(__rs) && (_ = _.slice(__rs.length));
          const __rm = __rs !== void 0 ? { reasoning_content: __rs } : {};
          P.length
            ? (h.push({
                role: "assistant",
                content: _ || null,
                ...__rm,
                tool_calls: P.map((R) => ({
                  id: R.id || `call_${Math.random().toString(36).slice(2)}`,
                  type: "function",
                  function: { name: R.name, arguments: JSON.stringify(R.arguments ?? {}) },
                })),
              }),
              (b = P[0].id || b))
            : _
              ? h.push({ role: "assistant", content: _, ...__rm })
              : __rs !== void 0 && h.push({ role: "assistant", content: "", ...__rm });
        } else
          k === "toolResult" &&
            h.push({ role: "tool", tool_call_id: f.toolCallId, content: Pe(f.content) });
    }
    const y = { model: t.model, messages: h, max_tokens: t.maxTokens, temperature: t.temperature };
    /deepseek/i.test(`${t.model || ""} ${t.baseUrl || ""}`) && (y.thinking = { type: "disabled" });
    if (
      (i && (y.stream = !0),
      a &&
        ((y.tools = n.map((f) => ({
          type: "function",
          function: { name: f.name, description: f.description, parameters: f.parameters },
        }))),
        (y.tool_choice = "auto")),
      o === "azure")
    ) {
      const f = t.azureVersion || "2024-10-21";
      return {
        url: `${r.azureBase}/openai/deployments/${encodeURIComponent(t.model)}/chat/completions?api-version=${encodeURIComponent(f)}`,
        headers: { "Content-Type": "application/json", "api-key": l },
        body: y,
      };
    }
    return {
      url: `${r.openaiBase}/chat/completions`,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${l}` },
      body: y,
    };
  }
  if (o === "anthropic") {
    const h = [];
    for (const b of s)
      if (b.role !== "system")
        if (b.role === "user") {
          const y = vs(b.content);
          h.push({
            role: "user",
            content: y.length
              ? [
                  { type: "text", text: Pe(b.content) },
                  ...y.map((f) => ({
                    type: "image",
                    source: { type: "base64", media_type: f.mimeType, data: f.data },
                  })),
                ]
              : typeof b.content == "string"
                ? b.content
                : [{ type: "text", text: Pe(b.content) }],
          });
        } else if (b.role === "assistant") {
          const y = Array.isArray(b.content) ? b.content : [],
            f = [];
          for (const k of y)
            k.type === "text" && k.text
              ? f.push({ type: "text", text: k.text })
              : k.type === "toolCall" &&
                f.push({ type: "tool_use", id: k.id, name: k.name, input: k.arguments ?? {} });
          f.length && h.push({ role: "assistant", content: f });
        } else
          b.role === "toolResult" &&
            h.push({
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: b.toolCallId,
                  content: Pe(b.content),
                  ...(b.isError ? { is_error: !0 } : {}),
                },
              ],
            });
    const g = { model: t.model, max_tokens: t.maxTokens, messages: h, temperature: t.temperature };
    return (
      e && (g.system = e),
      i && (g.stream = !0),
      a &&
        ((g.tools = n.map((b) => ({
          name: b.name,
          description: b.description,
          input_schema: b.parameters,
        }))),
        (g.tool_choice = { type: "auto" })),
      {
        url: `${r.root}/v1/messages`,
        headers: {
          "Content-Type": "application/json",
          "x-api-key": l,
          "anthropic-version": "2023-06-01",
        },
        body: g,
      }
    );
  }
  if (o === "responses") {
    const h = [];
    for (const b of s)
      if (b.role !== "system") {
        if (b.role === "user") {
          const y = Pe(b.content),
            f = vs(b.content),
            k = [];
          y && k.push({ type: "input_text", text: y });
          for (const T of f)
            k.push({ type: "input_image", image_url: `data:${T.mimeType};base64,${T.data}` });
          h.push({ type: "message", role: "user", content: k });
        } else if (b.role === "assistant") {
          const y = Array.isArray(b.content) ? b.content : [];
          for (const f of y)
            f.type === "text" && f.text
              ? h.push({
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: f.text }],
                })
              : f.type === "toolCall" &&
                h.push({
                  type: "function_call",
                  name: f.name,
                  arguments: JSON.stringify(f.arguments ?? {}),
                  call_id: f.id || `call_${Math.random().toString(36).slice(2)}`,
                });
        } else if (b.role === "toolResult") {
          const y = Pe(b.content);
          h.push({
            type: "function_call_output",
            call_id: b.toolCallId,
            output: JSON.stringify(JSON.stringify(y)),
          });
        }
      }
    const g = {
      model: t.model,
      max_output_tokens: t.maxTokens,
      store: !1,
      input: h,
      temperature: t.temperature,
    };
    return (
      e && (g.instructions = e),
      i && (g.stream = !0),
      a &&
        ((g.tools = n.map((b) => ({
          type: "function",
          name: b.name,
          description: b.description,
          parameters: b.parameters,
          strict: !1,
        }))),
        (g.tool_choice = "auto")),
      {
        url: `${r.openaiBase}/responses`,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${l}` },
        body: g,
      }
    );
  }
  if (o === "gemini") {
    const h = [];
    for (const y of s)
      if (y.role !== "system")
        if (y.role === "user") {
          const f = [],
            k = Pe(y.content);
          k && f.push({ text: k });
          for (const T of vs(y.content))
            f.push({ inline_data: { mime_type: T.mimeType, data: T.data } });
          h.push({ role: "user", parts: f });
        } else if (y.role === "assistant") {
          const f = Array.isArray(y.content) ? y.content : [],
            k = [],
            T = f
              .filter((_) => _.type === "text")
              .map((_) => _.text)
              .join("");
          T && k.push({ text: T });
          for (const _ of f)
            _.type === "toolCall" &&
              k.push({ functionCall: { name: _.name, args: _.arguments ?? {} } });
          k.length && h.push({ role: "model", parts: k });
        } else
          y.role === "toolResult" &&
            h.push({
              role: "user",
              parts: [
                { functionResponse: { name: y.toolName, response: { output: Pe(y.content) } } },
              ],
            });
    const g = {
      contents: h,
      generationConfig: { maxOutputTokens: t.maxTokens, temperature: t.temperature },
    };
    e && (g.systemInstruction = { parts: [{ text: e }] }),
      a &&
        (g.tools = [
          {
            functionDeclarations: n.map((y) => ({
              name: y.name,
              description: y.description,
              parameters: y.parameters,
            })),
          },
        ]);
    const b = i ? "streamGenerateContent?alt=sse" : "generateContent";
    return {
      url: `${r.geminiBase}/models/${encodeURIComponent(t.model)}:${b}`,
      headers: { "Content-Type": "application/json", "x-goog-api-key": l },
      body: g,
    };
  }
  const d = [];
  for (const h of s)
    if (h.role !== "system")
      if (h.role === "user") d.push({ role: "user", content: Pe(h.content) });
      else if (h.role === "assistant") {
        const g = Array.isArray(h.content) ? h.content : [],
          b = g
            .filter((f) => f.type === "text")
            .map((f) => f.text)
            .join(""),
          y = g.filter((f) => f.type === "toolCall");
        y.length
          ? d.push({
              role: "assistant",
              content: b,
              tool_calls: y.map((f) => ({
                function: { name: f.name, arguments: f.arguments ?? {} },
              })),
            })
          : b && d.push({ role: "assistant", content: b });
      } else
        h.role === "toolResult" &&
          d.push({ role: "tool", tool_name: h.toolName, content: Pe(h.content) });
  const u = {
    model: t.model,
    messages: d,
    stream: !!i,
    options: { temperature: t.temperature, num_ctx: t.contextWindow },
  };
  return (
    a &&
      (u.tools = n.map((h) => ({
        type: "function",
        function: { name: h.name, description: h.description, parameters: h.parameters },
      }))),
    {
      url: `${r.ollamaBase}/api/chat`,
      headers: {
        "Content-Type": "application/json",
        ...(l ? { Authorization: `Bearer ${l}` } : {}),
      },
      body: u,
    }
  );
}
function ua(t, e) {
  const F = window.__piFrame || (window.__piFrame = { format: "unknown", mode: "" }),
    n = t.replace(
      /\r\n/g,
      `
`,
    );
  let s = 0,
    w = !1;
  for (;;) {
    const i = n.indexOf(
      `

`,
      s,
    );
    if (i < 0) break;
    w = !0;
    const r = n.slice(s, i);
    s = i + 2;
    const o = [];
    let l;
    for (const a of r.split(`
`))
      a.startsWith("data:")
        ? o.push(a.slice(5).replace(/^ /, ""))
        : a.startsWith("event:") && (l = a.slice(6).replace(/^ /, ""));
    (o.length || l) &&
      e({
        ...(l ? { event: l } : {}),
        data: o.join(`
`),
      });
  }
  w && !F.mode && (F.mode = "double");
  let R = n.slice(s);
  if (R.length && F.mode !== "double") {
    const ls = R.split(`
`);
    let valid = 0;
    for (let j = 0; j < ls.length - 1; j++) {
      const L = ls[j];
      if (L.startsWith("data:")) {
        const d0 = L.slice(5).replace(/^ /, "");
        if (d0 === "[DONE]" || (d0 && be(d0))) valid++;
        else break;
      } else if (L.startsWith("event:")) continue;
      else break;
    }
    (F.mode === "single" || valid >= 2) && (F.mode = "single");
    if (F.mode === "single") {
      let scan = 0,
        commit = 0,
        ev = null;
      for (let j = 0; j < ls.length - 1; j++) {
        const L = ls[j];
        if (L.startsWith("data:")) {
          const d0 = L.slice(5).replace(/^ /, "");
          if (d0 === "[DONE]") {
            scan += L.length + 1;
            commit = scan;
            continue;
          }
          if (d0 && be(d0)) {
            e(ev ? { event: ev, data: d0 } : { data: d0 });
            ev = null;
            scan += L.length + 1;
            commit = scan;
            continue;
          }
          break;
        }
        if (L.startsWith("event:")) {
          ev = L.slice(6).replace(/^ /, "");
          scan += L.length + 1;
          continue;
        }
        break;
      }
      if (commit > 0) R = R.slice(commit);
    }
  }
  return R;
}
function Bi(t, e) {
  let n = 0;
  for (;;) {
    const s = t.indexOf(
      `
`,
      n,
    );
    if (s < 0) break;
    const i = t.slice(n, s).trim();
    if (i) {
      const r = be(i);
      r && e(r);
    }
    n = s + 1;
  }
  return t.slice(n);
}
const ug = 1e3;
function Ts(t) {
  const e = Number(t.replace(/,/g, ""));
  return Number.isFinite(e) && e >= ug ? e : void 0;
}
function Es(t) {
  if (!t) return null;
  const e = t.slice(0, 4e3);
  let n,
    s,
    i =
      /maximum context length (?:is|of)\s*([\d,]+)/i.exec(e) ||
      /context (?:length|window) (?:is|of)\s*([\d,]+)\s*tokens?/i.exec(e) ||
      /context (?:length|window)[^.]{0,40}?([\d,]{5,})/i.exec(e);
  return (
    i && (n = Ts(i[1])),
    (i =
      /max_tokens[^.]{0,60}?(?:equal to|less than or equal to|is|of|to)\s*([\d,]+)/i.exec(e) ||
      /max_tokens\s*(?:must be[^.]{0,40}?|is|of)?\s*([\d,]+)/i.exec(e)),
    i && (s = Ts(i[1])),
    (i = /at most\s*([\d,]+)\s*(?:output|completion|response)\s*tokens?/i.exec(e)),
    i && (s = Ts(i[1])),
    (i = /([\d,]+)\s*(?:output|completion|response)\s*token\s*(?:limit|maximum)/i.exec(e)),
    i && (s = Ts(i[1])),
    !n && !s ? null : { ...(n ? { contextWindow: n } : {}), ...(s ? { maxOutput: s } : {}) }
  );
}
class pg {
  capacity;
  refillPerMs;
  tokens;
  last;
  blockedUntil = 0;
  now;
  constructor(e, n, s) {
    (this.capacity = Math.max(1, Math.floor(e))),
      (this.refillPerMs = n),
      (this.now = s),
      (this.tokens = this.capacity),
      (this.last = s());
  }
  refill(e) {
    e > this.last &&
      (this.refillPerMs > 0 &&
        (this.tokens = Math.min(this.capacity, this.tokens + (e - this.last) * this.refillPerMs)),
      (this.last = e));
  }
  waitMs(e) {
    const n = this.now();
    this.refill(n);
    const s = Math.max(0, this.blockedUntil - n),
      i = Math.max(0, e - this.tokens),
      r = i > 0 ? (this.refillPerMs > 0 ? Math.ceil(i / this.refillPerMs - 1e-6) : 1 / 0) : 0,
      o = Math.max(s, r);
    return o <= 0 && (this.tokens = Math.max(0, this.tokens - e)), o;
  }
  block(e) {
    e > 0 && (this.blockedUntil = Math.max(this.blockedUntil, this.now() + e));
  }
  calibrate(e) {
    if (!Number.isFinite(e) || e < 0) return;
    const n = this.now();
    this.refill(n), (this.tokens = Math.min(this.tokens, e));
  }
}
function hg(t, e) {
  return new Promise((n, s) => {
    t <= 0 && (t = 1);
    const i = setTimeout(r, t);
    function r() {
      l(), n();
    }
    function o() {
      l(), s(new DOMException("Aborted", "AbortError"));
    }
    function l() {
      clearTimeout(i), e?.removeEventListener("abort", o);
    }
    if (e) {
      if (e.aborted) return o();
      e.addEventListener("abort", o, { once: !0 });
    }
  });
}
class fg {
  globalRpm;
  buckets = new Map();
  setGlobalRpm(e) {
    this.globalRpm = typeof e == "number" && e > 0 ? e : void 0;
  }
  effectiveRpm(e) {
    const n = [this.globalRpm, e.provider, e.model].filter(
      (s) => typeof s == "number" && Number.isFinite(s) && s > 0,
    );
    return n.length ? Math.min(...n) : void 0;
  }
  bucket(e, n, s) {
    const i = `${e}::${s}`;
    let r = this.buckets.get(i);
    if (!r || r.rpm !== n) {
      const o = new pg(Math.max(1, Math.ceil(n / 6)), n / 6e4, () => Date.now());
      (o.rpm = n), this.buckets.set(i, o), (r = o);
    }
    return r;
  }
  async acquire(e, n, s = {}) {
    const i = this.effectiveRpm(n);
    if (!i || !e) return () => {};
    const r = this.bucket(e, i, s.probe ? "probe" : "main");
    for (;;) {
      const o = r.waitMs(1);
      if (o <= 0) return () => {};
      await hg(Math.min(o, 5e3), s.signal);
    }
  }
  block(e, n) {
    for (const s of ["main", "probe"]) this.buckets.get(`${e}::${s}`)?.block(n);
  }
  calibrate(e, n) {
    for (const s of ["main", "probe"]) this.buckets.get(`${e}::${s}`)?.calibrate(n);
  }
}
const Ne = new fg(),
  mg = "/api/proxy";
let gg = mg;
async function fn(t, e, n, s) {
  return fetch(gg, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: t.url,
      headers: t.headers,
      body: t.body,
      stream: n,
      format: e.format,
    }),
    signal: s,
  });
}
async function dt(t) {
  try {
    const e = await t.text(),
      n = be(e);
    return (
      (n && (n.error?.message || n.error || n.message)) || e.slice(0, 2e4) || `HTTP ${t.status}`
    );
  } catch {
    return `HTTP ${t.status}`;
  }
}
function yg(t) {
  const n = Dp(t).messages,
    s = n.find((l) => l.role === "system"),
    i = ag(s),
    r = s?.toolsAdded || [],
    o = n.filter((l) => l.role !== "system");
  return { sys: i, tools: r, messages: o };
}
function wg(t) {
  return {
    role: "assistant",
    content: [],
    api: t.format,
    provider: "custom",
    model: t.model,
    usage: lg(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}
function ni(t, e) {
  const n = wg(t);
  let s = !1,
    i = -1;
  const r = new Map();
  let o = "",
    l = !1;
  const a = () => {
      s || ((s = !0), e.push({ type: "start", partial: n }));
    },
    c = {
      text(u) {
        if (l || !u) return;
        a(),
          (o += u),
          i < 0 &&
            ((i = n.content.length),
            n.content.push({ type: "text", text: "" }),
            e.push({ type: "text_start", contentIndex: i, partial: n }));
        const h = n.content[i];
        (h.text += u), e.push({ type: "text_delta", contentIndex: i, delta: u, partial: n });
      },
      think(u) {
        if (l || !u) return;
        (n.reasoning = (n.reasoning || "") + u), c.text(u);
      },
      tool(u, h, g, b) {
        if (l) return;
        a();
        let y = r.get(u);
        if (!y) {
          const f = n.content.length;
          n.content.push({ type: "toolCall", id: "", name: "", arguments: {} }),
            e.push({ type: "toolcall_start", contentIndex: f, partial: n }),
            (y = { index: f, id: h || `call_${u}`, name: g || "", args: "" }),
            r.set(u, y);
        }
        h && (y.id = h),
          g && (y.name = g),
          b &&
            ((y.args += b),
            e.push({ type: "toolcall_delta", contentIndex: y.index, delta: b, partial: n }));
      },
      usage(u, h, g, b, r) {
        (n.usage.input = u || n.usage.input),
          (n.usage.output = h || n.usage.output),
          (n.usage.cacheRead = g || n.usage.cacheRead),
          (n.usage.cacheWrite = b || n.usage.cacheWrite),
          (r && (n.usage.reasoning = r)),
          (n.usage.totalTokens = n.usage.input + n.usage.output),
          __piTokenRecordParsed(u || 0, h || 0, g || 0, b || 0, r || 0);
      },
      finish(u) {
        l || d(u);
      },
      error(u, h = "error") {
        l ||
          (a(),
          (n.stopReason = h),
          (n.errorMessage = u),
          __piUsageSettle(n, t),
          (l = !0),
          e.push({ type: "error", reason: h, error: n }));
      },
    };
  function d(u) {
    if (l) return;
    (l = !0), a();
    const h = n.content;
    // [DSML 兼容] 上游把 DSML 信封泄漏进正文时还原成结构化 toolCall，
    // 否则会被判成 stop、工具不执行、回合直接终止；无 DSML 时下列分支零改动。
    const dz = __dsmlHeal(o);
    if (dz.calls.length) {
      for (const f of r.values()) {
        let kk = {};
        try {
          kk = f.args ? JSON.parse(f.args) : {};
        } catch {
          kk = { _raw: f.args };
        }
        (!kk || typeof kk != "object" || Array.isArray(kk)) && (kk = { value: kk });
        const T = h[f.index];
        T && ((T.id = f.id), (T.name = f.name), (T.arguments = kk));
      }
      const f = cg(dz.text),
        k = [];
      f.text.trim() && k.push({ type: "text", text: f.text });
      for (const q of h) if (q && q.type === "toolCall" && q.name) k.push(q);
      const all = f.calls.concat(dz.calls);
      for (const T of all)
        (T.contentIndex = k.length),
          k.push(T),
          e.push({ type: "toolcall_end", contentIndex: k.length - 1, toolCall: T, partial: n });
      n.content = k;
    } else if (t.tools === "prompt" && o) {
      const f = cg(o),
        k = [];
      f.text.trim() && k.push({ type: "text", text: f.text });
      for (const T of f.calls)
        (T.contentIndex = k.length),
          k.push(T),
          e.push({ type: "toolcall_end", contentIndex: k.length - 1, toolCall: T, partial: n });
      n.content = k;
    } else {
      for (const f of r.values()) {
        let k = {};
        try {
          k = f.args ? JSON.parse(f.args) : {};
        } catch {
          k = { _raw: f.args };
        }
        (!k || typeof k != "object" || Array.isArray(k)) && (k = { value: k });
        const T = h[f.index];
        (T.id = f.id),
          (T.name = f.name),
          (T.arguments = k),
          e.push({ type: "toolcall_end", contentIndex: f.index, toolCall: T, partial: n });
      }
      if (i >= 0) {
        const f = h[i];
        e.push({ type: "text_end", contentIndex: i, content: f?.text || "", partial: n });
      }
    }
    let b = n.content.some((f) => f.type === "toolCall") ? "toolUse" : "stop";
    /length|max_tokens|MAX_TOKENS/i.test(u) && (b = "length"), (n.stopReason = b);
    const y = b === "toolUse" ? "toolUse" : b === "length" ? "length" : "stop";
    __piUsageSettle(n, t), e.push({ type: "done", reason: y, message: n });
  }
  return {
    emit: c,
    partial: n,
    finalize: d,
    get finished() {
      return l;
    },
    get fullText() {
      return o;
    },
  };
}
function Gn(t, e, n) {
  if (!e) {
    n.error("上游返回空响应");
    return;
  }
  if (e.error) {
    n.error(typeof e.error == "string" ? e.error : e.error.message || JSON.stringify(e.error));
    return;
  }
  const s = (r, o, l, a) => n.tool(a, l, r, typeof o == "string" ? o : JSON.stringify(o ?? {}));
  if (t === "anthropic") {
    for (const r of e.content || [])
      r.type === "text" ? n.text(r.text) : r.type === "tool_use" && s(r.name, r.input, r.id, r.id);
    { const __u = __piNormalizeUsage("anthropic", e.usage); n.usage(__u.input, __u.output, __u.cacheRead, __u.cacheWrite, __u.reasoning); }
      n.finish(e.stop_reason || "end_turn");
    return;
  }
  if (t === "gemini") {
    const r = e.candidates?.[0];
    for (const o of r?.content?.parts || [])
      if (o.text) n.text(o.text);
      else if (o.functionCall) {
        const l = `gm_${Math.random().toString(36).slice(2)}`;
        s(o.functionCall.name, o.functionCall.args, l, l);
      }
    { const __u = __piNormalizeUsage("gemini", e.usageMetadata); n.usage(__u.input, __u.output, __u.cacheRead, __u.cacheWrite, __u.reasoning); }
      n.finish(r?.finishReason || "STOP");
    return;
  }
  if (t === "ollama") {
    const r = e.message || {};
    r.content && n.text(r.content);
    for (const o of r.tool_calls || []) {
      const l = `ol_${Math.random().toString(36).slice(2)}`;
      s(o.function?.name, o.function?.arguments, l, l);
    }
    { const __u = __piNormalizeUsage("ollama", e); n.usage(__u.input, __u.output, __u.cacheRead, __u.cacheWrite, __u.reasoning); }
    n.finish(e.done_reason || "stop");
    return;
  }
  if (t === "responses") {
    for (const r of e.output || [])
      if (r.type === "message")
        for (const o of r.content || []) o.type === "output_text" && n.text(o.text);
      else
        r.type === "function_call" && s(r.name, r.arguments, r.call_id || r.id, r.call_id || r.id);
    { const __u = __piNormalizeUsage("responses", e.usage); n.usage(__u.input, __u.output, __u.cacheRead, __u.cacheWrite, __u.reasoning); }
      n.finish(e.incomplete_details?.reason || e.status || "completed");
    return;
  }
  const i = e.choices?.[0]?.message || {};
  i.reasoning_content &&
    (n.think ? n.think(String(i.reasoning_content)) : n.text(String(i.reasoning_content))),
    i.content &&
      n.text(
        typeof i.content == "string"
          ? i.content
          : i.content.map?.((r) => r.text || "").join("") || "",
      );
  for (const r of i.tool_calls || []) s(r.function?.name, r.function?.arguments, r.id, r.id);
  { const __u = __piNormalizeUsage(t === "azure" ? "openai" : t, e.usage); n.usage(__u.input, __u.output, __u.cacheRead, __u.cacheWrite, __u.reasoning); }
    n.finish(e.choices?.[0]?.finish_reason || "stop");
}
function bg(t, e, n, s) {
  if (e.data === "[DONE]") return s.finish(n.finish || "stop"), !0;
  const i = be(e.data);
  if (!i) return !1;
  if (i.error)
    return s.error(typeof i.error == "string" ? i.error : i.error.message || "stream error"), !0;
  if (
    (t === "anthropic" && Array.isArray(i.content)) ||
    (t === "responses" && Array.isArray(i.output)) ||
    ((t === "openai" || t === "azure") && i.choices?.[0]?.message)
  )
    return Gn(t, i, s), !0;
  const r = (c, d, u, h) => s.tool(c, d, u, h);
  if (t === "anthropic") {
    const c = e.event || i.type;
    if (c === "message_start")
      s.usage(
        i.message?.usage?.input_tokens || 0,
        0,
        i.message?.usage?.cache_read_input_tokens || 0,
        i.message?.usage?.cache_creation_input_tokens || 0,
      );
    else if (c === "content_block_start" && i.content_block?.type === "tool_use")
      (n.blockTool[i.index] = i.content_block.id),
        r(String(i.index), i.content_block.id, i.content_block.name, "");
    else if (c === "content_block_delta")
      i.delta?.type === "text_delta"
        ? s.text(i.delta.text || "")
        : i.delta?.type === "input_json_delta" &&
          r(String(i.index), void 0, void 0, i.delta.partial_json || "");
    else if (c === "message_delta")
      i.usage?.output_tokens && s.usage(0, i.usage.output_tokens),
        i.delta?.stop_reason && (n.finish = i.delta.stop_reason);
    else if (c === "message_stop") return s.finish(n.finish || "end_turn"), !0;
    return !1;
  }
  if (t === "gemini") {
    const c = i.candidates?.[0];
    for (const d of c?.content?.parts || [])
      if (d.text) s.text(d.text);
      else if (d.functionCall) {
        const u = `gm_${n.tc++}`;
        r(u, u, d.functionCall.name, JSON.stringify(d.functionCall.args || {}));
      }
    return (
      i.usageMetadata &&
        s.usage(
          i.usageMetadata.promptTokenCount || 0,
          i.usageMetadata.candidatesTokenCount || 0,
          i.usageMetadata.cachedContentTokenCount || 0,
        ),
      c?.finishReason ? (s.finish(c.finishReason), !0) : !1
    );
  }
  if (t === "ollama") {
    const c = i.message || {};
    c.content && s.text(c.content);
    for (const d of c.tool_calls || []) {
      const u = `ol_${n.tc++}`;
      r(
        u,
        u,
        d.function?.name,
        typeof d.function?.arguments == "string"
          ? d.function.arguments
          : JSON.stringify(d.function?.arguments || {}),
      );
    }
    return (
      (i.prompt_eval_count || i.eval_count) && s.usage(i.prompt_eval_count || 0, i.eval_count || 0),
      i.done ? (s.finish(i.done_reason || "stop"), !0) : !1
    );
  }
  if (t === "responses") {
    const c = e.event || i.type;
    if (c === "response.output_text.delta") s.text(i.delta || "");
    else if (c === "response.output_item.added" && i.item?.type === "function_call") {
      const d = i.item.id || i.item.call_id || String(i.output_index);
      (n.fn[d] = { ...i.item, hasArgs: !!i.item.arguments }),
        r(d, i.item.call_id || i.item.id, i.item.name, i.item.arguments || "");
    } else if (c === "response.function_call_arguments.delta") {
      const d = i.item_id || String(i.output_index);
      n.fn[d] && i.delta && (n.fn[d].hasArgs = !0), r(d, void 0, void 0, i.delta || "");
    } else if (c === "response.function_call_arguments.done") {
      const d = i.item_id || String(i.output_index),
        u = n.fn[d];
      u &&
        !u.hasArgs &&
        i.arguments &&
        (r(d, u.call_id || u.id, u.name, i.arguments), (u.hasArgs = !0));
    } else if (c === "response.output_item.done" && i.item?.type === "function_call") {
      const d = i.item.id || i.item.call_id || String(i.output_index);
      n.fn[d]?.hasArgs || r(d, i.item.call_id || i.item.id, i.item.name, i.item.arguments || ""),
        (n.fn[d] = { ...i.item, hasArgs: !0 });
    } else {
      if (c === "response.completed" || c === "response.incomplete")
        return !Kn(s) && i.response?.output
          ? (Gn(t, i.response, s), !0)
          : (i.response?.usage &&
              s.usage(
                i.response.usage.input_tokens || 0,
                i.response.usage.output_tokens || 0,
                i.response.usage.input_tokens_details?.cached_tokens || 0,
              ),
            s.finish(i.response?.incomplete_details?.reason || "completed"),
            !0);
      if (c === "response.failed" || c === "error")
        return s.error(i.response?.error?.message || i.message || "Responses 返回错误"), !0;
    }
    return !1;
  }
  const o = i.choices?.[0]?.delta || {},
    __rc = o.reasoning_content ?? (o.content ? void 0 : o.reasoning);
  __rc && typeof __rc == "string" && (s.think ? s.think(__rc) : s.text(__rc));
  const l = o.content;
  l && s.text(typeof l == "string" ? l : "");
  for (const c of o.tool_calls || []) {
    let d;
    c.index !== void 0 && c.index !== null
      ? (d = String(c.index))
      : c.id
        ? (d = String(c.id))
        : n.lastToolKey
          ? (d = n.lastToolKey)
          : (d = String(n.tc++)),
      (n.lastToolKey = d),
      r(d, c.id, c.function?.name, c.function?.arguments || "");
  }
  i.usage &&
    s.usage(
      i.usage.prompt_tokens || 0,
      i.usage.completion_tokens || 0,
      i.usage.prompt_tokens_details?.cached_tokens || i.usage.prompt_cache_hit_tokens || 0,
      0,
      i.usage.completion_tokens_details?.reasoning_tokens || 0,
    );
  const a = i.choices?.[0]?.finish_reason;
  return a && (n.finish = a), !1;
}
async function kg(t, e, n, s, i = () => {}) {
  window.__piRx = 0;
  window.__piFrame = { format: "unknown", mode: "" };
  if (!t.body) return { content: !1, finished: !1, aborted: !!s?.aborted };
  const r = t.body.getReader(),
    o = new TextDecoder();
  let l = "",
    a = !1,
    c = !1,
    d = "unknown";
  const u = { tc: 0, blockTool: {}, fn: {}, finish: "", lastToolKey: "" },
    h = (y) => {
      Qe(n) || bg(e.format, y, u, n);
    },
    g = (y) => h({ data: JSON.stringify(y) }),
    b = () => {
      r.cancel().catch(() => {});
    };
  s?.addEventListener("abort", b, { once: !0 });
  try {
    for (s?.aborted && b(); !s?.aborted; ) {
      const { done: y, value: f } = await r.read();
      if (s?.aborted) break;
      if (y) {
        c = !0;
        break;
      }
      if (
        (f.byteLength && (i(), (window.__piRx = (window.__piRx || 0) + f.byteLength)),
        (l += o.decode(f, { stream: !0 })),
        d === "unknown" && l.trimStart())
      ) {
        const k = l.trimStart()[0];
        (d = k === "{" || k === "[" ? "json" : "sse"), (window.__piFrame.format = d);
      }
      if (d === "json" && e.format === "ollama") {
        const k = l.indexOf(`
`);
        k >= 0 && be(l.slice(0, k).trim()) && ((d = "ndjson"), (window.__piFrame.format = d));
      }
      if ((d === "ndjson" ? (l = Bi(l, g)) : d === "sse" && (l = ua(l, h)), Qe(n))) break;
    }
    if (((a = !!s?.aborted), !a && !Qe(n))) {
      l += o.decode();
      const y = l.trim();
      if (d === "json" && y) {
        const f = be(y);
        if (f)
          if (Array.isArray(f)) for (const k of f) g(k);
          else
            f.type?.startsWith?.("response.") || f.choices?.[0]?.delta ? g(f) : Gn(e.format, f, n);
        else if (e.format === "ollama")
          Bi(
            y +
              `
`,
            g,
          );
        else throw new Error("上游返回了无效 JSON");
      } else
        y && d === "ndjson"
          ? Bi(
              y +
                `
`,
              g,
            )
          : y &&
            d === "sse" &&
            ua(
              y +
                `

`,
              h,
            );
      Kn(n) && !Qe(n) && n.finish(u.finish || "stop");
    }
  } catch (y) {
    if (y?.name === "AbortError" || s?.aborted) a = !0;
    else throw y;
  } finally {
    s?.removeEventListener("abort", b), c || r.cancel().catch(() => {}), r.releaseLock();
  }
  return { content: Kn(n), finished: Qe(n), aborted: a };
}
function xg(t) {
  (t.__got = !1), (t.__fin = !1);
}
function Kn(t) {
  return !!t.__got;
}
function Qe(t) {
  return !!t.__fin;
}
function si(t) {
  const e = {
    text(n) {
      n && (e.__got = !0), t.text(n);
    },
    think(n) {
      n && (e.__got = !0), t.think ? t.think(n) : t.text(n);
    },
    tool(n, s, i, r) {
      (e.__got = !0), t.tool(n, s, i, r);
    },
    usage(n, s, i, r) {
      t.usage(n, s, i, r);
    },
    finish(n) {
      (e.__fin = !0), t.finish(n);
    },
    error(n, s) {
      (e.__fin = !0), t.error(n, s);
    },
  };
  return xg(e), e;
}
const pa = new Map(),
  vg = 45e3;
// v32: 流式 body 空闲看门狗阈值。默认沿用原 45s TTFB 常量；
// 回测可设 window.__piStreamIdleMs（250ms..300s）缩短等待。
function __piStreamIdleMs() {
  const v = typeof window !== "undefined" ? Number(window.__piStreamIdleMs) : NaN;
  return Number.isFinite(v) && v > 0 ? Math.max(250, Math.min(v, 300000)) : vg;
}
function Tg(t) {
  try {
    return JSON.parse(JSON.stringify(t));
  } catch {
    return t;
  }
}
// [优化 2·内存] 流式事件轻量快照
// 原实现用 JSON.parse(JSON.stringify(h)) 深拷贝每个 delta 事件，而事件里的
// partial 是「到当前为止的整条累积消息」。长输出会因此保存 O(n²) 份文本副本，
// 内存到顶时浏览器会回收/重载页面（用户遇到的「运行到一半被优化内存」）。
// JS 字符串不可变，只需浅拷贝对象结构即可保留「当时快照」语义，文本内容
// 无需复制；实时渲染通道直接消费原始事件，零拷贝，delta 到达即可上屏。
function __piSnapEvent(h) {
  if (!h || typeof h !== "object") return h;
  const x = { ...h };
  const p = h.partial;
  if (p && typeof p === "object")
    x.partial = {
      ...p,
      content: Array.isArray(p.content)
        ? p.content.map((q) => (q && typeof q === "object" ? { ...q } : q))
        : p.content,
    };
  if (h.toolCall && typeof h.toolCall === "object") x.toolCall = { ...h.toolCall };
  if (h.message && typeof h.message === "object") x.message = { ...h.message };
  return x;
}
async function ha(t, e, n, s, i, r, o) {
  const l = [],
    c = ni(t, {
      push: (h) => {
        i && window.__piLive && window.__piLive(h);
        l.push(__piSnapEvent(h));
      },
    }),
    d = si(c.emit);
  return {
    result: await Ps(t, e, n, s, i, r, d, o),
    events: l,
    // v32: 超时/看门狗必须用同一个 ni() 状态收尾，避免 error 事件与已流出
    // 的 partial 分属两条消息；只增加返回值，不改变 ha() 既有调用语义。
    emitError: (m, k) => d.error(m, k),
  };
}
function Wi(t, e) {
  for (const n of e) t.push(n);
}
let Cs = null;
function Sg(t) {
  Cs = t;
}
function Ag(t) {
  const e = t.headers.get("retry-after");
  if (e) {
    if (/^\d+$/.test(e.trim())) return Math.min(Number(e) * 1e3, 6e5);
    const n = Date.parse(e);
    if (Number.isFinite(n)) return Math.max(0, Math.min(n - Date.now(), 6e5));
  }
  for (const n of ["x-ratelimit-reset", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
    const s = t.headers.get(n);
    if (s && /^\d+$/.test(s)) {
      const i = Number(s),
        r = i > 1e12 ? i - Date.now() : i > 1e9 ? i * 1e3 - Date.now() : i * 1e3;
      return Math.max(0, Math.min(r, 6e5));
    }
  }
  return 15e3;
}
const _g = [65536, 32768, 16384, 8192, 4096, 2048];
// ── v5: 指数退避重试（429 / 408 / 409 / 425 / 5xx / 52x / 请求阶段网络瞬断） ──
// 默认 1s / 2s / 4s / 8s / 16s，共 5 次重试；±20% 抖动避免多请求同步撞闸。
const __piRetryBase = { max: 5, base: 1000, factor: 2, cap: 16000, jitter: 0.2, ceiling: 60000 };
function __piCfg() {
  return Object.assign({}, __piRetryBase, (typeof window !== "undefined" && window.__piRetryCfg) || {});
}
function __piRetryable(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 ||
    status === 500 || status === 502 || status === 503 || status === 504 ||
    (status >= 520 && status <= 524);
}
// 只读取上游「明确给出」的等待提示；无 header 返回 0。
// 原 Ag() 无 header 时默认 15s，会把第一次退避硬拖成 15 秒。
function __piAfter(resp) {
  const e = resp.headers.get("retry-after");
  if (e) {
    if (/^\d+$/.test(e.trim())) return Math.min(Number(e) * 1e3, 6e5);
    const n = Date.parse(e);
    if (Number.isFinite(n)) return Math.max(0, Math.min(n - Date.now(), 6e5));
  }
  for (const n of ["x-ratelimit-reset", "x-ratelimit-reset-requests", "x-ratelimit-reset-tokens"]) {
    const s = resp.headers.get(n);
    if (s && /^\d+$/.test(s)) {
      const i = Number(s),
        r = i > 1e12 ? i - Date.now() : i > 1e9 ? i * 1e3 - Date.now() : i * 1e3;
      return Math.max(0, Math.min(r, 6e5));
    }
  }
  return 0;
}
function __piDelay(attempt, hint) {
  const c = __piCfg();
  let d = Math.min(c.base * Math.pow(c.factor, attempt), c.cap);
  d = Math.round(d * (1 - c.jitter + Math.random() * 2 * c.jitter));
  if (hint > 0) d = Math.max(d, Math.min(hint, c.ceiling));
  return Math.max(1, Math.min(d, c.ceiling));
}
function __piRetryNote(status, attempt, delay) {
  try {
    const c = __piCfg();
    if (typeof window !== "undefined") {
      (window.__piRetryLog = window.__piRetryLog || []).push({ status, attempt, delay, at: Date.now() });
      window.__piRetryState = { status, attempt, delay };
    }
    if (typeof C === "function")
      C(`上游${status === 429 ? "限流" : "临时错误"}（HTTP ${status || "网络"}），第 ${attempt}/${c.max} 次退避重试，等待 ${(delay / 1000).toFixed(1)}s…`);
  } catch {}
}
async function Ps(t, e, n, s, i, r, o, l = () => {}, a = {}) {
  let c, __piRequestPhase = !0;
  try {
    if (r?.aborted) return { state: "aborted", content: !1 };
    if (((c = await Ne.acquire(t.providerId || "", t.rpm || {}, { signal: r })), r?.aborted))
      return { state: "aborted", content: !1 };
    __piTokenPreflight(
      ht(s || []) + __piTextTokens(typeof e === "string" ? e : e ? JSON.stringify(e) : "") +
        __piTextTokens(n && n.length ? JSON.stringify(n) : ""),
      t.model, t.format
    );
    const __bg = __piBudgetV40Guard(t, s, __piTokenLedger().preflight.input, t.maxTokens);
    if (!__bg.ok) {
      o.error(__bg.message);
      return { state: "error", content: !1, terminal: !0, budgetExceeded: !0, budget: __bg };
    }
    __bg.maxTokens < t.maxTokens && (t = { ...t, maxTokens: __bg.maxTokens });
    const d = ss(t, e, n, s, i),
      u = await __piP1Provider(d, t, i, r);
    if (!u.ok) {
      if ((l(), r?.aborted)) return { state: "aborted", content: !1 };
      const __cfg = __piCfg(), __att = a.retryAttempt || 0;
      if (u.status === 429) {
        const y = __piAfter(u);
        const f =
          u.headers.get("x-ratelimit-remaining") || u.headers.get("x-ratelimit-remaining-requests");
        f && /^\d+$/.test(f) && Ne.calibrate(t.providerId || "", Number(f));
        if (__att < __cfg.max && !r?.aborted) {
          const __d = __piDelay(__att, y);
          Ne.block(t.providerId || "", __d);
          __piRetryNote(429, __att + 1, __d);
          await hg(__d, r);
          c?.(), (c = void 0);
          return Ps(t, e, n, s, i, r, o, l, { ...a, retryAttempt: __att + 1, rateRetried: !0 });
        }
      }
      if (u.status !== 429 && __piRetryable(u.status) && __att < __cfg.max && !r?.aborted) {
        const __d2 = __piDelay(__att, __piAfter(u));
        __piRetryNote(u.status, __att + 1, __d2);
        await hg(__d2, r);
        c?.(), (c = void 0);
        return Ps(t, e, n, s, i, r, o, l, { ...a, retryAttempt: __att + 1 });
      }
      const g = await dt(u);
      if (u.status === 400 && !a.downgraded) {
        const y = Es(g),
          f = y?.maxOutput && y.maxOutput < t.maxTokens ? y.maxOutput : void 0,
          k = y?.contextWindow && y.contextWindow < t.contextWindow ? y.contextWindow : void 0;
        if (f) {
          try {
            Cs?.(t, { contextWindow: k, maxOutput: f }, g);
          } catch {}
          return (
            c(),
            (c = void 0),
            Ps(
              {
                ...t,
                maxTokens: f,
                contextWindow: Math.min(t.contextWindow, k ?? t.contextWindow),
              },
              e,
              n,
              s,
              i,
              r,
              o,
              l,
              { ...a, downgraded: !0 },
            )
          );
        }
        if (k) {
          try {
            Cs?.(t, { contextWindow: k }, g);
          } catch {}
          return (
            o.error(
              `输入过长：超出模型上下文窗口（上限约 ${k} tokens）。已自动压缩较早对话，请重新发送上一条消息继续。`,
            ),
            (() => {
              // v16：原来只弹一句「将自动压缩后继续」却直接终止，这里真正打上强制压缩标志。
              try {
                globalThis.__piOnContextOverflow?.({ text: g, contextWindow: k });
              } catch (e0) {}
            })(),
            { state: "error", content: !1, terminal: !0 }
          );
        }
        if (
          (a.halved || 0) < 6 &&
          a.last400 !== g &&
          /invalid|exceed|too (large|big)|maximum|limit|param/i.test(g)
        ) {
          const T = _g.find((_) => _ < t.maxTokens);
          if (T) {
            c(), (c = void 0);
            const _ = await Ps({ ...t, maxTokens: T }, e, n, s, i, r, o, l, {
              ...a,
              halved: (a.halved || 0) + 1,
              last400: g,
            });
            if (_.state === "ok") {
              const P = _.usedMaxTokens ?? T;
              try {
                Cs?.({ ...t, maxTokens: P }, { maxOutput: P }, g);
              } catch {}
            }
            return _;
          }
        }
      }
      const b =
        [400, 404, 405, 406, 415, 422, 501].includes(u.status) &&
        ((/stream/i.test(g) &&
          /not support|unsupported|not available|not implemented|unknown|invalid|not allowed|disable/i.test(
            g,
          )) ||
          u.status === 406 ||
          u.status === 415);
      const __exhausted = __piRetryable(u.status) && __att >= __cfg.max;
      return i && b
        ? { state: "unsupported", content: !1 }
        : (o.error(__exhausted
            ? `${g}（已按指数退避自动重试 ${__cfg.max} 次，仍被上游限流，请稍后重试或降低并发）`
            : g),
          {
            state: "error",
            content: !1,
            terminal: [400, 401, 402, 403, 404, 422].includes(u.status),
            retryExhausted: __exhausted,
            rateLimited: u.status === 429,
          });
    }
    __piRequestPhase = !1, __piTokenAccepted();
    const h = await kg(u, t, o, r, l);
    return h.aborted || r?.aborted
      ? { state: "aborted", content: h.content }
      : !h.content && !h.finished
        ? { state: "empty", content: !1 }
        : { state: "ok", content: h.content, usedMaxTokens: t.maxTokens };
  } catch (d) {
    if (d?.name === "AbortError" || r?.aborted) return { state: "aborted", content: Kn(o) };
    const __att = a.retryAttempt || 0, __cfg = __piCfg();
    if (__piRequestPhase && !Kn(o) && __att < __cfg.max && !r?.aborted) {
      const __d = __piDelay(__att, 0);
      __piRetryNote(0, __att + 1, __d);
      try { await hg(__d, r); } catch { return { state: "aborted", content: Kn(o) }; }
      c?.(), (c = void 0);
      return Ps(t, e, n, s, i, r, o, l, { ...a, retryAttempt: __att + 1 });
    }
    return (o.error(d?.message || String(d)), { state: "error", content: Kn(o) });
  } finally {
    c?.();
  }
}
function Eg(t) {
  return (e, n, s) => {
    const i = xr(),
      r = { ...t() },
      o = s?.signal,
      __sid = (s && s.sessionId) || "";
    r.__piAccountSession = __sid;
    return (
      (async () => {
        const l = ni(r, i),
          a = si(l.emit),
          c = () => {
            Qe(a) || a.error("已中止", "aborted");
          };
        if (o?.aborted) {
          c();
          return;
        }
        let d, u, h;
        try {
          ({ sys: d, tools: u, messages: h } = yg(n));
        } catch (f) {
          a.error(f?.message || "请求构造失败");
          return;
        }
        globalThis.__piActiveModel = r.model;
        globalThis.__piActiveSessionId = (s && s.sessionId) || "";
        // v39：预扣统一在 Ps() 请求入口做（覆盖主路径与子代理裸 ha()）。
        __piHookBus.fire("onPayload", { format: r.format, model: r.model, toolCount: (u || []).length, messageCount: (h || []).length, sessionId: s && s.sessionId });
        const g = `${r.format}|${r.baseUrl}|${r.model}`,
          b = r.streamMode || "auto",
          __pt = pa.get(g),
          __blocked = __pt && Date.now() - __pt < 6e4;
        __blocked || pa.delete(g);
        const y = b === "native" || (b !== "batch" && !__blocked);
        o?.addEventListener("abort", c, { once: !0 });
        try {
          if (y) {
            const k = new AbortController(),
              T = () => k.abort();
            o?.addEventListener("abort", T, { once: !0 });
            let _ = !1, P = null;
            const __idle = __piStreamIdleMs();
            const __arm = () => {
              P && clearTimeout(P);
              P = setTimeout(() => {
                (_ = !0), k.abort();
              }, __idle);
            };
            __arm();
            let R;
            try {
              // v32: 每收到一个字节就重置空闲计时；首字节前仍保留原 TTFB 语义。
              R = await ha(r, d, u, h, !0, k.signal, __arm);
            } finally {
              P && clearTimeout(P), o?.removeEventListener("abort", T);
            }
            if (o?.aborted) {
              c();
              return;
            }
            if (R.result.state === "ok") {
              __piHookBus.fire("onProviderStreamEvent", { stream: !0, events: (R.events || []).length }), Wi(i, R.events);
              return;
            }
            if (_ && !o?.aborted) {
              const __sec = Math.max(1, Math.round(__idle / 1000));
              const __msg = R.result.content
                ? `响应流空闲超时：${__sec} 秒未收到上游数据，内容可能不完整，请重试。`
                : `响应超时：${__sec} 秒内未收到上游数据，请重试。`;
              // v32: 用同一个临时的 ni() 状态发 error（不是另起一条消息），
              // 再提交全部事件；不进入下面的非流式降级，也不重复请求。
              R.emitError(__msg, "error");
              __piHookBus.fire("onProviderStreamEvent", {
                stream: !0,
                events: (R.events || []).length,
                idleTimeout: !0,
              });
              Wi(i, R.events);
              return;
            }
            if (R.result.state === "aborted" && (!_ || R.result.content)) {
              c();
              return;
            }
            if (R.result.state === "error" && (R.result.terminal || R.result.retryExhausted)) {
              __piHookBus.fire("onProviderStreamEvent", { stream: !0, events: (R.events || []).length }), Wi(i, R.events);
              return;
            }
            R.result.state === "unsupported" &&
              (pa.set(g, Date.now()), C("该模型暂不支持流式，本轮已切换；60 秒后自动重试"));
          }
          if (o?.aborted) {
            c();
            return;
          }
          __tyReset(),
            (window.__streamLive = !1),
            (window.__streamEl = null),
            (window.__streamText = ""),
            document.getElementById("__stream-slot")?.remove();
          const f = await ha(r, d, u, h, !1, o);
          f.result.state === "aborted"
            ? c()
            : f.result.state === "empty" && !Qe(a)
              ? a.error("上游未返回任何内容")
              : (__piHookBus.fire("onProviderStreamEvent", { stream: !1, events: (f.events || []).length }), Wi(i, f.events));
        } finally {
          o?.removeEventListener("abort", c);
          __piHookBus.fire("onResponse", { format: r.format, model: r.model, aborted: !!o?.aborted });
        }
      })(),
      i
    );
  };
}
async function Cg(t, e, n, s) {
  let i = { ...t, tools: "prompt" },
    r = [];
  let o;
  const __bg = __piBudgetV40Guard(i, e, ht(e || []) + __piTextTokens(n), i.maxTokens);
  if (!__bg.ok) throw new Error(__bg.message);
  __bg.maxTokens < i.maxTokens && (i = { ...i, maxTokens: __bg.maxTokens });
  try {
    o = ss(i, n, r, e, !1);
  } catch (b) {
    throw new Error(b?.message || "摘要请求构造失败");
  }
  o.body && "stream" in o.body && (o.body.stream = !1);
  const l = await Ne.acquire(i.providerId || "", i.rpm || {}, { signal: s });
  let a;
  try {
    a = await fn(o, i, !1, s);
  } finally {
    l();
  }
  if (!a.ok) throw new Error(await dt(a));
  const c = await a.text(),
    d = be(c),
    u = xr(),
    h = ni({ ...i, tools: "native" }, u),
    g = si(h.emit);
  if (
    (Gn(i.format, d, g),
    Qe(g) || g.finish("stop"),
    ["error", "aborted", "length"].includes(h.partial.stopReason))
  )
    throw new Error(h.partial.errorMessage || "摘要生成未正常完成，请提高限制或更换模型。");
  return h.fullText.trim();
}
async function Pg(t, e) {
  const n = { ...t, tools: "prompt", maxTokens: 64, temperature: 0 };
  let s;
  try {
    s = ss(
      n,
      "You are a connectivity probe.",
      [],
      [{ role: "user", content: "Reply with one word: pong", timestamp: Date.now() }],
      !1,
    );
  } catch (h) {
    throw new Error(h?.message || "请求构造失败");
  }
  s.body && "stream" in s.body && (s.body.stream = !1);
  const i = await Ne.acquire(n.providerId || "", n.rpm || {}, { signal: e });
  let r;
  const o = Date.now();
  try {
    r = await fn(s, n, !1, e);
  } finally {
    i();
  }
  if (!r.ok) throw new Error(`HTTP ${r.status} · ${await dt(r)}`);
  const l = Date.now() - o,
    a = be(await r.text()),
    c = xr(),
    d = ni({ ...n, tools: "native" }, c),
    u = si(d.emit);
  return (
    Gn(n.format, a, u),
    Qe(u) || u.finish("stop"),
    { ms: l, text: d.fullText.trim(), finish: d.partial.stopReason || "stop" }
  );
}
const Rg = [
    "context_length",
    "context_window",
    "max_context_length",
    "max_context_tokens",
    "max_input_tokens",
    "inputTokenLimit",
    "input_token_limit",
    "max_model_len",
  ],
  $g = [
    "max_output_tokens",
    "max_completion_tokens",
    "max_tokens",
    "outputTokenLimit",
    "output_token_limit",
  ];
function Og(t) {
  const e = (n) => {
    for (const s of n) {
      const i = t?.[s] ?? t?.top_provider?.[s];
      if (typeof i == "number" && Number.isFinite(i) && i > 0) return i;
    }
  };
  return { contextWindow: e(Rg), maxOutput: e($g) };
}
async function nc(t, e) {
  const { root: n, openaiBase: s, geminiBase: i, ollamaBase: r, azureBase: o } = tc(t.baseUrl),
    l = {};
  let a = "";
  t.format === "anthropic"
    ? ((a = `${n}/v1/models`), (l["x-api-key"] = t.apiKey), (l["anthropic-version"] = "2023-06-01"))
    : t.format === "gemini"
      ? ((a = `${i}/models`), (l["x-goog-api-key"] = t.apiKey))
      : t.format === "ollama"
        ? ((a = `${r}/tags`), t.apiKey && (l.Authorization = `Bearer ${t.apiKey}`))
        : t.format === "azure"
          ? ((a = `${o}/models?api-version=${encodeURIComponent(t.azureVersion || "2024-10-21")}`),
            (l["api-key"] = t.apiKey))
          : ((a = `${s}/models`), (l.Authorization = `Bearer ${t.apiKey}`));
  const c = await Ne.acquire(t.providerId || "", t.rpm || {}, { probe: !0, signal: e });
  try {
    const d = await fn({ url: a, headers: l, body: void 0 }, t, !1, e);
    if (!d.ok) throw new Error(await dt(d));
    const u = be(await d.text());
    let h = [];
    return (
      Array.isArray(u)
        ? (h = u)
        : Array.isArray(u?.data)
          ? (h = u.data)
          : Array.isArray(u?.models) && (h = u.models),
      h
        .map((g) => {
          const b = String(g?.id || g?.name || g?.model || "").replace(/^models\//, "");
          if (!b) return null;
          const y = Og(g),
            f = typeof g?.display_name == "string" && g.display_name ? g.display_name : void 0;
          return {
            id: b,
            ...(f ? { label: f } : {}),
            ...(y.contextWindow || y.maxOutput ? { declared: y } : {}),
          };
        })
        .filter((g) => !!g)
    );
  } finally {
    c();
  }
}
function Lg(t, e) {
  const n = [];
  if (!e) return n;
  const s = (i, r) => {
    i && n.push({ name: i, args: typeof r == "string" ? be(r) : r });
  };
  if (t === "anthropic") {
    for (const i of e.content || []) i.type === "tool_use" && s(i.name, i.input);
    return n;
  }
  if (t === "gemini") {
    for (const i of e.candidates?.[0]?.content?.parts || [])
      i.functionCall && s(i.functionCall.name, i.functionCall.args);
    return n;
  }
  if (t === "ollama") {
    for (const i of e.message?.tool_calls || []) s(i.function?.name, i.function?.arguments);
    return n;
  }
  if (t === "responses") {
    for (const i of e.output || [])
      i.type === "function_call" && s(i.name, be(i.arguments) ?? i.arguments);
    return n;
  }
  for (const i of e.choices?.[0]?.message?.tool_calls || [])
    s(i.function?.name, be(i.function?.arguments) ?? i.function?.arguments);
  return n;
}
async function Mg(t, e) {
  const n = performance.now(),
    s = {
      name: "probe_echo",
      description: "原样返回 ping 值。",
      parameters: { type: "object", properties: { ping: { type: "string" } }, required: ["ping"] },
    },
    i = { ...t, tools: "native" },
    r = {
      role: "user",
      content: '现在调用 probe_echo，参数为 ping="pi-probe"。',
      timestamp: Date.now(),
    };
  let o;
  try {
    o = ss(i, "必须使用提供的工具。", [s], [r], !1);
  } catch {
    return {
      support: "unknown",
      detail: "请求构造失败，未能判断工具支持度",
      duration: performance.now() - n,
    };
  }
  const l = o.body;
  i.format === "openai" || i.format === "azure"
    ? (l.tool_choice = { type: "function", function: { name: "probe_echo" } })
    : i.format === "anthropic"
      ? (l.tool_choice = { type: "tool", name: "probe_echo" })
      : i.format === "gemini"
        ? (l.tool_config = {
            function_calling_config: { mode: "ANY", allowed_function_names: ["probe_echo"] },
          })
        : i.format === "responses" && (l.tool_choice = { type: "function", name: "probe_echo" });
  let a, c;
  try {
    (a = await Ne.acquire(i.providerId || "", i.rpm || {}, { probe: !0, signal: e })),
      (c = await fn(o, i, !1, e));
  } catch (d) {
    if (e?.aborted || d?.name === "AbortError") throw d;
    return {
      support: "unknown",
      detail: "探测网络请求失败，未能判断工具支持度",
      duration: performance.now() - n,
    };
  }
  try {
    const d = performance.now() - n;
    if (!c.ok) {
      const y = await dt(c),
        f =
          [400, 404, 422, 501].includes(c.status) &&
          /tools?|function/i.test(y) &&
          /not support|unsupported|unknown (field|parameter)|unrecognized|not allowed|does not support/i.test(
            y,
          );
      return {
        support: f ? "prompt" : "unknown",
        detail: f
          ? "网关明确拒绝 tools，将启用提示词注入"
          : `探测请求失败（HTTP ${c.status}），未能判断工具支持度`,
        duration: d,
      };
    }
    const u = be(await c.text());
    if (!u || u.error)
      return { support: "unknown", detail: "探测响应无效，未能判断工具支持度", duration: d };
    const h = Lg(i.format, u);
    if (
      h.some(
        (y) =>
          y.name === "probe_echo" &&
          y.args &&
          typeof y.args == "object" &&
          !Array.isArray(y.args) &&
          y.args.ping === "pi-probe",
      )
    )
      return {
        support: "native",
        detail: `原生工具调用可用（probe_echo 的 ping 值已校验，耗时 ${Math.round(d)}ms）`,
        duration: d,
      };
    if (h.length)
      return { support: "unknown", detail: "工具调用名称或 ping 值不符合探测要求", duration: d };
    const b = JSON.stringify(
      u?.choices?.[0]?.message?.content || u?.content || u?.candidates?.[0]?.content || "",
    );
    return /probe_echo/.test(b)
      ? {
          support: "prompt",
          detail: `模型以文本回应工具请求，未产生原生 tool_calls（耗时 ${Math.round(d)}ms），启用提示词注入`,
          duration: d,
        }
      : {
          support: "prompt",
          detail: `HTTP 200 但未产生可识别的 tool_call（耗时 ${Math.round(d)}ms），启用提示词注入适配`,
          duration: d,
        };
  } finally {
    a?.();
  }
}
function Or(t) {
  const e = Math.max(1024, t.contextWindow || 65536),
    n = Math.max(1024, Math.min(t.maxTokens || 8192, Math.floor(e / 2)));
  // v16：至少预留 25% 窗口给中文估算偏差、系统提示与长输出，避免贴着上限才压缩。
  // trigger 同时被 Ng（触发压缩）、sc/Dg（压缩切点与请求前裁剪）使用，改这里三处一起生效。
  const r = Math.max(n, Math.floor(e * 0.25));
  return { trigger: e - r, reserve: r };
}
// v16 · 中文感知的 token 估算。
// 原实现统一按 length/4（英文 4 字符 ≈ 1 token），但中文 1 字 ≈ 1 token，被低估约 4 倍：
// 长中文对话明明已超模型窗口，Ng() 却判定没到阈值，autoCompact 不触发，
// Dg()/sc() 的请求前裁剪也不够，最终直接 400「输入过长」。这里按 CJK 单字计 1.2 token。
// ===== v17 · new-api 风格 token 计量：统一归一化 + 两阶段账本 =====
// 统一上游各家 usage 字段 → { input, output, cacheRead, cacheWrite, reasoning }。
// 参考 new-api：OpenAI prompt_tokens / Claude input_tokens / Gemini promptTokenCount 等归一到同一结构。
function __piNormalizeUsageBase(format, raw) {
  const o = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  const num = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
  if (!raw || typeof raw != "object") return o;
  const f = String(format || "openai").toLowerCase();
  if (f === "anthropic" || f === "claude") {
    o.input = num(raw.input_tokens);
    o.output = num(raw.output_tokens);
    o.cacheRead = num(raw.cache_read_input_tokens);
    o.cacheWrite = num(raw.cache_creation_input_tokens);
  } else if (f === "gemini") {
    o.input = num(raw.promptTokenCount);
    o.output = num(raw.candidatesTokenCount);
    o.cacheRead = num(raw.cachedContentTokenCount);
    o.reasoning = num(raw.thoughtsTokenCount);
  } else if (f === "responses" || f === "openai-responses") {
    o.input = num(raw.input_tokens);
    o.output = num(raw.output_tokens);
    o.cacheRead = num(raw.input_tokens_details && raw.input_tokens_details.cached_tokens);
    o.reasoning = num(raw.output_tokens_details && raw.output_tokens_details.reasoning_tokens);
  } else if (f === "ollama") {
    o.input = num(raw.prompt_eval_count);
    o.output = num(raw.eval_count);
  } else {
    // openai / azure / deepseek / 各类 OpenAI 兼容网关
    o.input = num(raw.prompt_tokens);
    o.output = num(raw.completion_tokens);
    o.cacheRead = num(raw.prompt_tokens_details && raw.prompt_tokens_details.cached_tokens) || num(raw.prompt_cache_hit_tokens);
    o.reasoning = num(raw.completion_tokens_details && raw.completion_tokens_details.reasoning_tokens);
  }
  return o;
}
function __piNormalizeUsage(format, raw) {
  const o = __piNormalizeUsageBase(format, raw);
  const cc = raw && raw.cache_creation;
  o.cacheWrite1h = Number.isFinite(cc && cc.ephemeral_1h_input_tokens) && cc.ephemeral_1h_input_tokens > 0
    ? cc.ephemeral_1h_input_tokens : 0;
  const pc = raw && (raw.cost != null ? raw.cost : (raw.total_cost != null ? raw.total_cost : raw.cost_total));
  if (Number.isFinite(pc) && pc >= 0) o.providerCost = pc;
  return o;
}
// ===== v27 缓存命中率（格式感知 + 夹取 + 原始值透出）=====
// 旧式 cacheRead/input 的两个问题：Anthropic 的 input_tokens 不含缓存（会 >100%），
// 某些 OpenAI 兼容网关把 prompt_tokens 报成等于 cached_tokens（恒为假的 100%）。
// 这里按消息 api 格式选分母：Anthropic 用 增量+缓存读+缓存写；其余用 input（已含缓存）。
// 若 cr>=total（input 与缓存重复上报）再退回"增量+缓存"口径，确保比率有意义且 <=100%。
function __piCacheRate(m) {
  const u = m && m.usage;
  if (!u) return null;
  const num = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
  const cr = num(u.cacheRead), cw = num(u.cacheWrite), inp = num(u.input);
  if (cr <= 0) return null; // 没有缓存读取就不显示该字段
  const fmt = String((m && m.api) || "").toLowerCase();
  let total = (fmt === "anthropic" || fmt === "claude") ? inp + cr + cw : inp;
  if (cr >= total) total = inp + cr + cw; // 网关重复上报兜底
  if (!(total > 0)) return null;
  const pct = Math.max(0, Math.min(100, Math.round((cr / total) * 100)));
  return { pct, cr, total, fmt };
}
function __piTokenLedger() {
  return (globalThis.__piTokenLedger = globalThis.__piTokenLedger || {
    model: "", format: "", ts: 0,
    preflight: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    upstream:  { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    final:     { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, source: "none" },
  });
}
// 请求前：记录 tiktoken 预扣估算（阶段 1）
function __piTokenPreflight(inputTokens, model, format) {
  const L = __piTokenLedger();
  const num = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
  L.model = model || ""; L.format = format || ""; L.ts = Date.now();
  L.preflight = { input: num(inputTokens), output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  L.accepted = !1;
  L.upstream = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  L.final = {
    input: L.preflight.input, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    total: L.preflight.input, source: "estimate",
  };
  return L;
}
// 请求后：记录上游返回的（已归一的）usage（阶段 2）。流式分多次，字段覆盖取最新累计值。
function __piTokenRecordParsed(u, h, g, b, r) {
  const L = __piTokenLedger(), U = L.upstream;
  if (u) U.input = u;
  if (h) U.output = h;
  if (g) U.cacheRead = g;
  if (b) U.cacheWrite = b;
  if (r) U.reasoning = r;
  L.final = { ...U, total: U.input + U.output, source: "upstream" };
  return L.final;
}
// 回合结束：上游 usage 完全缺失时回退到请求前预扣估算（new-api 的「预扣→无回执则用预扣结算」）
function __piTokenFinalize() {
  const L = __piTokenLedger(), U = L.upstream;
  if (!U.input && !U.output && !U.cacheRead && !U.cacheWrite) {
    const P = L.preflight;
    L.final = { ...P, total: P.input + P.output, source: "estimate" };
  } else {
    L.final = { ...U, total: U.input + U.output, source: "upstream" };
  }
  return L.final;
}
// ── v39: 用量会计（终态回填 + 回合/会话汇总 + 可选费用）· MARK __piUsageLedgerV39 ──
// v17 的两阶段账本只写 globalThis.__piTokenLedger，不累计也不回填消息：上游省略 usage
// （中止/网关裁剪/错误）时消息 usage 恒为 0，成本恒为 0。这里补上「终态结算 + 汇总」。
function __piUsageNum(x) { return Number.isFinite(x) && x > 0 ? x : 0; }
function __piUsageIsAnthropic(m) {
  const f = String((m && m.api) || "").toLowerCase();
  return f === "anthropic" || f === "claude";
}
// Anthropic 的 input 不含缓存读写；OpenAI 兼容网关的 prompt_tokens 已含缓存读。
function __piUsagePrompt(m, u) {
  const inp = __piUsageNum(u && u.input), cr = __piUsageNum(u && u.cacheRead), cw = __piUsageNum(u && u.cacheWrite);
  return __piUsageIsAnthropic(m) ? inp + cr + cw : inp + cw;
}
// 可选费用：window.__piPricing[model] = { input, output, cacheRead?, cacheWrite? }，USD/百万 token。
// 未配置返回 { known:false }，调用方必须显示「未配置」而不是 $0（Codex: None != zero）。
function __piUsageCost(msg, u) {
  let T = null;
  try { T = (typeof window !== "undefined" && window.__piPricing) || null; } catch (_) { T = null; }
  const p = T && typeof T === "object" ? T[String((msg && msg.model) || "")] : null;
  if (!p || typeof p !== "object") return { total: 0, known: !1 };
  const nx = (x) => (Number.isFinite(x) && x >= 0 ? x : 0);
  const pin = nx(p.input), pout = nx(p.output);
  const pcr = Number.isFinite(p.cacheRead) ? nx(p.cacheRead) : pin;
  const pcw = Number.isFinite(p.cacheWrite) ? nx(p.cacheWrite) : pin;
  if (!(pin + pout + pcr + pcw > 0)) return { total: 0, known: !1 };
  const cr = __piUsageNum(u.cacheRead), cw = __piUsageNum(u.cacheWrite);
  const effIn = __piUsageIsAnthropic(msg) ? __piUsageNum(u.input) : Math.max(0, __piUsageNum(u.input) - cr);
  const total = (effIn * pin + cr * pcr + cw * pcw + __piUsageNum(u.output) * pout) / 1e6;
  return { total, known: Number.isFinite(total) };
}
function __piTokenAccepted() { const L = __piTokenLedger(); L.accepted = !0; return L; }
// 终态结算：上游有 usage 用上游；2xx 但无 usage 用请求前估算；请求未成功 → none（保持 0）。
function __piUsageSettle(msg, cfg) {
  const u = msg && msg.usage;
  if (!u) return u;
  const n = __piUsageNum, L = __piTokenLedger(), F = __piTokenFinalize();
  const has = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite);
  let source = F.source === "upstream" ? "upstream" : has > 0 ? "estimate" : "none";
  const outEst = Math.max(n(F.output), __piTextTokens(typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content || "")));
  if (has === 0 && L.accepted && (n(F.input) || outEst)) {
    u.input = n(F.input); u.output = outEst;
    u.cacheRead = n(F.cacheRead); u.cacheWrite = n(F.cacheWrite); u.reasoning = n(F.reasoning);
    source = "estimate";
  } else if (has > 0) {
    // 部分字段（如 Anthropic message_start 只给 input）用账本补齐缺失项，不覆盖已有值。
    if (!n(u.cacheRead) && n(F.cacheRead)) u.cacheRead = n(F.cacheRead);
    if (!n(u.cacheWrite) && n(F.cacheWrite)) u.cacheWrite = n(F.cacheWrite);
  }
  u.providerCost = __piP1ProviderCost(u, cfg, L);
  const __p1Cost = __piUsagePiCost(msg, u);
  u.costDetail = __p1Cost;
  u.totalFromProvider = __p1Cost.totalFromProvider;
  u.source = source;
  u.totalTokens = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite);
  u.promptTokens = __piUsagePrompt(msg, u);
  u.billedTokens = u.promptTokens + n(u.output);
  const c = __piUsageCost(msg, u);
  u.costKnown = c.known;
  u.cost = c.known ? c.total : 0;
  const B = (globalThis.__piUsageBook = globalThis.__piUsageBook || {
    requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0,
    prompt: 0, billed: 0, cost: 0, estimate: 0, upstream: 0, unknown: 0, last: null,
  });
  B.requests += 1;
  B.input += n(u.input); B.output += n(u.output);
  B.cacheRead += n(u.cacheRead); B.cacheWrite += n(u.cacheWrite); B.reasoning += n(u.reasoning);
  B.prompt += u.promptTokens; B.billed += u.billedTokens;
  if (u.costKnown) B.cost += u.cost;
  if (source === "estimate") B.estimate += 1;
  else if (source === "upstream") B.upstream += 1;
  else B.unknown += 1;
  B.last = {
    model: (msg && msg.model) || (cfg && cfg.model) || "",
    format: (msg && msg.api) || (cfg && cfg.format) || "",
    source, input: n(u.input), output: n(u.output), prompt: u.promptTokens,
    billed: u.billedTokens, cost: u.cost, costKnown: !!u.costKnown, at: Date.now(),
  };
  B.model = B.last.model; B.format = B.last.format;
  __piBudgetV41Accrue(msg, u, __piAccountV42Sid(cfg));
  return u;
}
// 从消息自身求和：消息已写进会话存储，刷新/切会话后依然成立（不依赖内存账本）。
function __piUsageTotals(list) {
  const out = {
    requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0,
    prompt: 0, billed: 0, cost: 0, costKnown: !0, estimate: 0, upstream: 0, unknown: 0,
    totalTokens: 0, totalFromProvider: !0, costDetail: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: !1 },
  };
  const n = __piUsageNum;
  for (const m of list || []) {
    if (!m || m.role !== "assistant" || !m.usage) continue;
    const u = m.usage;
    const has = n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite);
    if (!has) continue;
    out.requests += 1;
    out.input += n(u.input); out.output += n(u.output);
    out.cacheRead += n(u.cacheRead); out.cacheWrite += n(u.cacheWrite); out.reasoning += n(u.reasoning);
    out.cacheWrite1h += n(u.cacheWrite1h);
    out.totalTokens += n(u.totalTokens) || (n(u.input) + n(u.output) + n(u.cacheRead) + n(u.cacheWrite));
    if (u.totalFromProvider !== !0) out.totalFromProvider = !1;
    const cd = u.costDetail;
    if (cd) { out.costDetail.input += n(cd.input); out.costDetail.output += n(cd.output);
      out.costDetail.cacheRead += n(cd.cacheRead); out.costDetail.cacheWrite += n(cd.cacheWrite);
      out.costDetail.total += n(cd.total); }
    const pt = Number.isFinite(u.promptTokens) && u.promptTokens >= 0 ? u.promptTokens : __piUsagePrompt(m, u);
    out.prompt += pt;
    out.billed += Number.isFinite(u.billedTokens) && u.billedTokens >= 0 ? u.billedTokens : pt + n(u.output);
    if (u.costKnown && Number.isFinite(u.cost)) out.cost += u.cost;
    else out.costKnown = !1;
    if (u.source === "estimate") out.estimate += 1;
    else if (u.source === "upstream") out.upstream += 1;
    else out.unknown += 1;
  }
  return out;
}
// 「本轮」= 最后一条 user 消息之后的所有 assistant 消息（多轮工具调用合并统计）。
function __piUsageTurnSlice(list) {
  const arr = list || [];
  for (let k = arr.length - 1; k >= 0; k--) {
    if (arr[k] && arr[k].role === "user") return arr.slice(k);
  }
  return arr.slice();
}
function __piUsageFmt(v) {
  const n = __piUsageNum(v);
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(Math.round(n));
}

// __PI_P1_BEGIN: usage + provider compat
// P1/C · Pi usage 同构结构。保留 v39/v40/v41/v42 扁平字段，新增 costDetail / totalFromProvider。
function __piP1Num(x) { return Number.isFinite(x) && x > 0 ? x : 0; }
function __piP1ProviderCost(u, cfg, L) {
  if (u && Number.isFinite(u.providerCost) && u.providerCost >= 0) return u.providerCost;
  if (cfg && Number.isFinite(cfg.providerCost) && cfg.providerCost >= 0) return cfg.providerCost;
  if (L && Number.isFinite(L.providerCost) && L.providerCost >= 0) return L.providerCost;
  return undefined;
}
function __piUsagePiCost(msg, u) {
  const n = __piP1Num;
  const anth = __piUsageIsAnthropic(msg);
  const p = String((msg && msg.model) || "");
  const px = (typeof window !== "undefined" && window.__piPricing && window.__piPricing[p]) || null;
  const rate = (k, dflt) => (px && Number.isFinite(px[k]) ? __piP1Num(px[k]) : dflt);
  const rin = rate("input", 0), rout = rate("output", 0);
  const rcr = rate("cacheRead", rin), rcw = rate("cacheWrite", rin);
  const inp = n(u && u.input), out = n(u && u.output);
  const cr = n(u && u.cacheRead), cw = n(u && u.cacheWrite), cw1 = n(u && u.cacheWrite1h);
  // Anthropic: 短写按 cacheWrite 单价，1h 写按 2× input 计价。
  const effIn = anth ? inp : Math.max(0, inp - cr - cw - cw1);
  const priced = rin + rout + rcr + rcw > 0;
  const total = (effIn * rin + cr * rcr + cw * rcw + cw1 * rin * 2 + out * rout) / 1e6;
  const provider = u && Number.isFinite(u.providerCost) && u.providerCost >= 0 ? u.providerCost : null;
  return {
    input: effIn * rin / 1e6, output: out * rout / 1e6,
    cacheRead: cr * rcr / 1e6, cacheWrite: cw * rcw / 1e6,
    cacheWrite1h: cw1 * rin * 2 / 1e6,
    total: provider != null ? provider : (priced ? total : 0),
    totalFromProvider: provider != null,
  };
}
function __piUsageToPi(u, msg) {
  const s = u || {}, n = __piP1Num;
  const c = s.costDetail || __piUsagePiCost(msg, s);
  const out = {
    input: n(s.input), output: n(s.output), cacheRead: n(s.cacheRead),
    cacheWrite: n(s.cacheWrite), totalTokens: n(s.totalTokens) ||
      (n(s.input) + n(s.output) + n(s.cacheRead) + n(s.cacheWrite)),
    cost: c,
  };
  if (n(s.cacheWrite1h)) out.cacheWrite1h = n(s.cacheWrite1h);
  if (n(s.reasoning)) out.reasoning = n(s.reasoning);
  return out;
}
function __piUsageFromPi(pi) {
  const p = pi || {}, c = p.cost || {};
  return {
    input: __piP1Num(p.input), output: __piP1Num(p.output),
    cacheRead: __piP1Num(p.cacheRead), cacheWrite: __piP1Num(p.cacheWrite),
    cacheWrite1h: __piP1Num(p.cacheWrite1h), reasoning: __piP1Num(p.reasoning),
    totalTokens: __piP1Num(p.totalTokens),
    providerCost: c.totalFromProvider === true && Number.isFinite(c.total) ? c.total : undefined,
    costDetail: c,
  };
}
function __piUsageCombine(list) {
  const n = __piP1Num;
  const o = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0,
    reasoning: 0, totalTokens: 0, cost: 0, totalFromProvider: true };
  for (const u of list || []) {
    if (!u) continue;
    o.input += n(u.input); o.output += n(u.output);
    o.cacheRead += n(u.cacheRead); o.cacheWrite += n(u.cacheWrite);
    o.cacheWrite1h += n(u.cacheWrite1h || (u.costDetail && u.costDetail.cacheWrite1h));
    o.reasoning += n(u.reasoning);
    o.cost += n(u.costDetail && u.costDetail.total);
    if (u.totalFromProvider !== true) o.totalFromProvider = false;
  }
  o.totalTokens = o.input + o.output + o.cacheRead + o.cacheWrite;
  return o;
}
function __piUsageGroup(list) {
  const g = new Map();
  for (const e of list || []) {
    const m = e && e.message ? e.message : e;
    let key = "Tools";
    if (m && m.role === "toolResult") key = "Tools";
    else if (m && (m.type === "compaction" || m.type === "branch_summary")) key = "summaries";
    else if (m && m.role === "assistant") key = String((m.provider || e.provider || "unknown") + "/" + (m.model || e.model || "unknown"));
    if (!g.has(key)) g.set(key, []);
    g.get(key).push(e);
  }
  const out = {};
  for (const k of Array.from(g.keys()).sort()) out[k] = g.get(k);
  return out;
}
function __piUsageTotalsPi(list) {
  const g = __piUsageGroup(list);
  const out = { byGroup: {}, all: null, totalFromProvider: true };
  for (const k of Object.keys(g)) {
    const us = g[k].map((e) => (e && e.usage) || e).filter(Boolean);
    out.byGroup[k] = __piUsageCombine(us);
    if (!out.byGroup[k].totalFromProvider) out.totalFromProvider = false;
  }
  out.all = __piUsageCombine((list || []).map((e) => (e && e.usage) || e).filter(Boolean));
  out.totalFromProvider = out.all.totalFromProvider;
  return out;
}
function __piUsageEntry(o) {
  const x = o || {};
  return { kind: x.kind || "usage", provider: x.provider || "", model: x.model || "",
    usage: x.usage || {}, note: x.note || "" };
}
const __PI_P1_COMPAT_EMBEDDED = {"ambiguousHosts":{"opencode.ai":["opencode","opencode-go"],"token-plan.maas.qianwenaiapi.com":["qwen-token-plan-cn","qwen-token-plan-individual-cn"],"token-plan.maas.qwencloudapi.com":["qwen-token-plan","qwen-token-plan-individual"]},"apis":["anthropic-messages","azure-openai-responses","bedrock-converse-stream","cloudflare-workers-ai-system-one","google-generative-ai","google-vertex","mistral-conversations","openai-codex-responses","openai-completions","openai-decisions","openai-responses","openrouter-images","pi-messages","typesafe-system-one"],"hosts":{"ai-gateway.vercel.sh":"vercel-ai-gateway","api.ant-ling.com":"ant-ling","api.anthropic.com":"anthropic","api.cerebras.ai":"cerebras","api.cloudflare.com":"cloudflare-workers-ai","api.deepseek.com":"deepseek","api.fireworks.ai":"fireworks","api.groq.com":"groq","api.individual.githubcopilot.com":"github-copilot","api.kimi.com":"kimi-coding","api.meta.ai":"meta","api.minimax.io":"minimax","api.minimaxi.com":"minimax-cn","api.mistral.ai":"mistral","api.moonshot.ai":"moonshotai","api.moonshot.cn":"moonshotai-cn","api.openai.com":"openai","api.together.ai":"together","api.typesafe.ai":"typesafe","api.x.ai":"xai","api.xiaomimimo.com":"xiaomi","api.z.ai":"zai","bedrock-runtime.eu-central-1.amazonaws.com":"amazon-bedrock","bedrock-runtime.us-east-1.amazonaws.com":"amazon-bedrock","chatgpt.com":"openai-codex","gateway.ai.cloudflare.com":"cloudflare-ai-gateway","generativelanguage.googleapis.com":"google","inference.baseten.co":"baseten","integrate.api.nvidia.com":"nvidia","open.bigmodel.cn":"zai-coding-cn","opencode.ai":"opencode","openrouter.ai":"openrouter","radius.pi.dev":"radius","router.huggingface.co":"huggingface","token-plan-ams.xiaomimimo.com":"xiaomi-token-plan-ams","token-plan-cn.xiaomimimo.com":"xiaomi-token-plan-cn","token-plan-sgp.xiaomimimo.com":"xiaomi-token-plan-sgp","token-plan.maas.qianwenaiapi.com":"qwen-token-plan-cn","token-plan.maas.qwencloudapi.com":"qwen-token-plan","{location}-aiplatform.googleapis.com":"google-vertex"},"providers":{"amazon-bedrock":{"bedrock-converse-stream":{"defaults":{"supportsStrictMode":true},"known":["chat:amazon.nova-2-lite-v1:0","chat:amazon.nova-lite-v1:0","chat:amazon.nova-micro-v1:0","chat:amazon.nova-pro-v1:0","chat:anthropic.claude-fable-5","chat:anthropic.claude-fable-5-1","chat:anthropic.claude-fable-5-2","chat:anthropic.claude-haiku-4-5-20251001-v1:0","chat:anthropic.claude-haiku-5-5","chat:anthropic.claude-opus-4-1-20250805-v1:0","chat:anthropic.claude-opus-4-5-20251101-v1:0","chat:anthropic.claude-opus-4-6-v1","chat:anthropic.claude-opus-4-7","chat:anthropic.claude-opus-4-8","chat:anthropic.claude-opus-5-5","chat:anthropic.claude-sonnet-4-5-20250929-v1:0","chat:anthropic.claude-sonnet-4-6","chat:anthropic.claude-sonnet-5","chat:anthropic.claude-sonnet-5-5","chat:apac.amazon.nova-lite-v1:0","chat:apac.amazon.nova-micro-v1:0","chat:apac.amazon.nova-pro-v1:0","chat:apac.anthropic.claude-sonnet-4-20250514-v1:0","chat:au.anthropic.claude-haiku-4-5-20251001-v1:0","chat:au.anthropic.claude-haiku-5-5","chat:au.anthropic.claude-opus-4-6-v1","chat:au.anthropic.claude-opus-4-7","chat:au.anthropic.claude-opus-4-8","chat:au.anthropic.claude-opus-5","chat:au.anthropic.claude-opus-5-5","chat:au.anthropic.claude-sonnet-4-5-20250929-v1:0","chat:au.anthropic.claude-sonnet-4-6","chat:au.anthropic.claude-sonnet-5","chat:au.anthropic.claude-sonnet-5-5","chat:ca.amazon.nova-lite-v1:0","chat:deepseek.v3-v1:0","chat:deepseek.v3.2","chat:eu.amazon.nova-2-lite-v1:0","chat:eu.amazon.nova-lite-v1:0","chat:eu.amazon.nova-micro-v1:0","chat:eu.amazon.nova-pro-v1:0","chat:eu.anthropic.claude-fable-5","chat:eu.anthropic.claude-haiku-4-5-20251001-v1:0","chat:eu.anthropic.claude-haiku-5-5","chat:eu.anthropic.claude-opus-4-5-20251101-v1:0","chat:eu.anthropic.claude-opus-4-6-v1","chat:eu.anthropic.claude-opus-4-7","chat:eu.anthropic.claude-opus-4-8","chat:eu.anthropic.claude-opus-5","chat:eu.anthropic.claude-opus-5-5","chat:eu.anthropic.claude-sonnet-4-20250514-v1:0","chat:eu.anthropic.claude-sonnet-4-5-20250929-v1:0","chat:eu.anthropic.claude-sonnet-4-6","chat:eu.anthropic.claude-sonnet-5","chat:eu.anthropic.claude-sonnet-5-5","chat:eu.mistral.pixtral-large-2502-v1:0","chat:global.amazon.nova-2-lite-v1:0","chat:global.anthropic.claude-fable-5","chat:global.anthropic.claude-fable-5-1","chat:global.anthropic.claude-fable-5-2","chat:global.anthropic.claude-haiku-4-5-20251001-v1:0","chat:global.anthropic.claude-haiku-5-5","chat:global.anthropic.claude-opus-4-5-20251101-v1:0","chat:global.anthropic.claude-opus-4-6-v1","chat:global.anthropic.claude-opus-4-7","chat:global.anthropic.claude-opus-4-8","chat:global.anthropic.claude-opus-5","chat:global.anthropic.claude-opus-5-5","chat:global.anthropic.claude-sonnet-4-20250514-v1:0","chat:global.anthropic.claude-sonnet-4-5-20250929-v1:0","chat:global.anthropic.claude-sonnet-4-6","chat:global.anthropic.claude-sonnet-5","chat:global.anthropic.claude-sonnet-5-5","chat:global.moonshotai.kimi-k3","chat:global.moonshotai.kimi-k3.1","chat:global.openai.gpt-5.6-luna","chat:global.openai.gpt-5.6-sol","chat:global.openai.gpt-5.6-terra","chat:global.openai.gpt-6-astra","chat:global.openai.gpt-6-luna","chat:global.openai.gpt-6-sol","chat:global.openai.gpt-6.1-sol","chat:global.openai.gpt-6.1-terra","chat:global.openai.gpt-6.2-astra","chat:global.openai.gpt-6.2-sol","chat:global.xai.grok-4.6","chat:global.xai.grok-4.7","chat:global.zai.glm-5.3","chat:google.gemma-4-26b-a4b","chat:google.gemma-4-31b","chat:google.gemma-4-e2b","chat:in.anthropic.claude-haiku-4-5-20251001-v1:0","chat:in.anthropic.claude-opus-5","chat:in.anthropic.claude-sonnet-5","chat:in.openai.gpt-5.6-luna","chat:in.openai.gpt-5.6-terra","chat:jp.amazon.nova-2-lite-v1:0","chat:jp.anthropic.claude-haiku-4-5-20251001-v1:0","chat:jp.anthropic.claude-haiku-5-5","chat:jp.anthropic.claude-opus-4-7","chat:jp.anthropic.claude-opus-4-8","chat:jp.anthropic.claude-opus-5","chat:jp.anthropic.claude-opus-5-5","chat:jp.anthropic.claude-sonnet-4-5-20250929-v1:0","chat:jp.anthropic.claude-sonnet-4-6","chat:jp.anthropic.claude-sonnet-5","chat:meta.llama3-1-70b-instruct-v1:0","chat:meta.llama3-1-8b-instruct-v1:0","chat:meta.llama3-3-70b-instruct-v1:0","chat:meta.llama4-maverick-17b-instruct-v1:0","chat:meta.llama4-scout-17b-instruct-v1:0","chat:minimax.minimax-m2","chat:minimax.minimax-m2.1","chat:minimax.minimax-m2.5","chat:mistral.devstral-2-123b","chat:mistral.magistral-small-2509","chat:mistral.ministral-3-14b-instruct","chat:mistral.ministral-3-3b-instruct","chat:mistral.ministral-3-8b-instruct","chat:mistral.mistral-large-3-675b-instruct","chat:mistral.pixtral-large-2502-v1:0","chat:mistral.voxtral-mini-3b-2507","chat:mistral.voxtral-small-24b-2507","chat:moonshot.kimi-k2-thinking","chat:moonshotai.kimi-k2.5","chat:nvidia.nemotron-nano-12b-v2","chat:nvidia.nemotron-nano-3-30b","chat:nvidia.nemotron-nano-9b-v2","chat:nvidia.nemotron-super-3-120b","chat:openai.gpt-5.4","chat:openai.gpt-5.5","chat:openai.gpt-5.6-luna","chat:openai.gpt-5.6-sol","chat:openai.gpt-5.6-terra","chat:openai.gpt-6-astra","chat:openai.gpt-6-luna","chat:openai.gpt-6-sol","chat:openai.gpt-6.1-sol","chat:openai.gpt-6.1-terra","chat:openai.gpt-6.2-astra","chat:openai.gpt-6.2-sol","chat:openai.gpt-oss-120b","chat:openai.gpt-oss-120b-1:0","chat:openai.gpt-oss-20b","chat:openai.gpt-oss-20b-1:0","chat:openai.gpt-oss-safeguard-120b","chat:openai.gpt-oss-safeguard-20b","chat:qwen.qwen3-235b-a22b-2507-v1:0","chat:qwen.qwen3-32b-v1:0","chat:qwen.qwen3-coder-30b-a3b-v1:0","chat:qwen.qwen3-coder-480b-a35b-v1:0","chat:qwen.qwen3-coder-next","chat:qwen.qwen3-next-80b-a3b","chat:qwen.qwen3-vl-235b-a22b","chat:us-gov.openai.gpt-oss-120b-1:0","chat:us-gov.openai.gpt-oss-20b-1:0","chat:us.amazon.nova-2-lite-v1:0","chat:us.amazon.nova-lite-v1:0","chat:us.amazon.nova-micro-v1:0","chat:us.amazon.nova-premier-v1:0","chat:us.amazon.nova-pro-v1:0","chat:us.anthropic.claude-fable-5","chat:us.anthropic.claude-fable-5-1","chat:us.anthropic.claude-fable-5-2","chat:us.anthropic.claude-haiku-4-5-20251001-v1:0","chat:us.anthropic.claude-haiku-5-5","chat:us.anthropic.claude-opus-4-1-20250805-v1:0","chat:us.anthropic.claude-opus-4-5-20251101-v1:0","chat:us.anthropic.claude-opus-4-6-v1","chat:us.anthropic.claude-opus-4-7","chat:us.anthropic.claude-opus-4-8","chat:us.anthropic.claude-opus-5","chat:us.anthropic.claude-opus-5-5","chat:us.anthropic.claude-sonnet-4-20250514-v1:0","chat:us.anthropic.claude-sonnet-4-5-20250929-v1:0","chat:us.anthropic.claude-sonnet-4-6","chat:us.anthropic.claude-sonnet-5","chat:us.anthropic.claude-sonnet-5-5","chat:us.meta.llama3-1-70b-instruct-v1:0","chat:us.meta.llama3-1-8b-instruct-v1:0","chat:us.meta.llama3-3-70b-instruct-v1:0","chat:us.meta.llama4-maverick-17b-instruct-v1:0","chat:us.meta.llama4-scout-17b-instruct-v1:0","chat:us.mistral.pixtral-large-2502-v1:0","chat:us.moonshotai.kimi-k3","chat:us.moonshotai.kimi-k3.1","chat:us.openai.gpt-5.6-luna","chat:us.openai.gpt-5.6-sol","chat:us.openai.gpt-5.6-terra","chat:us.openai.gpt-6-astra","chat:us.openai.gpt-6-luna","chat:us.openai.gpt-6-sol","chat:us.openai.gpt-6.1-sol","chat:us.openai.gpt-6.1-terra","chat:us.openai.gpt-6.2-astra","chat:us.openai.gpt-6.2-sol","chat:us.writer.palmyra-x4-v1:0","chat:us.writer.palmyra-x5-v1:0","chat:us.xai.grok-4.6","chat:us.xai.grok-4.7","chat:us.zai.glm-5.3","chat:writer.palmyra-x4-v1:0","chat:writer.palmyra-x5-v1:0","chat:xai.grok-4.3","chat:xai.grok-4.6","chat:zai.glm-4.7","chat:zai.glm-4.7-flash","chat:zai.glm-5"],"overrides":{}}},"ant-ling":{"openai-completions":{"defaults":{"maxTokensField":"max_tokens","supportsLongCacheRetention":false,"supportsReasoningEffort":false,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"ant-ling"},"known":["chat:Ling-2.6-1T","chat:Ling-2.6-flash","chat:Ring-2.6-1T"],"overrides":{}}},"anthropic":{"anthropic-messages":{"defaults":{"allowedFallbackModels":[{"cost":{"cacheRead":0.5,"cacheWrite":6.25,"input":5,"output":25},"model":"claude-opus-4-8","provider":"anthropic"},{"cost":{"cacheRead":0.5,"cacheWrite":6.25,"input":5,"output":25},"model":"claude-opus-5","provider":"anthropic"}],"forceAdaptiveThinking":true,"supportsMidConvoEffort":true,"supportsMidConvoSystemMessages":true,"supportsMidConvoToolChanges":true,"supportsStrictTools":true,"supportsTemperature":false},"known":["chat:claude-fable-5","chat:claude-fable-5-1","chat:claude-fable-5-2","chat:claude-haiku-4-5","chat:claude-haiku-4-5-20251001","chat:claude-haiku-5-5","chat:claude-opus-4-5","chat:claude-opus-4-5-20251101","chat:claude-opus-4-6","chat:claude-opus-4-7","chat:claude-opus-4-8","chat:claude-opus-5","chat:claude-opus-5-5","chat:claude-sonnet-4-5","chat:claude-sonnet-4-5-20250929","chat:claude-sonnet-4-6","chat:claude-sonnet-5","chat:claude-sonnet-5-5"],"overrides":{"chat:claude-fable-5-2":{"allowedFallbackModels":[{"cost":{"cacheRead":0.5,"cacheWrite":6.25,"input":5,"output":25},"model":"claude-opus-5","provider":"anthropic"}]}}}},"azure":{"azure-openai-responses":{"defaults":{"supportsOpenAIGrammarTools":true},"known":["chat:chat-latest","chat:gpt-4.1","chat:gpt-4.1-mini","chat:gpt-4o","chat:gpt-4o-2024-08-06","chat:gpt-4o-2024-11-20","chat:gpt-4o-mini","chat:gpt-5","chat:gpt-5-mini","chat:gpt-5-nano","chat:gpt-5-pro","chat:gpt-5.1","chat:gpt-5.2","chat:gpt-5.2-pro","chat:gpt-5.3-codex","chat:gpt-5.4","chat:gpt-5.4-mini","chat:gpt-5.4-nano","chat:gpt-5.4-pro","chat:gpt-5.5","chat:gpt-5.5-pro","chat:gpt-5.6-cyber","chat:gpt-5.6-luna","chat:gpt-5.6-sol","chat:gpt-5.6-terra","chat:gpt-6-astra","chat:gpt-6-cyber","chat:gpt-6-luna","chat:gpt-6-sol","chat:gpt-6.1-sol","chat:gpt-6.1-terra","chat:gpt-6.2-astra","chat:gpt-6.2-sol","chat:gpt-daybreak-blue-latest","chat:gpt-daybreak-red-latest","chat:o3","chat:o3-pro"],"overrides":{}},"openai-completions":{"defaults":{"requiresReasoningContentOnAssistantMessages":true,"supportsLongCacheRetention":false,"supportsMidConvoSystemMessages":true,"supportsStrictMode":true,"thinkingFormat":"openai"},"known":["chat:deepseek-v4-pro"],"overrides":{}}},"baseten":{"openai-completions":{"defaults":{"chatTemplateArgs":{"enable_thinking":{"$var":"thinking.enabled"}},"maxTokensField":"max_tokens","sendSessionAffinityHeaders":true,"supportsLongCacheRetention":false,"supportsReasoningEffort":true,"supportsStore":false,"supportsStrictMode":true,"supportsUsageInStreaming":true,"thinkingFormat":"openai"},"known":["chat:deepseek-ai/DeepSeek-V4-Flash-0731","chat:deepseek-ai/DeepSeek-V4-Pro-0813","chat:deepseek-ai/DeepSeek-V4.1-Flash","chat:deepseek-ai/DeepSeek-V4.1-Flash-1017","chat:deepseek-ai/DeepSeek-V4.1-Flash-1017-Fast","chat:deepseek-ai/DeepSeek-V4.1-Flash-Fast","chat:meta-models/muse-spark-open","chat:moonshotai/Kimi-K3","chat:moonshotai/Kimi-K3.1-Pro","chat:nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B","chat:nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B","chat:openai/gpt-oss-120b","chat:reflection/Beam-1.0","chat:zai-org/GLM-5.2","chat:zai-org/GLM-5.2-Fast","chat:zai-org/GLM-5.3","chat:zai-org/GLM-5.3-Fast","chat:zai-org/GLM-5.3-Flash"],"overrides":{"chat:nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B":{"supportsReasoningEffort":false,"thinkingFormat":"baseten"},"chat:zai-org/GLM-5.2":{"thinkingFormat":"baseten"},"chat:zai-org/GLM-5.2-Fast":{"thinkingFormat":"baseten"}}}},"cerebras":{"openai-completions":{"defaults":{"supportsStore":false},"known":["chat:gpt-oss-120b","chat:qwen-3.8-27b"],"overrides":{}}},"cloudflare-ai-gateway":{"anthropic-messages":{"defaults":{"forceAdaptiveThinking":true,"sendSessionAffinityHeaders":true,"supportsTemperature":false},"known":["chat:claude-fable-5","chat:claude-fable-5-1","chat:claude-fable-5-2","chat:claude-haiku-4-5","chat:claude-haiku-5-5","chat:claude-opus-4-5","chat:claude-opus-4-6","chat:claude-opus-4-7","chat:claude-opus-4-8","chat:claude-opus-5","chat:claude-opus-5-5","chat:claude-sonnet-4-5","chat:claude-sonnet-4-6","chat:claude-sonnet-5","chat:claude-sonnet-5-5"],"overrides":{}},"openai-completions":{"defaults":{"maxTokensField":"max_tokens","requiresReasoningContentOnAssistantMessages":true,"sendSessionAffinityHeaders":true,"supportsLongCacheRetention":false,"supportsReasoningEffort":false,"supportsStore":false,"thinkingFormat":"deepseek"},"known":["chat:workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731","chat:workers-ai/@cf/deepseek-ai/deepseek-v4-pro-0813","chat:workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017","chat:workers-ai/@cf/google/gemma-4-26b-a4b-it","chat:workers-ai/@cf/ibm-granite/granite-4.0-h-micro","chat:workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast","chat:workers-ai/@cf/meta/llama-4-scout-17b-16e-instruct","chat:workers-ai/@cf/mistralai/mistral-small-3.1-24b-instruct","chat:workers-ai/@cf/moonshotai/kimi-k2.6","chat:workers-ai/@cf/moonshotai/kimi-k2.7-code","chat:workers-ai/@cf/nvidia/nemotron-3-120b-a12b","chat:workers-ai/@cf/openai/gpt-oss-120b","chat:workers-ai/@cf/openai/gpt-oss-20b","chat:workers-ai/@cf/qwen/qwen3-30b-a3b-fp8","chat:workers-ai/@cf/qwen/qwen3.8-27b","chat:workers-ai/@cf/thinkingmachines/inkling-2-small","chat:workers-ai/@cf/zai-org/glm-4.7-flash","chat:workers-ai/@cf/zai-org/glm-5.2","chat:workers-ai/@cf/zai-org/glm-5.3","chat:workers-ai/@cf/zai-org/glm-5.3-flash"],"overrides":{}},"openai-responses":{"defaults":{"supportsOpenAIGrammarTools":true,"supportsStrictMode":true},"known":["chat:gpt-4.1","chat:gpt-4.1-mini","chat:gpt-4.1-nano","chat:gpt-4o","chat:gpt-4o-mini","chat:gpt-5","chat:gpt-5-mini","chat:gpt-5-nano","chat:gpt-5.1","chat:gpt-5.4","chat:gpt-5.4-mini","chat:gpt-5.4-nano","chat:gpt-5.4-pro","chat:gpt-5.5","chat:gpt-5.5-pro","chat:gpt-5.6-luna","chat:gpt-5.6-sol","chat:gpt-5.6-terra","chat:gpt-6-astra","chat:gpt-6-luna","chat:gpt-6-sol","chat:gpt-6.1-sol","chat:gpt-6.1-terra","chat:gpt-6.2-astra","chat:gpt-6.2-sol","chat:o3","chat:o3-mini","chat:o4-mini"],"overrides":{}}},"cloudflare-workers-ai":{"cloudflare-workers-ai-system-one":{"defaults":{"imageInput":"images"},"known":["classifier:@cf/cloudflare/clef","classifier:@cf/cloudflare/clef-flash","classifier:@cf/cloudflare/clef-omni","classifier:typesafe/jev","classifier:typesafe/jev-1.14.0"],"overrides":{"classifier:typesafe/jev":{"imageInput":"assets"},"classifier:typesafe/jev-1.14.0":{"imageInput":"assets"}}},"openai-completions":{"defaults":{"requiresNonNullAssistantContent":true,"requiresReasoningContentOnAssistantMessages":true,"sendSessionAffinityHeaders":true,"supportsLongCacheRetention":false,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"deepseek"},"known":["chat:@cf/deepseek-ai/deepseek-v4-flash-0731","chat:@cf/deepseek-ai/deepseek-v4-pro-0813","chat:@cf/deepseek-ai/deepseek-v4.1-flash-1017","chat:@cf/google/gemma-4-26b-a4b-it","chat:@cf/ibm-granite/granite-4.0-h-micro","chat:@cf/meta/llama-3.3-70b-instruct-fp8-fast","chat:@cf/meta/llama-4-scout-17b-16e-instruct","chat:@cf/mistralai/mistral-small-3.1-24b-instruct","chat:@cf/moonshotai/kimi-k2.6","chat:@cf/moonshotai/kimi-k2.7-code","chat:@cf/nvidia/nemotron-3-120b-a12b","chat:@cf/openai/gpt-oss-120b","chat:@cf/openai/gpt-oss-20b","chat:@cf/qwen/qwen3-30b-a3b-fp8","chat:@cf/qwen/qwen3.8-27b","chat:@cf/thinkingmachines/inkling-2-small","chat:@cf/zai-org/glm-4.7-flash","chat:@cf/zai-org/glm-5.2","chat:@cf/zai-org/glm-5.3","chat:@cf/zai-org/glm-5.3-flash"],"overrides":{}}},"deepseek":{"openai-completions":{"defaults":{"maxTokensField":"max_tokens","requiresReasoningContentOnAssistantMessages":true,"supportsMidConvoSystemMessages":true,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"deepseek"},"known":["chat:deepseek-flash","chat:deepseek-v4-pro"],"overrides":{}}},"fireworks":{"anthropic-messages":{"defaults":{"allowEmptySignature":true,"forceAdaptiveThinking":true,"sendSessionAffinityHeaders":true,"supportsCacheControlOnTools":false,"supportsEagerToolInputStreaming":false,"supportsLongCacheRetention":false},"known":["chat:accounts/fireworks/models/deepseek-v4p1-flash","chat:accounts/fireworks/models/deepseek-v4p1-flash-1017","chat:accounts/fireworks/models/ember-1","chat:accounts/fireworks/models/hy4-flash","chat:accounts/fireworks/models/minimax-m3","chat:accounts/fireworks/models/minimax-m3p1-flash","chat:accounts/fireworks/models/muse-spark-open","chat:accounts/fireworks/models/qwen3p8-2p4t-a95b","chat:accounts/fireworks/models/qwen3p8-max","chat:accounts/fireworks/models/qwen4-max","chat:accounts/fireworks/models/ultramarine-1-flash-us","chat:accounts/fireworks/routers/deepseek-flash-latest","chat:accounts/fireworks/routers/deepseek-v4p1-flash-1017-flex","chat:accounts/fireworks/routers/deepseek-v4p1-flash-1017-spot","chat:accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast","chat:accounts/fireworks/routers/deepseek-v4p1-flash-1017-us","chat:accounts/fireworks/routers/deepseek-v4p1-flash-spot","chat:accounts/fireworks/routers/deepseek-v4p1-flash-us","chat:accounts/fireworks/routers/kimi-fast-latest","chat:accounts/fireworks/routers/kimi-latest","chat:accounts/fireworks/routers/minimax-latest","chat:accounts/fireworks/routers/qwen-max-latest"],"overrides":{}},"openai-completions":{"defaults":{"requiresReasoningContentOnAssistantMessages":true,"sendSessionAffinityHeaders":true,"supportsLongCacheRetention":false,"supportsMidConvoSystemMessages":true,"supportsMidConvoToolAdditions":true,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"openai"},"known":["chat:accounts/fireworks/models/glm-5p3","chat:accounts/fireworks/models/glm-5p3-flash","chat:accounts/fireworks/models/kimi-k3","chat:accounts/fireworks/models/kimi-k3p1-pro","chat:accounts/fireworks/routers/glm-5p3-fast","chat:accounts/fireworks/routers/glm-5p3-spot","chat:accounts/fireworks/routers/glm-5p3-us","chat:accounts/fireworks/routers/glm-fast-latest","chat:accounts/fireworks/routers/glm-flash-latest","chat:accounts/fireworks/routers/glm-latest","chat:accounts/fireworks/routers/kimi-k3-fast","chat:accounts/fireworks/routers/kimi-k3-us","chat:accounts/fireworks/routers/kimi-k3p1-pro-us"],"overrides":{}}},"github-copilot":{"anthropic-messages":{"defaults":{"forceAdaptiveThinking":true,"supportsEagerToolInputStreaming":false,"supportsMidConvoSystemMessages":true,"supportsStrictTools":true,"supportsTemperature":false},"known":["chat:claude-fable-5","chat:claude-fable-5.1","chat:claude-fable-5.2","chat:claude-haiku-4.5","chat:claude-haiku-5.5","chat:claude-opus-4.8","chat:claude-opus-5.5","chat:claude-sonnet-4.6","chat:claude-sonnet-5","chat:claude-sonnet-5.5"],"overrides":{}},"openai-completions":{"defaults":{"supportsMidConvoSystemMessages":true,"supportsReasoningEffort":true,"supportsStore":false,"supportsStrictMode":true},"known":["chat:gemini-3.8-flash","chat:gemini-4-argon","chat:gemini-4-carbon","chat:gemini-4-hydrogen","chat:gemini-4-neon","chat:kimi-k3"],"overrides":{}},"openai-decisions":{"defaults":{},"known":["classifier:gpt-6-luna-decisions"],"overrides":{}},"openai-responses":{"defaults":{"supportsAdditionalTools":true,"supportsMidConvoSystemMessages":true,"supportsOpenAIGrammarTools":true,"supportsStrictMode":true},"known":["chat:gpt-5.3-codex","chat:gpt-5.4-nano","chat:gpt-5.6-luna","chat:gpt-5.6-sol","chat:gpt-6-astra","chat:gpt-6-luna","chat:gpt-6-sol","chat:gpt-6.1-sol","chat:gpt-6.1-terra","chat:gpt-6.2-astra","chat:gpt-6.2-sol","chat:grok-4.5","chat:grok-4.6","chat:grok-4.7","chat:mai-code-1.1-flash","chat:mai-code-2","chat:mai-code-2-flash"],"overrides":{}},"typesafe-system-one":{"defaults":{},"known":["classifier:microsoft-decision-1"],"overrides":{}}},"google":{"google-generative-ai":{"defaults":{},"known":["chat:deep-research-max-preview-04-2026","chat:deep-research-preview-04-2026","chat:gemini-2.5-flash","chat:gemini-2.5-flash-lite","chat:gemini-2.5-pro","chat:gemini-3-flash-preview","chat:gemini-3.1-flash-lite","chat:gemini-3.1-pro-preview","chat:gemini-3.1-pro-preview-customtools","chat:gemini-3.5-flash","chat:gemini-3.5-flash-lite","chat:gemini-3.6-flash","chat:gemini-3.7-flash","chat:gemini-3.8-flash","chat:gemini-4-argon","chat:gemini-4-carbon","chat:gemini-4-hydrogen","chat:gemini-4-neon","chat:gemini-flash-latest","chat:gemini-flash-lite-latest","chat:gemini-pro-latest","chat:gemini-robotics-er-2-preview","chat:gemma-4-26b-a4b-it","chat:gemma-4-31b-it"],"overrides":{}}},"google-vertex":{"google-vertex":{"defaults":{},"known":["chat:gemini-2.5-flash","chat:gemini-2.5-flash-lite","chat:gemini-2.5-pro","chat:gemini-3-flash-preview","chat:gemini-3.1-flash-lite","chat:gemini-3.1-pro-preview","chat:gemini-3.1-pro-preview-customtools","chat:gemini-3.5-flash","chat:gemini-3.5-flash-lite","chat:gemini-3.6-flash","chat:gemini-3.7-flash","chat:gemini-3.8-flash","chat:gemini-4-argon","chat:gemini-4-carbon","chat:gemini-4-hydrogen","chat:gemini-4-neon","chat:gemini-robotics-er-2-preview"],"overrides":{}}},"groq":{"openai-completions":{"defaults":{"supportsStrictMode":true},"known":["chat:openai/gpt-oss-120b","chat:openai/gpt-oss-20b","chat:openai/gpt-oss-safeguard-20b","chat:qwen/qwen3.8-27b"],"overrides":{}}},"huggingface":{"openai-completions":{"defaults":{"supportsStrictMode":true},"known":["chat:CohereLabs/command-a-plus-05-2026-bf16","chat:MiniMaxAI/MiniMax-M2","chat:MiniMaxAI/MiniMax-M2.1","chat:MiniMaxAI/MiniMax-M2.5","chat:MiniMaxAI/MiniMax-M2.7","chat:MiniMaxAI/MiniMax-M3","chat:MiniMaxAI/MiniMax-M3.1-Flash","chat:NousResearch/Hermes-3-Llama-3.1-70B","chat:Qwen/Qwen2.5-Coder-32B-Instruct","chat:Qwen/Qwen3-235B-A22B-Instruct-2507","chat:Qwen/Qwen3-235B-A22B-Thinking-2507","chat:Qwen/Qwen3-30B-A3B","chat:Qwen/Qwen3-30B-A3B-Instruct-2507","chat:Qwen/Qwen3-32B","chat:Qwen/Qwen3-8B","chat:Qwen/Qwen3-Coder-30B-A3B-Instruct","chat:Qwen/Qwen3-Coder-480B-A35B-Instruct","chat:Qwen/Qwen3-Coder-Next","chat:Qwen/Qwen3-Next-80B-A3B-Instruct","chat:Qwen/Qwen3-VL-235B-A22B-Instruct","chat:Qwen/Qwen3-VL-30B-A3B-Instruct","chat:Qwen/Qwen3.5-122B-A10B","chat:Qwen/Qwen3.5-27B","chat:Qwen/Qwen3.5-35B-A3B","chat:Qwen/Qwen3.5-397B-A17B","chat:Qwen/Qwen3.5-9B","chat:Qwen/Qwen3.6-27B","chat:Qwen/Qwen3.6-35B-A3B","chat:Qwen/Qwen3.8-2.4T-A95B","chat:Qwen/Qwen3.8-27B","chat:Qwen/Qwen3.8-Flash-Next","chat:Qwen/Qwen3.8-Flash-Next-FP8","chat:XiaomiMiMo/MiMo-V2.5","chat:XiaomiMiMo/MiMo-V2.5-Pro","chat:deepseek-ai/DeepSeek-R1","chat:deepseek-ai/DeepSeek-R1-0528","chat:deepseek-ai/DeepSeek-V3","chat:deepseek-ai/DeepSeek-V3-0324","chat:deepseek-ai/DeepSeek-V3.1","chat:deepseek-ai/DeepSeek-V3.2","chat:deepseek-ai/DeepSeek-V4-Flash","chat:deepseek-ai/DeepSeek-V4-Flash-0731","chat:deepseek-ai/DeepSeek-V4-Flash-Vision-Exp","chat:deepseek-ai/DeepSeek-V4-Pro","chat:deepseek-ai/DeepSeek-V4-Pro-0813","chat:deepseek-ai/DeepSeek-V4.1-Flash","chat:deepseek-ai/DeepSeek-V4.1-Flash-1017","chat:google/gemma-3-12b-it","chat:google/gemma-3-27b-it","chat:google/gemma-3-4b-it","chat:google/gemma-4-26B-A4B-it","chat:google/gemma-4-31B-it","chat:ibm-granite/granite-4.2-8b","chat:inclusionAI/Ling-3.0-flash","chat:inclusionAI/Ling-3.0-flash-Fin","chat:inclusionAI/Ling-3.0-flash-VL","chat:inclusionAI/Ling-3.1-flash","chat:meta-llama/Llama-3.1-70B-Instruct","chat:meta-llama/Llama-3.1-8B-Instruct","chat:meta-llama/Llama-3.2-1B-Instruct","chat:meta-llama/Llama-3.2-3B-Instruct","chat:meta-llama/Llama-3.3-70B-Instruct","chat:meta-llama/Llama-4-Maverick-17B-128E-Instruct","chat:meta-llama/Llama-4-Scout-17B-16E-Instruct","chat:meta-models/Muse-Glimmer-30B","chat:meta-models/Muse-Spark-Open-816B-A42B","chat:mistralai/Mistral-Large-4-1T-A52B","chat:moonshotai/Kimi-K2-Instruct","chat:moonshotai/Kimi-K2-Instruct-0905","chat:moonshotai/Kimi-K2-Thinking","chat:moonshotai/Kimi-K2.5","chat:moonshotai/Kimi-K2.6","chat:moonshotai/Kimi-K2.7-Code","chat:moonshotai/Kimi-K3","chat:moonshotai/Kimi-K3.1-Pro","chat:nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-BF16","chat:nvidia/NVIDIA-Nemotron-3-Super-120B-A12B-FP8","chat:nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B-BF16","chat:nvidia/NVIDIA-Nemotron-3.5-Lightning-30B-A3B-BF16","chat:nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16","chat:nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-NVFP4","chat:openai/gpt-oss-120b","chat:openai/gpt-oss-20b","chat:openai/gpt-oss-safeguard-20b","chat:reflection/Beam-1.0-501B-A23B","chat:stepfun-ai/Step-3.5-Flash","chat:stepfun-ai/Step-3.7-Flash","chat:tencent/Hy3","chat:tencent/Hy4","chat:tencent/Hy4-flash","chat:tencent/Hy4-preview","chat:thinkingmachines/Inkling","chat:thinkingmachines/Inkling-2-Mini","chat:thinkingmachines/Inkling-2-Small","chat:thinkingmachines/Inkling-Small","chat:zai-org/GLM-4.5","chat:zai-org/GLM-4.5-Air","chat:zai-org/GLM-4.5V","chat:zai-org/GLM-4.6","chat:zai-org/GLM-4.6V","chat:zai-org/GLM-4.6V-Flash","chat:zai-org/GLM-4.7","chat:zai-org/GLM-4.7-Flash","chat:zai-org/GLM-5","chat:zai-org/GLM-5.1","chat:zai-org/GLM-5.2","chat:zai-org/GLM-5.3","chat:zai-org/GLM-5.3-Flash"],"overrides":{}}},"kimi-coding":{"openai-completions":{"defaults":{"maxTokensField":"max_tokens","requiresReasoningContentOnAssistantMessages":true,"supportsMidConvoSystemMessages":true,"supportsMidConvoToolAdditions":true,"supportsReasoningEffort":true,"supportsStore":false,"supportsStrictMode":false,"thinkingFormat":"openai"},"known":["chat:k3","chat:k3-256k","chat:k3.1-pro","chat:k3.1-pro-highspeed","chat:kimi-for-coding","chat:kimi-for-coding-highspeed"],"overrides":{"chat:kimi-for-coding-highspeed":{"supportsReasoningEffort":false,"thinkingFormat":"deepseek"}}}},"meta":{"openai-responses":{"defaults":{},"known":["chat:muse-ember-1.0","chat:muse-spark-1.1","chat:muse-spark-1.2","chat:muse-spark-1.2-contributor","chat:muse-spark-1.3","chat:muse-spark-1.3-contributor","chat:muse-wonder-1.0"],"overrides":{}}},"minimax":{"anthropic-messages":{"defaults":{"forceAdaptiveThinking":true},"known":["chat:MiniMax-M2.7","chat:MiniMax-M2.7-highspeed","chat:MiniMax-M3","chat:MiniMax-M3.1-Flash"],"overrides":{}}},"minimax-cn":{"anthropic-messages":{"defaults":{"forceAdaptiveThinking":true},"known":["chat:MiniMax-M2.7","chat:MiniMax-M2.7-highspeed","chat:MiniMax-M3","chat:MiniMax-M3.1-Flash"],"overrides":{}}},"mistral":{"mistral-conversations":{"defaults":{},"known":["chat:codestral-2508","chat:codestral-latest","chat:deepseek-v4-1-flash-1017","chat:glm-5-2","chat:magistral-medium-latest","chat:ministral-14b-2512","chat:ministral-14b-latest","chat:ministral-3b-2512","chat:ministral-3b-latest","chat:ministral-8b-2512","chat:ministral-8b-latest","chat:mistral-large-2512","chat:mistral-large-4","chat:mistral-large-latest","chat:mistral-medium-2604","chat:mistral-medium-latest","chat:mistral-small-2603","chat:mistral-small-latest","chat:voxtral-small-2507","chat:voxtral-small-latest","chat:zai-glm-5-2","chat:zai-glm-5-3","chat:zai-glm-5-3-flash"],"overrides":{}}},"moonshotai":{"openai-completions":{"defaults":{"maxTokensField":"max_tokens","requiresReasoningContentOnAssistantMessages":true,"supportsMidConvoSystemMessages":true,"supportsMidConvoToolAdditions":true,"supportsReasoningEffort":false,"supportsStore":false,"supportsStrictMode":false,"thinkingFormat":"deepseek"},"known":["chat:kimi-k2.6","chat:kimi-k2.7-code","chat:kimi-k2.7-code-highspeed","chat:kimi-k3","chat:kimi-k3.1-pro","chat:kimi-k3.1-pro-highspeed"],"overrides":{"chat:kimi-k3":{"supportsReasoningEffort":true,"thinkingFormat":"openai"},"chat:kimi-k3.1-pro":{"supportsReasoningEffort":true,"thinkingFormat":"openai"},"chat:kimi-k3.1-pro-highspeed":{"supportsReasoningEffort":true,"thinkingFormat":"openai"}}}},"moonshotai-cn":{"openai-completions":{"defaults":{"maxTokensField":"max_tokens","requiresReasoningContentOnAssistantMessages":true,"supportsMidConvoSystemMessages":true,"supportsMidConvoToolAdditions":true,"supportsReasoningEffort":false,"supportsStore":false,"supportsStrictMode":false,"thinkingFormat":"deepseek"},"known":["chat:kimi-k2.6","chat:kimi-k2.7-code","chat:kimi-k2.7-code-highspeed","chat:kimi-k3","chat:kimi-k3.1-pro","chat:kimi-k3.1-pro-highspeed"],"overrides":{"chat:kimi-k3":{"supportsReasoningEffort":true,"thinkingFormat":"openai"},"chat:kimi-k3.1-pro":{"supportsReasoningEffort":true,"thinkingFormat":"openai"},"chat:kimi-k3.1-pro-highspeed":{"supportsReasoningEffort":true,"thinkingFormat":"openai"}}}},"nvidia":{"openai-completions":{"defaults":{"maxTokensField":"max_tokens","supportsLongCacheRetention":false,"supportsReasoningEffort":false,"supportsStore":false,"supportsStrictMode":false},"known":["chat:google/gemma-3-12b-it","chat:google/gemma-3-4b-it","chat:minimaxai/minimax-m3.1-flash","chat:nvidia/cosmos-reason2-8b","chat:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning","chat:nvidia/nemotron-3-ultra-550b-a55b","chat:nvidia/nemotron-3.5-lightning-30b-a3b","chat:nvidia/nemotron-3.5-super-vl-120b-a12b","chat:poolside/laguna-xs-2.1","chat:stepfun-ai/step-5-preview","chat:z-ai/glm-5.3-flash"],"overrides":{}}},"openai":{"openai-decisions":{"defaults":{},"known":["classifier:gpt-6-luna"],"overrides":{}},"openai-responses":{"defaults":{"supportsAdditionalTools":true,"supportsExplicitPromptCacheMode":true,"supportsMidConvoEffort":true,"supportsMidConvoSystemMessages":true,"supportsOpenAIGrammarTools":true,"supportsStrictMode":true,"supportsToolSearch":true},"known":["chat:chat-latest","chat:gpt-4.1","chat:gpt-4.1-mini","chat:gpt-4o","chat:gpt-4o-2024-08-06","chat:gpt-4o-2024-11-20","chat:gpt-4o-mini","chat:gpt-5","chat:gpt-5-mini","chat:gpt-5-nano","chat:gpt-5-pro","chat:gpt-5.1","chat:gpt-5.2","chat:gpt-5.2-pro","chat:gpt-5.3-codex","chat:gpt-5.4","chat:gpt-5.4-mini","chat:gpt-5.4-nano","chat:gpt-5.4-pro","chat:gpt-5.5","chat:gpt-5.5-pro","chat:gpt-5.6-cyber","chat:gpt-5.6-luna","chat:gpt-5.6-sol","chat:gpt-5.6-terra","chat:gpt-6-astra","chat:gpt-6-cyber","chat:gpt-6-luna","chat:gpt-6-sol","chat:gpt-6.1-sol","chat:gpt-6.1-terra","chat:gpt-6.2-astra","chat:gpt-6.2-sol","chat:gpt-daybreak-blue-latest","chat:gpt-daybreak-red-latest","chat:o3","chat:o3-pro"],"overrides":{}}},"openai-codex":{"openai-codex-responses":{"defaults":{"supportsAdditionalTools":true,"supportsMidConvoEffort":true,"supportsMidConvoSystemMessages":true,"supportsOpenAIGrammarTools":true,"supportsToolSearch":true},"known":["chat:gpt-5.6-luna","chat:gpt-5.6-sol","chat:gpt-5.6-terra","chat:gpt-6-astra","chat:gpt-6-luna","chat:gpt-6-sol","chat:gpt-6.1-sol","chat:gpt-6.1-terra","chat:gpt-6.2-astra","chat:gpt-6.2-sol"],"overrides":{}}},"opencode":{"anthropic-messages":{"defaults":{"allowEmptySignature":true,"forceAdaptiveThinking":true,"supportsMidConvoEffort":true,"supportsMidConvoSystemMessages":true,"supportsTemperature":false},"known":["chat:claude-fable-5","chat:claude-fable-5-1","chat:claude-fable-5-2","chat:claude-haiku-4-5","chat:claude-haiku-5-5","chat:claude-opus-4-5","chat:claude-opus-4-6","chat:claude-opus-4-7","chat:claude-opus-4-8","chat:claude-opus-5","chat:claude-opus-5-5","chat:claude-sonnet-4-5","chat:claude-sonnet-4-6","chat:claude-sonnet-5","chat:claude-sonnet-5-5","chat:qwen3.5-plus","chat:qwen3.6-plus","chat:qwen3.8-flash"],"overrides":{}},"google-generative-ai":{"defaults":{},"known":["chat:gemini-3.5-flash","chat:gemini-3.5-flash-lite","chat:gemini-3.6-flash","chat:gemini-3.7-flash","chat:gemini-3.8-flash","chat:gemini-4-argon","chat:gemini-4-carbon","chat:gemini-4-hydrogen","chat:gemini-4-neon"],"overrides":{}},"openai-completions":{"defaults":{"maxTokensField":"max_tokens","requiresReasoningContentOnAssistantMessages":true,"supportsLongCacheRetention":false,"supportsMidConvoSystemMessages":true,"supportsMidConvoToolAdditions":true,"supportsStore":false,"supportsStrictMode":true},"known":["chat:beam-free","chat:big-pickle","chat:deepseek-v4-pro","chat:deepseek-v4.1-flash","chat:deepseek-v4.1-flash-free","chat:flint-40b-free","chat:glm-5.3","chat:glm-5.3-flash","chat:hy4-flash-free","chat:iceman-free","chat:kimi-k2.7-code","chat:kimi-k3","chat:kimi-k3.1-pro","chat:mimo-v2.6-flash-free","chat:minimax-m2.5","chat:minimax-m2.7","chat:minimax-m3","chat:mistral-large-4","chat:nemotron-3.5-lightning-free","chat:nemotron-3.5-super-vl-free","chat:qwen3.8-max","chat:tidepool-alpha-free"],"overrides":{}},"openai-responses":{"defaults":{"sessionAffinityFormat":"openai-nosession","supportsAdditionalTools":true,"supportsMidConvoSystemMessages":true,"supportsOpenAIGrammarTools":true,"supportsReasoningEffort":false},"known":["chat:gpt-5","chat:gpt-5-codex","chat:gpt-5-nano","chat:gpt-5.1","chat:gpt-5.1-codex","chat:gpt-5.1-codex-max","chat:gpt-5.1-codex-mini","chat:gpt-5.2","chat:gpt-5.2-codex","chat:gpt-5.3-codex","chat:gpt-5.4","chat:gpt-5.4-mini","chat:gpt-5.4-nano","chat:gpt-5.4-pro","chat:gpt-5.5","chat:gpt-5.5-pro","chat:gpt-5.6-luna","chat:gpt-5.6-sol","chat:gpt-5.6-terra","chat:gpt-6-astra","chat:gpt-6-luna","chat:gpt-6-sol","chat:gpt-6.1-sol","chat:gpt-6.2-astra","chat:gpt-6.2-sol","chat:grok-4.5","chat:grok-4.6","chat:grok-4.7","chat:grok-build-0.1","chat:muse-ember-1.0","chat:muse-spark-1.2","chat:muse-spark-1.3","chat:muse-wonder-1.0"],"overrides":{}},"typesafe-system-one":{"defaults":{},"known":["classifier:jev-1.13","classifier:jev-1.13-free"],"overrides":{}}},"opencode-go":{"anthropic-messages":{"defaults":{"allowEmptySignature":true,"forceAdaptiveThinking":true,"supportsMidConvoEffort":true,"supportsTemperature":false},"known":["chat:claude-haiku-5-5","chat:minimax-m3","chat:qwen3.7-plus","chat:qwen3.8-flash","chat:qwen3.8-max","chat:qwen4-max"],"overrides":{}},"google-generative-ai":{"defaults":{},"known":["chat:gemini-4-argon"],"overrides":{}},"openai-completions":{"defaults":{"maxTokensField":"max_tokens","requiresReasoningContentOnAssistantMessages":true,"supportsMidConvoSystemMessages":true,"supportsMidConvoToolAdditions":true,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"deepseek"},"known":["chat:beam-free","chat:deepseek-v4-pro","chat:deepseek-v4.1-flash","chat:glm-5.3","chat:glm-5.3-flash","chat:hungerg-free","chat:hy3","chat:hy4","chat:hy4-flash-free","chat:hy4-preview","chat:iceman-contributor-free","chat:kimi-k2.7-code","chat:kimi-k3","chat:kimi-k3.1-pro","chat:longcat-2.5","chat:mimo-v2.6-flash","chat:mimo-v2.6-pro","chat:minimax-m3.1-flash","chat:step-5-preview"],"overrides":{}},"openai-responses":{"defaults":{"sessionAffinityFormat":"openai-nosession","supportsAdditionalTools":true,"supportsMidConvoSystemMessages":true},"known":["chat:gpt-5.6-luna","chat:gpt-6-luna","chat:grok-4.7","chat:muse-spark-1.2-contributor","chat:muse-spark-1.3-contributor"],"overrides":{}}},"openrouter":{"anthropic-messages":{"defaults":{"forceAdaptiveThinking":true,"supportsMidConvoEffort":true,"supportsTemperature":false},"known":["chat:anthropic/claude-fable-5","chat:anthropic/claude-fable-5.1","chat:anthropic/claude-fable-5.2","chat:anthropic/claude-haiku-4.5","chat:anthropic/claude-haiku-5.5","chat:anthropic/claude-opus-4.1","chat:anthropic/claude-opus-4.5","chat:anthropic/claude-opus-4.6","chat:anthropic/claude-opus-4.7","chat:anthropic/claude-opus-4.8","chat:anthropic/claude-opus-5","chat:anthropic/claude-opus-5.5","chat:anthropic/claude-sonnet-4.5","chat:anthropic/claude-sonnet-4.6","chat:anthropic/claude-sonnet-5","chat:anthropic/claude-sonnet-5.5","chat:~anthropic/claude-fable-latest","chat:~anthropic/claude-haiku-latest","chat:~anthropic/claude-opus-latest","chat:~anthropic/claude-sonnet-latest"],"overrides":{}},"openai-completions":{"defaults":{"cacheControlFormat":"anthropic","requiresReasoningContentOnAssistantMessages":true,"sendSessionAffinityHeaders":true,"supportsMidConvoSystemMessages":true,"supportsStrictMode":true,"thinkingFormat":"openrouter"},"known":["chat:aion-labs/aion-2.0","chat:aion-labs/aion-3.0","chat:aion-labs/aion-3.0-mini","chat:aion-labs/aion-3.5","chat:aion-labs/aion-3.5-mini","chat:amazon/nova-2-lite-v1","chat:amazon/nova-lite-v1","chat:amazon/nova-micro-v1","chat:amazon/nova-premier-v1","chat:amazon/nova-pro-v1","chat:anthropic/claude-fable-5.1:batch","chat:anthropic/claude-fable-5.2:batch","chat:anthropic/claude-fable-5:batch","chat:anthropic/claude-haiku-4.5:batch","chat:anthropic/claude-haiku-5.5:batch","chat:anthropic/claude-opus-4.1:batch","chat:anthropic/claude-opus-4.5:batch","chat:anthropic/claude-opus-4.6:batch","chat:anthropic/claude-opus-4.7:batch","chat:anthropic/claude-opus-4.8:batch","chat:anthropic/claude-opus-5.5:batch","chat:anthropic/claude-opus-5:batch","chat:anthropic/claude-sonnet-4.5:batch","chat:anthropic/claude-sonnet-4.6:batch","chat:anthropic/claude-sonnet-5.5:batch","chat:anthropic/claude-sonnet-5:batch","chat:auto","chat:baidu/ernie-5.5-flash-preview:free","chat:baidu/ernie-light-dt-1.0-intl","chat:bytedance-seed/seed-2-1-turbo","chat:bytedance-seed/seed-2.0-lite","chat:bytedance-seed/seed-2.0-mini","chat:cohere/command-a","chat:cohere/command-a-plus","chat:cohere/command-r-08-2024","chat:cohere/command-r-plus-08-2024","chat:cohere/command-r7b-12-2024","chat:deepseek/deepseek-chat","chat:deepseek/deepseek-chat-v3-0324","chat:deepseek/deepseek-chat-v3.1","chat:deepseek/deepseek-r1-0528","chat:deepseek/deepseek-v3.1-terminus","chat:deepseek/deepseek-v3.2","chat:deepseek/deepseek-v3.2-exp","chat:deepseek/deepseek-v4-flash","chat:deepseek/deepseek-v4-flash-0731","chat:deepseek/deepseek-v4-flash-0731:batch","chat:deepseek/deepseek-v4-flash-vision-exp","chat:deepseek/deepseek-v4-pro","chat:deepseek/deepseek-v4-pro-0813","chat:deepseek/deepseek-v4.1-flash","chat:deepseek/deepseek-v4.1-flash-1017","chat:deepseek/deepseek-v4.1-flash-1017:batch","chat:deepseek/deepseek-v4.1-flash:batch","chat:elorian/glimpse","chat:fireworks/ember-1","chat:google/gemini-2.5-flash","chat:google/gemini-2.5-flash-lite","chat:google/gemini-2.5-pro","chat:google/gemini-2.5-pro-preview","chat:google/gemini-3-flash-preview","chat:google/gemini-3-flash-preview:batch","chat:google/gemini-3-pro-image","chat:google/gemini-3.1-flash-lite","chat:google/gemini-3.1-flash-lite-preview","chat:google/gemini-3.1-flash-lite:batch","chat:google/gemini-3.1-pro-preview","chat:google/gemini-3.1-pro-preview-customtools","chat:google/gemini-3.1-pro-preview:batch","chat:google/gemini-3.5-flash","chat:google/gemini-3.5-flash-lite","chat:google/gemini-3.5-flash-lite:batch","chat:google/gemini-3.5-flash:batch","chat:google/gemini-3.6-flash","chat:google/gemini-3.6-flash:batch","chat:google/gemini-3.7-flash","chat:google/gemini-3.7-flash:batch","chat:google/gemini-3.8-flash","chat:google/gemini-3.8-flash:batch","chat:google/gemini-4-argon","chat:google/gemini-4-argon:batch","chat:google/gemini-4-carbon","chat:google/gemini-4-carbon:batch","chat:google/gemini-4-hydrogen","chat:google/gemini-4-hydrogen:batch","chat:google/gemini-4-neon","chat:google/gemini-4-neon:batch","chat:google/gemini-nano-banana-2.1","chat:google/gemma-3-12b-it","chat:google/gemma-3-27b-it","chat:google/gemma-4-26b-a4b-it","chat:google/gemma-4-26b-a4b-it:free","chat:google/gemma-4-31b-it","chat:google/gemma-4-31b-it:free","chat:ibm-granite/granite-4.2-8b","chat:inclusionai/ling-3.0-flash","chat:inclusionai/ling-3.0-flash-vl","chat:inclusionai/ling-3.0-tiny","chat:inclusionai/ling-3.1-flash","chat:inclusionai/ling-3.2-flash:free","chat:kt/midm-k-3.0-pro","chat:liquid/lfm-2.5-24b-a2b","chat:liquid/lfm-3-1.7b","chat:liquid/lfm-3-1.7b:free","chat:meta-llama/llama-3.1-70b-instruct","chat:meta-llama/llama-3.1-8b-instruct","chat:meta-llama/llama-3.3-70b-instruct","chat:meta-llama/llama-4-maverick","chat:meta-llama/llama-4-scout","chat:meta/muse-ember","chat:meta/muse-glimmer-30b","chat:meta/muse-glimmer-30b:batch","chat:meta/muse-spark-1.1","chat:meta/muse-spark-1.2","chat:meta/muse-spark-1.2-contributor","chat:meta/muse-spark-1.3","chat:meta/muse-spark-1.3-contributor","chat:meta/muse-spark-open","chat:meta/muse-wonder","chat:minimax/minimax-m2.5","chat:minimax/minimax-m2.7","chat:minimax/minimax-m3","chat:minimax/minimax-m3.1-flash","chat:minimax/minimax-m3:batch","chat:mistralai/codestral-2508","chat:mistralai/devstral-2512","chat:mistralai/ministral-14b-2512","chat:mistralai/ministral-3b-2512","chat:mistralai/ministral-8b-2512","chat:mistralai/mistral-large","chat:mistralai/mistral-large-2407","chat:mistralai/mistral-large-2512","chat:mistralai/mistral-large-4-0","chat:mistralai/mistral-medium-3-5","chat:mistralai/mistral-medium-3-5:batch","chat:mistralai/mistral-nemo","chat:mistralai/mistral-saba","chat:mistralai/mistral-small-2603","chat:mistralai/mistral-small-3.1-24b-instruct","chat:mistralai/mistral-small-3.2-24b-instruct","chat:mistralai/mixtral-8x22b-instruct","chat:mistralai/voxtral-small-24b-2507","chat:moonshotai/kimi-k2.5","chat:moonshotai/kimi-k2.6","chat:moonshotai/kimi-k2.7-code","chat:moonshotai/kimi-k3","chat:moonshotai/kimi-k3.1-pro","chat:moonshotai/kimi-k3.1-pro:batch","chat:moonshotai/kimi-k3:batch","chat:motif-technologies/motif-3","chat:nex-agi/nex-n2.5-pro","chat:nex-agi/nex-n2.6","chat:nvidia/nemotron-3-nano-30b-a3b","chat:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free","chat:nvidia/nemotron-3-super-120b-a12b","chat:nvidia/nemotron-3-ultra-550b-a55b","chat:nvidia/nemotron-3-ultra-550b-a55b:free","chat:nvidia/nemotron-3.5-lightning","chat:nvidia/nemotron-3.5-lightning:free","chat:nvidia/nemotron-3.5-super-vl","chat:nvidia/nemotron-3.5-super-vl:free","chat:openai/gpt-3.5-turbo-0613","chat:openai/gpt-3.5-turbo-16k","chat:openai/gpt-4","chat:openai/gpt-4-turbo:batch","chat:openai/gpt-4.1","chat:openai/gpt-4.1-mini","chat:openai/gpt-4.1-mini:batch","chat:openai/gpt-4.1-nano","chat:openai/gpt-4.1-nano:batch","chat:openai/gpt-4.1:batch","chat:openai/gpt-4o","chat:openai/gpt-4o-2024-05-13","chat:openai/gpt-4o-2024-08-06","chat:openai/gpt-4o-2024-11-20","chat:openai/gpt-4o-mini","chat:openai/gpt-4o-mini-2024-07-18","chat:openai/gpt-4o-mini:batch","chat:openai/gpt-4o:batch","chat:openai/gpt-5","chat:openai/gpt-5-mini","chat:openai/gpt-5-mini:batch","chat:openai/gpt-5-nano","chat:openai/gpt-5-nano:batch","chat:openai/gpt-5-pro","chat:openai/gpt-5-pro:batch","chat:openai/gpt-5.1","chat:openai/gpt-5.1-codex","chat:openai/gpt-5.1-codex-max","chat:openai/gpt-5.1-codex-mini","chat:openai/gpt-5.1:batch","chat:openai/gpt-5.2","chat:openai/gpt-5.2-chat","chat:openai/gpt-5.2-codex","chat:openai/gpt-5.2-pro","chat:openai/gpt-5.2-pro:batch","chat:openai/gpt-5.2:batch","chat:openai/gpt-5.3-codex","chat:openai/gpt-5.4","chat:openai/gpt-5.4-mini","chat:openai/gpt-5.4-mini:batch","chat:openai/gpt-5.4-nano","chat:openai/gpt-5.4-nano:batch","chat:openai/gpt-5.4-pro","chat:openai/gpt-5.4-pro:batch","chat:openai/gpt-5.4:batch","chat:openai/gpt-5.5","chat:openai/gpt-5.5-pro","chat:openai/gpt-5.5-pro:batch","chat:openai/gpt-5.5:batch","chat:openai/gpt-5.6-luna","chat:openai/gpt-5.6-luna-pro","chat:openai/gpt-5.6-luna-pro:batch","chat:openai/gpt-5.6-luna:batch","chat:openai/gpt-5.6-sol","chat:openai/gpt-5.6-sol-pro","chat:openai/gpt-5.6-sol-pro:batch","chat:openai/gpt-5.6-sol:batch","chat:openai/gpt-5.6-terra","chat:openai/gpt-5.6-terra-pro","chat:openai/gpt-5.6-terra-pro:batch","chat:openai/gpt-5.6-terra:batch","chat:openai/gpt-5:batch","chat:openai/gpt-6-astra","chat:openai/gpt-6-astra-pro","chat:openai/gpt-6-astra-pro:batch","chat:openai/gpt-6-astra:batch","chat:openai/gpt-6-luna","chat:openai/gpt-6-luna-pro","chat:openai/gpt-6-luna-pro:batch","chat:openai/gpt-6-luna:batch","chat:openai/gpt-6-sol","chat:openai/gpt-6-sol-pro","chat:openai/gpt-6-sol-pro:batch","chat:openai/gpt-6-sol:batch","chat:openai/gpt-6.1-sol","chat:openai/gpt-6.1-sol-pro","chat:openai/gpt-6.1-sol-pro:batch","chat:openai/gpt-6.1-sol:batch","chat:openai/gpt-6.1-terra","chat:openai/gpt-6.1-terra-pro","chat:openai/gpt-6.1-terra-pro:batch","chat:openai/gpt-6.1-terra:batch","chat:openai/gpt-6.2-astra","chat:openai/gpt-6.2-astra-pro","chat:openai/gpt-6.2-astra-pro:batch","chat:openai/gpt-6.2-astra:batch","chat:openai/gpt-6.2-sol","chat:openai/gpt-6.2-sol-pro","chat:openai/gpt-6.2-sol-pro:batch","chat:openai/gpt-6.2-sol:batch","chat:openai/gpt-audio","chat:openai/gpt-audio-mini","chat:openai/gpt-chat-latest","chat:openai/gpt-oss-120b","chat:openai/gpt-oss-120b:batch","chat:openai/gpt-oss-20b","chat:openai/gpt-oss-20b:batch","chat:openai/gpt-oss-safeguard-20b","chat:openai/o3","chat:openai/o3-mini:batch","chat:openai/o3-pro","chat:openai/o3:batch","chat:openai/o4-mini:batch","chat:openrouter/auto","chat:openrouter/auto-beta","chat:openrouter/auto-code","chat:openrouter/free","chat:openrouter/fusion","chat:openrouter/pareto-code","chat:particle-ai/particle-1","chat:particle-ai/particle-1:free","chat:perceptron/perceptron-mk1.5","chat:prism-ml/ternary-bonsai-2-27b","chat:prism-ml/ternary-bonsai-2-9b","chat:qwen/qwen-2.5-72b-instruct","chat:qwen/qwen-plus","chat:qwen/qwen3-14b","chat:qwen/qwen3-235b-a22b-2507","chat:qwen/qwen3-235b-a22b-thinking-2507","chat:qwen/qwen3-30b-a3b","chat:qwen/qwen3-30b-a3b-instruct-2507","chat:qwen/qwen3-32b","chat:qwen/qwen3-coder","chat:qwen/qwen3-coder-30b-a3b-instruct","chat:qwen/qwen3-coder-flash","chat:qwen/qwen3-coder-next","chat:qwen/qwen3-next-80b-a3b-instruct","chat:qwen/qwen3-vl-235b-a22b-instruct","chat:qwen/qwen3-vl-30b-a3b-instruct","chat:qwen/qwen3-vl-8b-instruct","chat:qwen/qwen3.5-122b-a10b","chat:qwen/qwen3.5-27b","chat:qwen/qwen3.5-35b-a3b","chat:qwen/qwen3.5-397b-a17b","chat:qwen/qwen3.5-9b","chat:qwen/qwen3.5-flash-02-23","chat:qwen/qwen3.5-plus-02-15","chat:qwen/qwen3.5-plus-20260420","chat:qwen/qwen3.6-27b","chat:qwen/qwen3.6-35b-a3b","chat:qwen/qwen3.6-flash","chat:qwen/qwen3.6-plus","chat:qwen/qwen3.7-flash","chat:qwen/qwen3.7-max","chat:qwen/qwen3.7-plus","chat:qwen/qwen3.7-plus:batch","chat:qwen/qwen3.8-2.4t-a95b","chat:qwen/qwen3.8-27b","chat:qwen/qwen3.8-27b:batch","chat:qwen/qwen3.8-flash","chat:qwen/qwen3.8-max-0902","chat:qwen/qwen3.8-max-0902:batch","chat:qwen/qwen3.8-max-prime","chat:qwen/qwen3.8-omni-flash","chat:qwen/qwen4-max","chat:radixark/daisyrose-27b","chat:recursive/flint-v1.0:free","chat:reflection/beam-1.0-501b-a23b","chat:rekaai/reka-edge","chat:relace/relace-search","chat:ricursiveai/ripple-65b-preview","chat:sakana/fugu-max","chat:sakana/fugu-ultra","chat:sakana/fugu-ultra-v2","chat:sakana/sakana-namazu","chat:stepfun/step-3.7-flash","chat:stepfun/step-5-preview","chat:tencent/hy3","chat:tencent/hy4","chat:tencent/hy4-flash","chat:tencent/hy4-preview","chat:thinkingmachines/inkling","chat:thinkingmachines/inkling-2-mini","chat:thinkingmachines/inkling-2-small","chat:thinkingmachines/inkling-small","chat:thinkingmachines/inkling-small:batch","chat:typesafe/jev-router","chat:unbiased/pareto-26.10","chat:unbiased/pareto-26.10-preview","chat:unbiased/pareto-26.9","chat:upstage/solar-mini-4-5","chat:upstage/solar-mini4","chat:upstage/solar-pro-4-contributor","chat:upstage/solar-pro4","chat:x-ai/grok-4.20","chat:x-ai/grok-4.3","chat:x-ai/grok-4.3:batch","chat:x-ai/grok-4.5","chat:x-ai/grok-4.6","chat:x-ai/grok-4.6:batch","chat:x-ai/grok-4.7","chat:x-ai/grok-4.7:batch","chat:xiaomi/mimo-v2.6-flash","chat:xiaomi/mimo-v2.6-flash-mopd","chat:xiaomi/mimo-v2.6-pro","chat:xiaomi/mimo-v2.6-pro-ultraspeed","chat:z-ai/glm-4.5","chat:z-ai/glm-4.5-air","chat:z-ai/glm-4.5v","chat:z-ai/glm-4.6","chat:z-ai/glm-4.6v","chat:z-ai/glm-4.7","chat:z-ai/glm-4.7-flash","chat:z-ai/glm-5","chat:z-ai/glm-5-turbo","chat:z-ai/glm-5.1","chat:z-ai/glm-5.2","chat:z-ai/glm-5.2:batch","chat:z-ai/glm-5.3","chat:z-ai/glm-5.3-flash","chat:z-ai/glm-5.3-flash:batch","chat:z-ai/glm-5.3-flashx","chat:z-ai/glm-5.3-flashx-legal","chat:z-ai/glm-5.3-prime","chat:z-ai/glm-5.3:batch","chat:z-ai/glm-5v-turbo","chat:~deepseek/deepseek-flash-latest","chat:~deepseek/deepseek-pro-latest","chat:~deepseek/deepseek-v4-flash-latest","chat:~google/gemini-flash-latest","chat:~google/gemini-pro-latest","chat:~moonshotai/kimi-latest","chat:~openai/gpt-astra-latest","chat:~openai/gpt-luna-latest","chat:~openai/gpt-mini-latest","chat:~openai/gpt-sol-latest","chat:~openai/gpt-terra-latest","chat:~unbiased/pareto-latest","chat:~x-ai/grok-latest","chat:~z-ai/glm-flash-latest","chat:~z-ai/glm-latest"],"overrides":{}},"openrouter-images":{"defaults":{},"known":["image:black-forest-labs/flux-3-image","image:black-forest-labs/flux-3-image-klein","image:black-forest-labs/flux.2-flex","image:black-forest-labs/flux.2-klein-4b","image:black-forest-labs/flux.2-max","image:black-forest-labs/flux.2-pro","image:bytedance-seed/seedream-4.5","image:bytedance-seed/seedream-5-0-flash","image:bytedance-seed/seedream-5-0-lite","image:bytedance-seed/seedream-5-0-pro","image:bytedance-seed/seedream-5-5","image:google/gemini-2.5-flash-image","image:google/gemini-3-pro-image","image:google/gemini-3-pro-image-preview","image:google/gemini-3.1-flash-image","image:google/gemini-3.1-flash-image-preview","image:google/gemini-3.1-flash-lite-image","image:google/gemini-nano-banana-2.1","image:krea/k3-edit","image:krea/krea-2-large","image:krea/krea-2-medium","image:krea/krea-2-medium-turbo","image:meta/muse-image","image:microsoft/mai-image-2.5","image:microsoft/mai-image-2.5-pro","image:microsoft/mai-image-2.6","image:microsoft/mai-image-2.6-flash","image:microsoft/mai-image-2.7","image:microsoft/mai-image-2.7-flash","image:minimax/minimax-h3-image","image:minimax/minimax-h3-image-highspeed","image:openai/gpt-5-image","image:openai/gpt-5-image-mini","image:openai/gpt-5.4-image-2","image:openai/gpt-image-1","image:openai/gpt-image-1-mini","image:openai/gpt-image-2","image:openai/gpt-image-2.5-flare","image:openai/gpt-image-2.5-sunburst","image:openai/gpt-image-2.6-flare","image:openai/gpt-image-2.6-sunburst","image:openrouter/auto","image:openrouter/auto-beta","image:openrouter/auto-code","image:qwen/qwen-image-2.1-pro","image:qwen/qwen-image-2.1-turbo","image:qwen/qwen-image-3","image:qwen/qwen-image-3-pro","image:recraft/recraft-v3","image:recraft/recraft-v4","image:recraft/recraft-v4-pro","image:recraft/recraft-v4-pro-vector","image:recraft/recraft-v4-styles","image:recraft/recraft-v4-styles-pro","image:recraft/recraft-v4-styles-pro-vector","image:recraft/recraft-v4-styles-vector","image:recraft/recraft-v4-vector","image:recraft/recraft-v4.1","image:recraft/recraft-v4.1-flash","image:recraft/recraft-v4.1-flash-v2","image:recraft/recraft-v4.1-flash-v2:free","image:recraft/recraft-v4.1-pro","image:recraft/recraft-v4.1-pro-vector","image:recraft/recraft-v4.1-utility","image:recraft/recraft-v4.1-utility-pro","image:recraft/recraft-v4.1-vector","image:sourceful/riverflow-v2-fast","image:sourceful/riverflow-v2-pro","image:sourceful/riverflow-v2.5-fast","image:sourceful/riverflow-v2.5-pro","image:sourceful/riverflow-v2.6-pro","image:tencent/hy-image-v3.5-preview","image:tencent/hy-world-2.1-panorama","image:x-ai/grok-imagine-image-2.0"],"overrides":{}},"typesafe-system-one":{"defaults":{"imageInput":"state-image-urls","sendImageOptInHeader":false},"known":["classifier:baseten/bison-1","classifier:baseten/elephant-1","classifier:baseten/groundhog-1","classifier:baseten/joey-1","classifier:baseten/mammoth-1","classifier:cloudflare/clairic","classifier:cloudflare/clef","classifier:cloudflare/clef-flash","classifier:cloudflare/clef-omni","classifier:google/gemini-decision-1","classifier:heygen/heygen-decision-1","classifier:heygen/heygen-decision-1-turbo","classifier:jaredpalmer/kev-4b","classifier:liquid/d1-ultra","classifier:liquid/d1.2","classifier:liquid/d1.2-ultra","classifier:microsoft/microsoft-decision-1","classifier:microsoft/microsoft-decision-1.1","classifier:morph/reflex","classifier:nace-ai/drex-max","classifier:nace-ai/drex-max-finance","classifier:nace-ai/drex-v1.5","classifier:nace-ai/drex-v2.0","classifier:openai/gpt-6-luna-decisions","classifier:parallel/decisions-fast","classifier:perplexity/pplx-decider-flash-v1.2","classifier:perplexity/pplx-decider-flash-v1.3:free","classifier:perplexity/pplx-decider-v1.2","classifier:perplexity/pplx-decider-v1.3:free","classifier:respan/span-01","classifier:respan/span-01-lite","classifier:respan/span-01-lite:free","classifier:respan/span-02","classifier:scaledown/classify-1","classifier:togethercomputer/tev1-4b-experimental","classifier:typesafe/jev-1.13","classifier:typesafe/jev-1.14","classifier:upstage/solar-decide","classifier:upstage/solar-decide-flash","classifier:~liquid/d1-latest","classifier:~liquid/d1-ultra-latest","classifier:~perplexity/pplx-decider-flash-latest","classifier:~perplexity/pplx-decider-latest","classifier:~typesafe/jev-latest"],"overrides":{}}},"qwen-token-plan":{"openai-completions":{"defaults":{"supportsReasoningEffort":true,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"qwen"},"known":["chat:MiniMax-M2.5","chat:deepseek-v4-flash-0731","chat:deepseek-v4-pro","chat:deepseek-v4-pro-0813","chat:deepseek-v4.1-flash","chat:deepseek-v4.1-flash-1017","chat:glm-5","chat:glm-5.1","chat:glm-5.2","chat:glm-5.3","chat:kimi-k2.5","chat:kimi-k2.6","chat:kimi-k2.7-code","chat:qwen3.6-flash","chat:qwen3.6-plus","chat:qwen3.7-max","chat:qwen3.7-plus","chat:qwen3.8-flash","chat:qwen3.8-max","chat:qwen4-max","chat:qwen4-max-preview"],"overrides":{"chat:MiniMax-M2.5":{"supportsReasoningEffort":false},"chat:kimi-k2.5":{"supportsReasoningEffort":false},"chat:kimi-k2.6":{"supportsReasoningEffort":false},"chat:kimi-k2.7-code":{"supportsReasoningEffort":false},"chat:qwen3.6-flash":{"supportsReasoningEffort":false},"chat:qwen3.6-plus":{"supportsReasoningEffort":false},"chat:qwen3.7-max":{"supportsReasoningEffort":false},"chat:qwen3.7-plus":{"supportsReasoningEffort":false}}}},"qwen-token-plan-cn":{"openai-completions":{"defaults":{"supportsReasoningEffort":true,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"qwen"},"known":["chat:MiniMax-M2.5","chat:deepseek-v4-flash-0731","chat:deepseek-v4-pro","chat:deepseek-v4-pro-0813","chat:deepseek-v4.1-flash","chat:deepseek-v4.1-flash-1017","chat:glm-5","chat:glm-5.1","chat:glm-5.2","chat:glm-5.3","chat:kimi-k2.5","chat:kimi-k2.6","chat:kimi-k2.7-code","chat:qwen3.6-flash","chat:qwen3.6-plus","chat:qwen3.7-max","chat:qwen3.7-plus","chat:qwen3.8-flash","chat:qwen3.8-max","chat:qwen4-max","chat:qwen4-max-preview"],"overrides":{"chat:MiniMax-M2.5":{"supportsReasoningEffort":false},"chat:kimi-k2.5":{"supportsReasoningEffort":false},"chat:kimi-k2.6":{"supportsReasoningEffort":false},"chat:kimi-k2.7-code":{"supportsReasoningEffort":false},"chat:qwen3.6-flash":{"supportsReasoningEffort":false},"chat:qwen3.6-plus":{"supportsReasoningEffort":false},"chat:qwen3.7-max":{"supportsReasoningEffort":false},"chat:qwen3.7-plus":{"supportsReasoningEffort":false}}}},"qwen-token-plan-individual":{"openai-completions":{"defaults":{"supportsReasoningEffort":true,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"qwen"},"known":["chat:deepseek-v4-flash-0731","chat:deepseek-v4-pro","chat:deepseek-v4-pro-0813","chat:deepseek-v4.1-flash","chat:deepseek-v4.1-flash-1017","chat:glm-5.2","chat:glm-5.3","chat:qwen3.6-flash","chat:qwen3.7-max","chat:qwen3.7-plus","chat:qwen3.8-flash","chat:qwen3.8-max","chat:qwen4-max-preview"],"overrides":{"chat:qwen3.6-flash":{"supportsReasoningEffort":false},"chat:qwen3.7-max":{"supportsReasoningEffort":false},"chat:qwen3.7-plus":{"supportsReasoningEffort":false}}}},"qwen-token-plan-individual-cn":{"openai-completions":{"defaults":{"supportsReasoningEffort":true,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"qwen"},"known":["chat:deepseek-v4-flash-0731","chat:deepseek-v4-pro","chat:deepseek-v4-pro-0813","chat:deepseek-v4.1-flash","chat:deepseek-v4.1-flash-1017","chat:glm-5.2","chat:glm-5.3","chat:qwen3.6-flash","chat:qwen3.7-max","chat:qwen3.7-plus","chat:qwen3.8-flash","chat:qwen3.8-max","chat:qwen4-max-preview"],"overrides":{"chat:qwen3.6-flash":{"supportsReasoningEffort":false},"chat:qwen3.7-max":{"supportsReasoningEffort":false},"chat:qwen3.7-plus":{"supportsReasoningEffort":false}}}},"radius":{"pi-messages":{"defaults":{},"known":["chat:balanced","chat:cheap","chat:claude-fable-5","chat:claude-fable-5-1","chat:claude-fable-5-2","chat:claude-haiku-4-5","chat:claude-haiku-5-5","chat:claude-opus-4-5","chat:claude-opus-4-8","chat:claude-opus-5","chat:claude-opus-5-5","chat:claude-sonnet-4-5","chat:claude-sonnet-5","chat:claude-sonnet-5-5","chat:deepseek-v4.1-flash","chat:gemini-3.8-flash","chat:gemini-4-argon","chat:gemini-4-hydrogen","chat:gemini-4-neon","chat:glm-5.3","chat:glm-5.3-flash","chat:gpt-5.6-luna","chat:gpt-5.6-sol","chat:gpt-5.6-terra","chat:gpt-6-astra","chat:gpt-6-luna","chat:gpt-6-sol","chat:gpt-6.1-sol","chat:gpt-6.1-terra","chat:gpt-6.2-astra","chat:gpt-6.2-sol","chat:grok-4.7","chat:kimi-k3","chat:kimi-k3.1-pro","chat:minimax-m3","chat:minimax-m3.1-flash","chat:mistral-large-4","chat:precise","chat:recursive/flint"],"overrides":{}}},"together":{"openai-completions":{"defaults":{"maxTokensField":"max_tokens","supportsLongCacheRetention":false,"supportsReasoningEffort":false,"supportsStore":false,"supportsStrictMode":false,"thinkingFormat":"together"},"known":["chat:MiniMaxAI/MiniMax-M3.1-Flash","chat:Prism-ML/Ternary-Bonsai-27B","chat:Qwen/Qwen3.5-9B","chat:Qwen/Qwen3.6-Plus","chat:Qwen/Qwen3.7-Max","chat:Qwen/Qwen3.7-Plus","chat:Qwen/Qwen3.8-Flash","chat:Qwen/Qwen4-Max","chat:deepseek-ai/DeepSeek-V4-Pro-0813","chat:deepseek-ai/DeepSeek-V4.1-Flash","chat:deepseek-ai/DeepSeek-V4.1-Flash-1017","chat:deepseek-ai/DeepSeek-V4.1-Flash-1017-fast","chat:elorian-labs/glimpse-1.0","chat:meta-models/Muse-Glimmer-30B","chat:meta-models/Muse-Spark-Open-816B-A42B","chat:moonshotai/Kimi-K3","chat:moonshotai/Kimi-K3.1-Pro","chat:nvidia/NVIDIA-Nemotron-3.5-Super-VL","chat:openai/gpt-oss-120b","chat:reflection/Beam-1.0-501B-A23B","chat:ricursive-ai/Ripple-65B-Preview","chat:tencent/Hy4","chat:thinkingmachines/Inkling-2-Small","chat:zai-org/GLM-5.2","chat:zai-org/GLM-5.3","chat:zai-org/GLM-5.3-Flash"],"overrides":{"chat:deepseek-ai/DeepSeek-V4-Pro-0813":{"supportsReasoningEffort":true},"chat:openai/gpt-oss-120b":{"supportsReasoningEffort":true,"thinkingFormat":"openai"}}}},"typesafe":{"typesafe-system-one":{"defaults":{"imageInput":"assets","sendImageOptInHeader":true},"known":["classifier:jev-latest"],"overrides":{}}},"vercel-ai-gateway":{"anthropic-messages":{"defaults":{"allowEmptySignature":true,"forceAdaptiveThinking":true,"supportsTemperature":false},"known":["chat:alibaba/qwen-3-14b","chat:alibaba/qwen-3-30b","chat:alibaba/qwen-3-32b","chat:alibaba/qwen3-coder-30b-a3b","chat:alibaba/qwen3-coder-next","chat:alibaba/qwen3-next-80b-a3b-instruct","chat:alibaba/qwen3-vl-instruct","chat:alibaba/qwen3.5-flash","chat:alibaba/qwen3.5-plus","chat:alibaba/qwen3.6-27b","chat:alibaba/qwen3.6-35b-a3b","chat:alibaba/qwen3.6-plus","chat:alibaba/qwen3.7-flash","chat:alibaba/qwen3.7-max","chat:alibaba/qwen3.7-plus","chat:alibaba/qwen3.8-2.4t-a95b","chat:alibaba/qwen3.8-27b","chat:alibaba/qwen3.8-flash","chat:alibaba/qwen3.8-max","chat:alibaba/qwen3.8-max-0902","chat:alibaba/qwen3.8-max-prime","chat:alibaba/qwen3.8-omni-flash","chat:alibaba/qwen4-max","chat:amazon/nova-2-lite","chat:amazon/nova-lite","chat:amazon/nova-micro","chat:amazon/nova-pro","chat:anthropic/claude-fable-5","chat:anthropic/claude-fable-5-batch","chat:anthropic/claude-fable-5.1","chat:anthropic/claude-fable-5.1-batch","chat:anthropic/claude-fable-5.2","chat:anthropic/claude-fable-5.2-batch","chat:anthropic/claude-fable-5.2-fast","chat:anthropic/claude-haiku-4.5","chat:anthropic/claude-haiku-4.5-batch","chat:anthropic/claude-haiku-5.5","chat:anthropic/claude-haiku-5.5-batch","chat:anthropic/claude-opus-4.5","chat:anthropic/claude-opus-4.5-batch","chat:anthropic/claude-opus-4.6","chat:anthropic/claude-opus-4.6-batch","chat:anthropic/claude-opus-4.7","chat:anthropic/claude-opus-4.7-batch","chat:anthropic/claude-opus-4.8","chat:anthropic/claude-opus-4.8-batch","chat:anthropic/claude-opus-4.8-fast","chat:anthropic/claude-opus-5","chat:anthropic/claude-opus-5-batch","chat:anthropic/claude-opus-5-fast","chat:anthropic/claude-opus-5.5","chat:anthropic/claude-opus-5.5-batch","chat:anthropic/claude-opus-5.5-fast","chat:anthropic/claude-sonnet-4.5","chat:anthropic/claude-sonnet-4.6","chat:anthropic/claude-sonnet-4.6-batch","chat:anthropic/claude-sonnet-5","chat:anthropic/claude-sonnet-5-batch","chat:anthropic/claude-sonnet-5.5","chat:anthropic/claude-sonnet-5.5-batch","chat:bytedance/seed-2.1-turbo","chat:callstack/apex","chat:cohere/command-a","chat:deepseek/deepseek-r1","chat:deepseek/deepseek-v3.1","chat:deepseek/deepseek-v3.2","chat:deepseek/deepseek-v3.2-thinking","chat:deepseek/deepseek-v4-flash","chat:deepseek/deepseek-v4-flash-0731","chat:deepseek/deepseek-v4-flash-vision-exp","chat:deepseek/deepseek-v4-pro","chat:deepseek/deepseek-v4-pro-0813","chat:deepseek/deepseek-v4.1-flash","chat:deepseek/deepseek-v4.1-flash-1017","chat:deepseek/deepseek-v4.1-flash-1017-fast","chat:deepseek/deepseek-v4.1-flash-1017-ultrafast","chat:deepseek/deepseek-v4.1-flash-fast","chat:fireworks/ember-1","chat:google/gemini-2.5-flash","chat:google/gemini-2.5-flash-batch","chat:google/gemini-2.5-flash-lite","chat:google/gemini-2.5-flash-lite-batch","chat:google/gemini-2.5-pro","chat:google/gemini-2.5-pro-batch","chat:google/gemini-3-flash","chat:google/gemini-3-flash-batch","chat:google/gemini-3.1-flash-lite","chat:google/gemini-3.1-flash-lite-batch","chat:google/gemini-3.1-pro-preview","chat:google/gemini-3.1-pro-preview-batch","chat:google/gemini-3.5-flash","chat:google/gemini-3.5-flash-lite","chat:google/gemini-3.5-flash-lite-batch","chat:google/gemini-3.6-flash","chat:google/gemini-3.6-flash-batch","chat:google/gemini-3.7-flash","chat:google/gemini-3.8-flash","chat:google/gemini-4-argon","chat:google/gemini-4-carbon","chat:google/gemini-4-hydrogen","chat:google/gemini-4-neon","chat:google/gemini-4-neon-fast","chat:google/gemma-4-26b-a4b-it","chat:google/gemma-4-31b-it","chat:humansand/ampersand-v0.1","chat:inception/mercury-3","chat:inclusionai/ling-3.0-flash","chat:inclusionai/ling-3.0-flash-fin","chat:inclusionai/ling-3.0-flash-sante","chat:inclusionai/ling-3.0-flash-vl","chat:inclusionai/ling-3.1-flash","chat:inclusionai/ling-3.1-flash-1019","chat:interfaze/interfaze-beta","chat:liquid/lfm2.5-24b-a2b","chat:meituan/longcat-2.5","chat:meta/llama-3.1-70b","chat:meta/llama-3.1-8b","chat:meta/llama-3.3-70b","chat:meta/llama-4-maverick","chat:meta/llama-4-scout","chat:meta/muse-ember","chat:meta/muse-glimmer-30b","chat:meta/muse-spark-1.1","chat:meta/muse-spark-1.2","chat:meta/muse-spark-1.2-contributor","chat:meta/muse-spark-1.3","chat:meta/muse-spark-1.3-contributor","chat:meta/muse-spark-open","chat:meta/muse-wonder-1.0","chat:minimax/minimax-m2.1","chat:minimax/minimax-m2.5","chat:minimax/minimax-m2.7","chat:minimax/minimax-m3","chat:minimax/minimax-m3.1-flash","chat:mistral/codestral","chat:mistral/ministral-14b","chat:mistral/ministral-3b","chat:mistral/ministral-8b","chat:mistral/mistral-large-3","chat:mistral/mistral-large-4","chat:mistral/mistral-medium-3.5","chat:mistral/mistral-nemo","chat:mistral/mistral-small","chat:mixedbread/toast-1","chat:moonshotai/kimi-k2","chat:moonshotai/kimi-k2.5","chat:moonshotai/kimi-k2.6","chat:moonshotai/kimi-k2.7-code","chat:moonshotai/kimi-k2.7-code-highspeed","chat:moonshotai/kimi-k3","chat:moonshotai/kimi-k3-fast","chat:moonshotai/kimi-k3.1-pro","chat:moonshotai/kimi-k3.1-pro-highspeed","chat:nvidia/nemotron-3-super-120b-a12b","chat:nvidia/nemotron-3-ultra-550b-a55b","chat:nvidia/nemotron-3.5-lightning","chat:nvidia/nemotron-3.5-lightning-free","chat:nvidia/nemotron-3.5-super-vl","chat:nvidia/nemotron-nano-12b-v2-vl","chat:nvidia/nemotron-nano-9b-v2","chat:openai/gpt-4.1","chat:openai/gpt-4.1-batch","chat:openai/gpt-4.1-fast","chat:openai/gpt-4.1-mini","chat:openai/gpt-4.1-mini-batch","chat:openai/gpt-4.1-mini-fast","chat:openai/gpt-4.1-nano","chat:openai/gpt-4o","chat:openai/gpt-4o-batch","chat:openai/gpt-4o-fast","chat:openai/gpt-4o-mini","chat:openai/gpt-4o-mini-batch","chat:openai/gpt-4o-mini-fast","chat:openai/gpt-5","chat:openai/gpt-5-batch","chat:openai/gpt-5-codex","chat:openai/gpt-5-fast","chat:openai/gpt-5-mini","chat:openai/gpt-5-mini-batch","chat:openai/gpt-5-mini-fast","chat:openai/gpt-5-nano","chat:openai/gpt-5-nano-batch","chat:openai/gpt-5-pro","chat:openai/gpt-5-pro-batch","chat:openai/gpt-5.1-codex","chat:openai/gpt-5.1-codex-max","chat:openai/gpt-5.1-codex-mini","chat:openai/gpt-5.1-thinking","chat:openai/gpt-5.1-thinking-fast","chat:openai/gpt-5.2","chat:openai/gpt-5.2-batch","chat:openai/gpt-5.2-codex","chat:openai/gpt-5.2-fast","chat:openai/gpt-5.2-pro","chat:openai/gpt-5.3-codex","chat:openai/gpt-5.3-codex-fast","chat:openai/gpt-5.4","chat:openai/gpt-5.4-batch","chat:openai/gpt-5.4-fast","chat:openai/gpt-5.4-mini","chat:openai/gpt-5.4-mini-batch","chat:openai/gpt-5.4-mini-fast","chat:openai/gpt-5.4-nano","chat:openai/gpt-5.4-nano-batch","chat:openai/gpt-5.4-pro","chat:openai/gpt-5.5","chat:openai/gpt-5.5-batch","chat:openai/gpt-5.5-fast","chat:openai/gpt-5.5-pro","chat:openai/gpt-5.5-pro-batch","chat:openai/gpt-5.6-luna","chat:openai/gpt-5.6-luna-batch","chat:openai/gpt-5.6-luna-fast","chat:openai/gpt-5.6-sol","chat:openai/gpt-5.6-sol-batch","chat:openai/gpt-5.6-sol-fast","chat:openai/gpt-5.6-terra","chat:openai/gpt-5.6-terra-batch","chat:openai/gpt-5.6-terra-fast","chat:openai/gpt-6-astra","chat:openai/gpt-6-astra-batch","chat:openai/gpt-6-astra-fast","chat:openai/gpt-6-luna","chat:openai/gpt-6-luna-batch","chat:openai/gpt-6-luna-fast","chat:openai/gpt-6-sol","chat:openai/gpt-6-sol-batch","chat:openai/gpt-6-sol-fast","chat:openai/gpt-6.1-sol","chat:openai/gpt-6.1-sol-batch","chat:openai/gpt-6.1-sol-fast","chat:openai/gpt-6.1-terra","chat:openai/gpt-6.1-terra-fast","chat:openai/gpt-6.2-astra","chat:openai/gpt-6.2-astra-fast","chat:openai/gpt-6.2-sol","chat:openai/gpt-6.2-sol-fast","chat:openai/gpt-oss-120b","chat:openai/gpt-oss-20b","chat:openai/gpt-oss-safeguard-120b","chat:openai/gpt-oss-safeguard-20b","chat:openai/o1","chat:openai/o3","chat:openai/o3-fast","chat:openai/o3-mini","chat:openai/o3-pro","chat:openai/o4-mini","chat:paperinstruments/ultramarine-1-flash","chat:particle/particle-1","chat:quiverai/arrow-2","chat:quiverai/arrow-2-telos","chat:recursive/flint-v1.0","chat:reflection/beam","chat:reflection/beam-free","chat:sakana/fugu-max","chat:sakana/fugu-ultra","chat:sakana/fugu-ultra-v2","chat:sakana/namazu","chat:spacexai/grok-4.20-multi-agent","chat:spacexai/grok-4.20-multi-agent-batch","chat:spacexai/grok-4.20-multi-agent-beta","chat:spacexai/grok-4.20-non-reasoning","chat:spacexai/grok-4.20-non-reasoning-batch","chat:spacexai/grok-4.20-non-reasoning-beta","chat:spacexai/grok-4.20-reasoning","chat:spacexai/grok-4.20-reasoning-batch","chat:spacexai/grok-4.20-reasoning-beta","chat:spacexai/grok-4.3","chat:spacexai/grok-4.3-batch","chat:spacexai/grok-4.5","chat:spacexai/grok-4.6","chat:spacexai/grok-4.7","chat:spacexai/grok-voice-3.0","chat:stealth/glyph-cluster","chat:stepfun/step-3.7-flash","chat:stepfun/step-5-preview","chat:tencent/hy3","chat:tencent/hy4","chat:tencent/hy4-flash","chat:tencent/hy4-preview","chat:thinkingmachines/inkling","chat:thinkingmachines/inkling-2-mini","chat:thinkingmachines/inkling-2-small","chat:thinkingmachines/inkling-small","chat:xiaomi/mimo-v2.6-flash","chat:xiaomi/mimo-v2.6-pro","chat:xiaomi/mimo-v2.6-pro-ultraspeed","chat:zai/glm-4.5","chat:zai/glm-4.5-air","chat:zai/glm-4.5v","chat:zai/glm-4.6","chat:zai/glm-4.7","chat:zai/glm-4.7-flash","chat:zai/glm-4.7-flashx","chat:zai/glm-5","chat:zai/glm-5-turbo","chat:zai/glm-5.1","chat:zai/glm-5.2","chat:zai/glm-5.2-fast","chat:zai/glm-5.3","chat:zai/glm-5.3-fast","chat:zai/glm-5.3-flash","chat:zai/glm-5.3-flashx","chat:zai/glm-5.3-flashx-legal","chat:zai/glm-5v-turbo"],"overrides":{}},"typesafe-system-one":{"defaults":{},"known":["classifier:baseten/bison-1","classifier:baseten/elephant-1","classifier:baseten/groundhog-1","classifier:baseten/joey-1","classifier:baseten/mammoth-1","classifier:convaiinnovations/laya","classifier:google/gemini-decision-1","classifier:heygen/heygen-decision-1","classifier:heygen/heygen-decision-1-turbo","classifier:liquid/d1.2","classifier:liquid/d1.2-ultra","classifier:microsoft/decision-1.1","classifier:microsoft/microsoft-decision-1","classifier:modaic/mo","classifier:nace-ai/drex-max-finance","classifier:nace-ai/drex-max-v1.1","classifier:openai/gpt-6-luna-decisions","classifier:parallel/parallel-decisions-fast","classifier:perplexity/pplx-decider-flash-v1.2","classifier:perplexity/pplx-decider-flash-v1.3","classifier:perplexity/pplx-decider-v1.2","classifier:perplexity/pplx-decider-v1.3","classifier:scaledown/scaledown-classify-1","classifier:typesafe-ai/jev","classifier:typesafe-ai/jev-1.13.0","classifier:typesafe-ai/jev-1.14.0"],"overrides":{}}},"xai":{"openai-responses":{"defaults":{"supportsLongCacheRetention":false},"known":["chat:grok-4.3","chat:grok-4.5","chat:grok-4.6","chat:grok-4.7"],"overrides":{}}},"xiaomi":{"openai-completions":{"defaults":{"requiresReasoningContentOnAssistantMessages":true,"supportsReasoningEffort":false,"supportsStrictMode":true,"thinkingFormat":"deepseek"},"known":["chat:mimo-v2.6-flash","chat:mimo-v2.6-pro","chat:mimo-v2.6-pro-ultraspeed"],"overrides":{}}},"xiaomi-token-plan-ams":{"openai-completions":{"defaults":{"requiresReasoningContentOnAssistantMessages":true,"supportsReasoningEffort":false,"supportsStrictMode":true,"thinkingFormat":"deepseek"},"known":["chat:mimo-v2.6-flash","chat:mimo-v2.6-pro"],"overrides":{}}},"xiaomi-token-plan-cn":{"openai-completions":{"defaults":{"requiresReasoningContentOnAssistantMessages":true,"supportsReasoningEffort":false,"supportsStrictMode":true,"thinkingFormat":"deepseek"},"known":["chat:mimo-v2.6-flash","chat:mimo-v2.6-pro"],"overrides":{}}},"xiaomi-token-plan-sgp":{"openai-completions":{"defaults":{"requiresReasoningContentOnAssistantMessages":true,"supportsReasoningEffort":false,"supportsStrictMode":true,"thinkingFormat":"deepseek"},"known":["chat:mimo-v2.6-flash","chat:mimo-v2.6-pro"],"overrides":{}}},"zai":{"openai-completions":{"defaults":{"maxTokensField":"max_tokens","supportsReasoningEffort":true,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"zai","zaiToolStream":true},"known":["chat:glm-4.7","chat:glm-5-turbo","chat:glm-5.2","chat:glm-5.2-highspeed","chat:glm-5.3","chat:glm-5.3-flash","chat:glm-5.3-highspeed","chat:glm-5.4"],"overrides":{"chat:glm-4.7":{"supportsReasoningEffort":false},"chat:glm-5-turbo":{"supportsReasoningEffort":false}}}},"zai-coding-cn":{"openai-completions":{"defaults":{"maxTokensField":"max_tokens","supportsReasoningEffort":true,"supportsStore":false,"supportsStrictMode":true,"thinkingFormat":"zai","zaiToolStream":true},"known":["chat:glm-4.6v","chat:glm-5.3","chat:glm-5.3-flash","chat:glm-5.3-highspeed","chat:glm-5.4"],"overrides":{"chat:glm-4.6v":{"supportsReasoningEffort":false}}}}},"schemaVersion":2,"source":"@earendil-works/pi-ai@1.6.1","stats":{"ambiguousHosts":3,"apis":14,"compat":1549,"hosts":40,"models":1851,"providers":43,"sourceVersion":"1.6.1"}};
function __piP1HostOf(baseUrl) {
  try { return String(new URL(String(baseUrl || ""), "http://local.invalid").hostname).toLowerCase(); }
  catch (e) { return String(baseUrl || "").split("/")[2].split(":")[0].toLowerCase(); }
}
function __piP1CompatFor(cfg, modelId) {
  const D = __PI_P1_COMPAT_EMBEDDED;
  if (!D || !cfg) return null;
  const pid = String(cfg.providerId || cfg.provider || "");
  const api = String(cfg.format || cfg.api || "");
  let chosen = null, source = "";
  if (pid && D.providers[pid]) {
    chosen = pid; source = "providerId";
  } else {
    const host = __piP1HostOf(cfg.baseUrl);
    if (host && D.hosts[host]) { chosen = D.hosts[host]; source = "baseUrl"; }
    else {
      const mid = String(modelId || (cfg.model && cfg.model.id) || cfg.model || "");
      for (const p of Object.keys(D.providers)) {
        for (const a of Object.keys(D.providers[p])) {
          if (D.providers[p][a].known.includes(mid)) { chosen = p; source = "modelId"; break; }
        }
        if (chosen) break;
      }
    }
  }
  if (!chosen) return null;
  const pv = D.providers[chosen];
  const apis = api && pv[api] ? [api] : Object.keys(pv);
  for (const a of apis) {
    const e = pv[a];
    if (!e) continue;
    const mid = String(modelId || (cfg.model && cfg.model.id) || cfg.model || "");
    const known = e.known.includes(mid);
    const override = known && e.overrides[mid] ? e.overrides[mid] : {};
    return { provider: chosen, api: a, source, known,
      compat: Object.assign({}, e.defaults || {}, override) };
  }
  return null;
}
function __piProviderCompat(cfg) {
  const hit = __piP1CompatFor(cfg);
  if (!hit) return { provider: "", api: "", source: "default", known: false, used: false,
    compat: { maxTokensField: "max_tokens", supportsStore: false,
      supportsDeveloperRole: false, supportsTemperature: true,
      supportsUsageInStreaming: false } };
  return Object.assign({ used: true }, hit);
}
function __piApplyProviderCompat(req, cfg, messages) {
  try {
    const api = String((cfg && (cfg.format || cfg.api)) || "").toLowerCase();
    if (!["openai-completions", "openai-responses", "anthropic-messages"].includes(api)) return req;
    if (!req || !req.body) return req;
    const hit = __piProviderCompat(cfg);
    if (!hit.used || !hit.known) return req;
    const c = hit.compat, b = Object.assign({}, req.body);
    const h = Object.assign({}, req.headers || {});
    const msgs = Array.isArray(messages) && messages.length ? messages : (b.messages || []);
    if (c.maxTokensField === "max_completion_tokens" && b.max_tokens != null) {
      b.max_completion_tokens = b.max_tokens; delete b.max_tokens;
    } else if (c.maxTokensField === "max_tokens" && b.max_completion_tokens != null) {
      b.max_tokens = b.max_completion_tokens; delete b.max_completion_tokens;
    }
    if (c.supportsStore === false) delete b.store;
    else if (c.supportsStore === true && b.store === undefined) b.store = false;
    if (api === "openai-completions" && c.supportsDeveloperRole !== true && Array.isArray(b.messages))
      b.messages = b.messages.map((m) => m && m.role === "developer" ? Object.assign({}, m, { role: "system" }) : m);
    if (c.supportsTemperature === false) delete b.temperature;
    if (c.requiresReasoningContentOnAssistantMessages === true && Array.isArray(b.messages))
      b.messages = b.messages.map((m) => m && m.role === "assistant" && m.reasoning_content === undefined
        ? Object.assign({}, m, { reasoning_content: "" }) : m);
    if (c.supportsStrictMode === false) {
      delete b.strict;
      if (Array.isArray(b.tools)) b.tools = b.tools.map((t) => {
        if (!t || !t.function) return t;
        const f = Object.assign({}, t.function); delete f.strict;
        return Object.assign({}, t, { function: f });
      });
    }
    if (c.supportsStrictTools === false && Array.isArray(b.tools))
      b.tools = b.tools.map((t) => {
        if (!t || !t.function) return t;
        const f = Object.assign({}, t.function); delete f.strict;
        return Object.assign({}, t, { function: f });
      });
    if (c.supportsUsageInStreaming === true && b.stream) b.stream_options = Object.assign({}, b.stream_options, { include_usage: true });
    if (c.thinkingFormat && c.thinkingFormat !== "disabled" && !b.thinking)
      b.thinking = { type: c.thinkingFormat };
    if (c.cacheControlFormat === "anthropic" && Array.isArray(b.messages) && b.messages.length) {
      const i = b.messages.length - 1;
      b.messages[i] = Object.assign({}, b.messages[i], { cache_control: { type: "ephemeral" } });
    }
    if (c.supportsCacheControlOnTools === true && Array.isArray(b.tools)) b.cache_control = { type: "ephemeral" };
    if (c.sendSessionAffinityHeaders === true && cfg.sessionId)
      h[c.sessionAffinityFormat === "openai" ? "OpenAI-Organization" : "X-Session-Affinity"] = String(cfg.sessionId);
    if (c.supportsLongCacheRetention === true && b.prompt_cache_key === undefined && cfg.sessionId)
      b.prompt_cache_key = String(cfg.sessionId);
    if (c.zaiToolStream === true) b.tool_stream = true;
    if (c.chatTemplateArgs && typeof c.chatTemplateArgs === "object")
      b.chat_template_args = Object.assign({}, c.chatTemplateArgs);
    return Object.assign({}, req, { headers: h, body: b });
  } catch (e) { return req; }
}
if (typeof window !== "undefined") {
  window.__piUsageP1 = window.__piUsageP1 || {};
  Object.assign(window.__piUsageP1, {
    toPi: __piUsageToPi, fromPi: __piUsageFromPi, combine: __piUsageCombine,
    group: __piUsageGroup, totals: __piUsageTotalsPi, entry: __piUsageEntry,
    cost: __piUsagePiCost,
  });
  window.__piProviderCompatP1 = __piProviderCompat;
  window.__piApplyProviderCompatP1 = __piApplyProviderCompat;
}
// __PI_P1_END: usage + provider compat

// ── v40: 会话预算护栏（token / USD）· MARK __piBudgetGuardV40 ──
// 预算判断只看已持久化的消息 usage（v39 口径），所以刷新/切会话后仍然成立。
function __piBudgetV40Num(v) { return Number.isFinite(v) && v > 0 ? v : 0; }
function __piBudgetV40Cfg() {
  let raw = null;
  try { raw = globalThis.__piBudget; } catch (_) {}
  if (!raw) { try { raw = globalThis.__piBudgetCfg; } catch (_) {} }
  if (!raw) { try { raw = globalThis.__piPrefsRead ? globalThis.__piPrefsRead() : null; } catch (_) {} }
  if (!raw || typeof raw !== "object") return { tokens: 0, usd: 0 };
  return {
    tokens: __piBudgetV40Num(raw.tokens != null ? raw.tokens : raw.budgetTokens),
    usd: __piBudgetV40Num(raw.usd != null ? raw.usd : raw.budgetUsd),
  };
}
function __piBudgetV40Price(model) {
  let t = null;
  try { t = (typeof window !== "undefined" && window.__piPricing) || null; } catch (_) {}
  const p = t && typeof t === "object" ? t[String(model || globalThis.__piActiveModel || "")] : null;
  if (!p || typeof p !== "object") return null;
  const n = __piBudgetV40Num;
  const input = n(p.input), output = n(p.output);
  const cacheRead = Number.isFinite(p.cacheRead) ? n(p.cacheRead) : input;
  if (!(input + output + cacheRead > 0)) return null;
  return { input, output, cacheRead };
}
// 返回 ok=false 时调用方必须终止本次请求；ok=true 时 maxTokens 可能被压缩到剩余额度。
function __piBudgetV40Guard(cfg, messages, inputTokens, maxTokens) {
  const b = __piBudgetV40Cfg(), tot = __piBudgetV41Merge(__piUsageTotals(messages || []), __piAccountV42Sid(cfg));
  const outMax = Math.max(1, Number(maxTokens) || 1);
  if (!b.tokens && !b.usd) return { ok: !0, maxTokens: outMax, used: tot.billed, usedCost: tot.cost, limit: 0, limitCost: 0 };
  // 预扣估算用「文本估算 + 模板/工具帧开销」，故意略保守：
  // 真实 prompt 往往比纯文本估算多 20~60 tok，低估会让单次输出把预算打穿。
  const est = Math.max(0, Math.ceil((Number(inputTokens) || 0) * 1.1) + 24);
  let cap = outMax, reasons = [], tokenOver = !1, costOver = !1;
  if (b.tokens) {
    const used = tot.billed, remaining = b.tokens - used;
    if (remaining <= est) {
      tokenOver = !0;
      reasons.push(`token 预算已用尽（已用 ${__piUsageFmt(used)} / 上限 ${__piUsageFmt(b.tokens)}，本次预计输入 ${__piUsageFmt(est)}）`);
    } else {
      cap = Math.min(cap, Math.max(1, Math.floor(remaining - est)));
    }
  }
  if (b.usd) {
    const usedCost = Math.max(0, Number(tot.cost) || 0), remainingCost = b.usd - usedCost;
    const price = __piBudgetV40Price(cfg && cfg.model);
    if (remainingCost <= 0) {
      costOver = !0;
      reasons.push(`费用预算已用尽（已用 $${usedCost.toFixed(4)} / 上限 $${b.usd.toFixed(4)}）`);
    } else if (price) {
      // 输入按非缓存价保守估算（缓存命中只会更便宜），避免低估后打穿预算。
      const inputCost = est * price.input / 1e6;
      if (remainingCost <= inputCost) {
        costOver = !0;
        reasons.push(`费用预算不足（已用 $${usedCost.toFixed(4)} / 上限 $${b.usd.toFixed(4)}，本次预计输入 $${inputCost.toFixed(4)}）`);
      } else if (price.output > 0) {
        cap = Math.min(cap, Math.max(1, Math.floor((remainingCost - inputCost) * 1e6 / price.output)));
      }
    }
  }
  if (reasons.length) {
    return {
      ok: !1, message: `预算护栏已拦截本次请求：${reasons.join("；")}。请在「设置 → 运行偏好」提高预算，或新建会话后重试；本次未向上游发送请求。`,
      used: tot.billed, usedCost: tot.cost, limit: b.tokens, limitCost: b.usd,
      maxTokens: cap, tokenOver, costOver,
    };
  }
  return { ok: !0, maxTokens: cap, capped: cap < outMax, used: tot.billed, usedCost: tot.cost, limit: b.tokens, limitCost: b.usd };
}
function __piBudgetV40Label(sess, sid) {
  const b = __piBudgetV40Cfg();
  if (!b.tokens && !b.usd) return null;
  const __m = __piBudgetV41Merge(sess, sid), s = sess || {}, used = __m.billed, cost = __m.cost;
  const parts = [];
  if (b.tokens) parts.push(`${__piUsageFmt(used)}/${__piUsageFmt(b.tokens)} tok`);
  if (b.usd) parts.push(`$${cost.toFixed(4)}/$${b.usd.toFixed(4)}`);
  const over = !!((b.tokens && used >= b.tokens) || (b.usd && cost >= b.usd));
  const lines = [];
  if (b.tokens) lines.push(`预算：token ${Math.round(used).toLocaleString()} / ${Math.round(b.tokens).toLocaleString()}（${Math.min(999, Math.round(used / b.tokens * 100))}%）`);
  if (b.usd) lines.push(`预算：费用 $${cost.toFixed(4)} / $${b.usd.toFixed(4)}${s.costKnown ? "" : "（部分请求未配置单价，仅统计已定价部分）"}`);
  return { text: ` · 预算 ${parts.join(" · ")}${over ? "（已用尽）" : ""}`, line: lines.join("\n"), over };
}
// ── v41: 会话预算账本（压缩/裁剪后不归零）· MARK __piBudgetLedgerV41 ──
// 注意：账本数据挂在 globalThis.__piBudgetV41Data，访问函数叫 __piBudgetV41Book，
// 两者不能同名（同名会被 store 初始化覆盖，调用点直接 TypeError）。
// 与 v39/v40 的口径关系：消息求和仍是主口径（刷新、切会话天然成立）；
// 账本只补「已经不在 messages 里」的部分，两者取 max，绝不重复相加。
// v42: 会话级账本归属。v41 在 settle 时读全局 __piActiveSessionId，并发会话
// 谁最后启动就记到谁头上；这里改为请求创建时把 id 固定到配置上，全程不再读全局。
function __piAccountV42Sid(cfg) {
  try {
    if (cfg && Object.prototype.hasOwnProperty.call(cfg, "__piAccountSession"))
      return String(cfg.__piAccountSession == null ? "" : cfg.__piAccountSession);
  } catch (_) {}
  try { const g = globalThis.__piActiveSessionId; return g ? String(g) : void 0; } catch (_) {}
  return void 0;
}
// 给没有显式 id 的配置补上所属会话（压缩/子代理用）；显式空串表示 default 桶。
function __piAccountV42Cfg(cfg, store) {
  const o = Object.assign({}, cfg || {});
  if (Object.prototype.hasOwnProperty.call(o, "__piAccountSession")) return o;
  let sid, has = !1;
  try {
    if (store && (store.id !== void 0 || store.sessionId !== void 0)) {
      sid = store.id || store.sessionId || "";
      has = !0;
    }
  } catch (_) {}
  if (!has) {
    try { sid = globalThis.__piActiveSessionId || ""; } catch (_) { sid = ""; }
  }
  o.__piAccountSession = String(sid || "");
  return o;
}
function __piBudgetV41Key(sid) {
  if (sid !== void 0 && sid !== null) return String(sid) || "default";
  try { const k = globalThis.__piActiveSessionId; if (k) return String(k); } catch (_) {}
  return "default";
}
function __piBudgetV41Store() {
  const g = globalThis;
  if (!g.__piBudgetV41Data || typeof g.__piBudgetV41Data !== "object") g.__piBudgetV41Data = Object.create(null);
  return g.__piBudgetV41Data;
}
function __piBudgetV41Save() {
  const S = __piBudgetV41Store(), keys = Object.keys(S);
  if (keys.length > 50) {
    keys.sort((a, b) => (S[a].at || 0) - (S[b].at || 0));
    for (const k of keys.slice(0, keys.length - 50)) delete S[k];
  }
  try {
    const ls = typeof localStorage !== "undefined" ? localStorage : null;
    ls && ls.setItem("pi-budget-spend-v41", JSON.stringify(S));
  } catch (_) {}
}
function __piBudgetV41Load() {
  try {
    const ls = typeof localStorage !== "undefined" ? localStorage : null;
    const raw = ls && ls.getItem("pi-budget-spend-v41");
    if (!raw) return !1;
    const j = JSON.parse(raw), S = __piBudgetV41Store();
    for (const k of Object.keys(j || {})) {
      const r = j[k];
      if (!S[k] && r && typeof r === "object" && Number.isFinite(r.billed) && r.billed > 0) S[k] = r;
    }
    return !0;
  } catch (_) { return !1; }
}
// 终态结算后调用；同一消息对象只记一次（WeakSet 不参与序列化/持久化）。
function __piBudgetV41Accrue(msg, usage, sid) {
  const u = usage || (msg && msg.usage);
  if (!u) return null;
  const n = __piUsageNum, billed = n(u.billedTokens);
  if (!(billed > 0)) return null;
  const g = globalThis;
  const seen = g.__piBudgetV41Seen || (g.__piBudgetV41Seen = new WeakSet());
  if (msg && typeof msg === "object") {
    if (seen.has(msg)) return null;
    seen.add(msg);
  }
  const S = __piBudgetV41Store(), k = __piBudgetV41Key(sid);
  const row = S[k] || (S[k] = { billed: 0, cost: 0, costKnown: !0, requests: 0, at: 0 });
  row.billed += billed;
  row.requests += 1;
  row.at = Date.now();
  if (u.costKnown && Number.isFinite(u.cost)) row.cost += n(u.cost);
  else row.costKnown = !1;
  __piBudgetV41Save();
  return row;
}
function __piBudgetV41Book(sid) {
  const row = __piBudgetV41Store()[__piBudgetV41Key(sid)];
  return row ? { billed: __piUsageNum(row.billed), cost: Math.max(0, Number(row.cost) || 0), costKnown: !!row.costKnown, requests: Number(row.requests) || 0 } : { billed: 0, cost: 0, costKnown: !0, requests: 0 };
}
// 消息求和 ⊕ 账本：取 max，避免同一笔用量被算两次。
function __piBudgetV41Merge(tot, sid) {
  const t = tot || {}, b = __piBudgetV41Book(sid);
  return {
    ...t,
    billed: Math.max(__piUsageNum(t.billed), b.billed),
    cost: Math.max(Math.max(0, Number(t.cost) || 0), b.cost),
    costKnown: !!(t.costKnown && b.costKnown),
    ledger: b,
  };
}
function __piBudgetV41Reset(key) {
  const S = __piBudgetV41Store(), k = key == null ? __piBudgetV41Key() : String(key);
  delete S[k];
  __piBudgetV41Save();
  return !0;
}
function __piUsageLabel(turn, sess, sid) {
  const t = turn || {}, s = sess || {};
  let text = "";
  if (t.requests) text += ` · 本轮 ${__piUsageFmt(t.prompt)}↑/${__piUsageFmt(t.output)}↓`;
  if (s.requests) text += ` · 会话 ${__piUsageFmt(s.billed)} tok`;
  if (t.requests && t.estimate) text += "（估算）";
  const lines = [];
  if (t.requests) {
    lines.push(`本轮：请求 ${t.requests} 次 / 输入 ${__piUsageFmt(t.prompt)} / 输出 ${__piUsageFmt(t.output)} / 缓存读 ${__piUsageFmt(t.cacheRead)}${t.estimate ? ` / 估算 ${t.estimate} 次` : ""}`);
  }
  if (s.requests) {
    lines.push(`会话：请求 ${s.requests} 次 / 输入 ${__piUsageFmt(s.prompt)} / 输出 ${__piUsageFmt(s.output)} / 缓存读 ${__piUsageFmt(s.cacheRead)} / 计费 token ${__piUsageFmt(s.billed)}`);
    if (s.estimate) lines.push(`其中 ${s.estimate} 次上游未回报 usage，按请求前估算结算`);
    if (s.unknown) lines.push(`其中 ${s.unknown} 次请求未成功，无用量可结算`);
    lines.push(s.costKnown && s.cost > 0
      ? `费用：$${s.cost.toFixed(4)}（单价来自 window.__piPricing，USD/百万 token）`
      : "费用：未配置单价（window.__piPricing），不显示金额");
  }
  const __b = __piBudgetV40Label(s, sid);
  if (__b) { text += __b.text; lines.push(__b.line); }
  return { text, title: lines.join("\n") };
}

function __piTextTokens(v, model) {
  const t = String(v == null ? "" : v);
  if (!t) return 0;
  const tk = globalThis.__piTiktoken;
  if (tk && tk.ready) {
    const n = tk.count(t, model || globalThis.__piActiveModel);
    if (n != null) return n;
  }
  // 回退：CJK 感知启发式（tiktoken chunk 未就绪或异常时）
  const cjk = (t.match(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef\u3040-\u30ff]/g) || []).length;
  return Math.ceil(cjk * 1.2 + (t.length - cjk) / 4);
}
function ht(t) {
  let e = 0;
  for (const n of t) {
    e += 6;
    const s = n?.content;
    if (typeof s == "string") {
      e += __piTextTokens(s);
      continue;
    }
    if (Array.isArray(s))
      for (const i of s)
        !i ||
          typeof i != "object" ||
          (i.type === "text"
            ? (e += __piTextTokens(i.text || ""))
            : i.type === "toolCall"
              ? (e += __piTextTokens(JSON.stringify(i.arguments ?? {})) + 8)
              : i.type === "image"
                ? (e += 160)
                : (e += 12));
  }
  return e;
}
function Ng(t, e) {
  return t > Or(e).trigger;
}
function sc(t, e) {
  const n = ht(t);
  if (n <= e) return 0;
  let s = n,
    i = 0;
  for (let o = 0; o < t.length && !(s <= e); o++) (s -= ht([t[o]])), (i = o + 1);
  let r = 0;
  for (; i > 0 && i < t.length && t[i]?.role === "toolResult" && r++ < 100; ) i--;
  return i;
}
function Dg(t, e) {
  const { trigger: n } = Or(e),
    s = t[0]?.role === "system",
    i = s ? t.slice(1) : t,
    r = Math.max(1024, n - ht(s ? [t[0]] : [])),
    o = sc(i, r);
  return (s ? [t[0]] : []).concat(i.slice(o));
}
function Qt(t) {
  return or(t).map((e) => e.message);
}
function jg(t) {
  return [
    "请把以上对话压缩成一份「可继续执行」的技术摘要，直接输出正文（不要客套、不要复述指令）。",
    "必须逐字保留（不要改写、不要翻译、不要概括掉数字）：",
    "1) 文件路径、函数名、常量名、配置键；",
    "2) 可执行命令的完整字符串（含全部参数）；",
    "3) 失败/断言的原文与错误码；",
    "4) 用户的硬约束与否决项（只允许改哪个文件、禁止做什么、端口/阈值）。",
    "结构固定为 7 段：## 目标 / ## 硬约束 / ## 关键决策 / ## 文件与改动 / ## 失败与阻塞 / ## 未完成事项 / ## 下一步。",
    "若末尾给出【确定性事实台帐】，其中的硬约束、命令、失败行必须原样出现在摘要里。",
    "信息不足就写「未知」，不要臆造进展、不要编造文件名或命令。不超过 700 字。",
  ].join("\n");
}
// v16 · 压缩摘要请求的输入裁剪：单条消息截断 + 总量预算，避免摘要请求自身超限。
// v43 · 压缩输入投影。v16 的 __piCompactSource 是「单向前缀投影」：单条超过 1400
// 字符就截断（长工具输出的关键信息常在尾部），总预算用完后把后面的消息整条丢弃
// ——被丢的正好是最近的进展。结果压缩后的摘要只剩开场白：失败用例名、断言值、
// 复跑命令、端口、硬约束全部消失，模型于是重复劳动 / 改错文件 / 违反禁令。
// v43：头部锚点 + 最近尾部 + 显式省略标记；发生裁剪时再补一份脚本逐字抽取的
// 【确定性事实台帐】并直接并进摘要（不依赖模型是否听话）。
function __piCompactV43Text(m) {
  const c = m && m.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return typeof c === "undefined" ? "" : String(c);
  const parts = [];
  for (const x of c) {
    if (!x || typeof x !== "object") continue;
    if (x.type === "text") parts.push(String(x.text || ""));
    else if (x.type === "toolCall")
      parts.push(
        String(x.name || "tool") +
          " " +
          (typeof x.arguments === "string" ? x.arguments : JSON.stringify(x.arguments || {})),
      );
    else if (x.type === "image") parts.push("[图片]");
  }
  return parts.join("\n");
}
function __piCompactV43Size(c) {
  return typeof c === "string" ? c.length : JSON.stringify(c || "").length;
}
// 确定性抽取：只做正则匹配 + 去重，不做任何改写，保证「逐字」。
function __piCompactV43Facts(list) {
  const F = { paths: [], cmds: [], consts: [], fails: [], rules: [], nums: [] };
  const push = (arr, v, cap) => {
    v = String(v == null ? "" : v).replace(/\s+/g, " ").trim();
    if (!v || arr.length >= cap || arr.indexOf(v) >= 0) return;
    arr.push(v);
  };
  const RE_PATH =
    /(?:[\w.@-]+\/)*[\w.@-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|md|json|jsonc|html|css|scss|toml|ya?ml|sh|sql|txt|log)\b/g;
  const RE_CMD =
    /^(?:\$\s+|>\s+)?(?:python3?|npm|npx|pnpm|yarn|bun|node|deno|curl|wget|git|make|cargo|go|pytest|wrangler|docker|psql|bash|sh)\b[^\n]{2,200}$/;
  const RE_FAIL = /(?:FAILED|FAIL|AssertionError|Traceback|panic:|ERROR|Error:|✗|×|expected\b.*\bactual)/;
  const RE_RULE = /(不要|必须|只允许|不许|禁止|不得|务必|只能|忽略|记住|only|must|never|do not|don't|always)/i;
  const RE_CONST = /\b([A-Z][A-Z0-9_]{2,})\s*[:=]\s*([^\s,;]{1,48})/;
  const RE_NUM =
    /(?:端口|port|PORT)\s*(?:用|是|为|[:=：])?\s*(\d{2,5})|localhost:(\d{2,5})|127\.0\.0\.1:(\d{2,5})/g;
  for (const m of list || []) {
    const txt = __piCompactV43Text(m);
    if (!txt) continue;
    let mm;
    RE_PATH.lastIndex = 0;
    while ((mm = RE_PATH.exec(txt)) && F.paths.length < 24) push(F.paths, mm[0], 24);
    RE_NUM.lastIndex = 0;
    while ((mm = RE_NUM.exec(txt)) && F.nums.length < 6)
      push(F.nums, mm[1] || mm[2] || mm[3], 6);
    for (const raw of txt.split(/\n+/)) {
      const line = raw.trim();
      if (!line) continue;
      if (RE_CMD.test(line)) push(F.cmds, line.replace(/^(?:\$\s+|>\s+)/, ""), 10);
      if (RE_FAIL.test(line)) push(F.fails, line.slice(0, 170), 8);
      const c2 = line.match(RE_CONST);
      if (c2) push(F.consts, c2[1] + "=" + c2[2], 12);
      if (line.length > 6 && RE_RULE.test(line)) push(F.rules, line.slice(0, 170), 8);
    }
  }
  return F;
}
// 台帐文本：只列非空段，总长封顶 1900 字符（避免台帐本身撑爆摘要请求）。
function __piCompactV43Digest(list) {
  const F = __piCompactV43Facts(list);
  // 每段单独封顶，保证「失败断言」不会被一堆路径挤掉（顺序 = 优先级）。
  const join = (arr, sep, cap) => {
    const s = arr.join(sep);
    return s.length > cap ? s.slice(0, cap) + "…" : s;
  };
  const rows = [];
  if (F.rules.length) rows.push("硬约束/禁令：" + join(F.rules, "；", 430));
  if (F.cmds.length) rows.push("命令（逐字）：" + join(F.cmds.map((c) => "`" + c + "`"), "；", 430));
  if (F.fails.length) rows.push("失败/断言（逐字）：" + join(F.fails, "；", 470));
  if (F.paths.length) rows.push("涉及文件：" + join(F.paths, "、", 300));
  if (F.consts.length) rows.push("常量/配置：" + join(F.consts, "；", 200));
  if (F.nums.length) rows.push("端口/关键数字：" + join(F.nums, "、", 80));
  if (!rows.length) return "";
  return (
    "【确定性事实台帐（脚本逐字抽取，压缩后仍然有效，不得丢弃或改写）】\n" +
    rows.join("\n").slice(0, 1900)
  );
}
// 统计口径：只累加，不参与任何判定（UI/回测可读）。
function __piCompactV43Stats(rep, summary) {
  const s = (globalThis.__piCompactStats = globalThis.__piCompactStats || {
    runs: 0,
    clipped: 0,
    droppedMsgs: 0,
    droppedChars: 0,
    digestRuns: 0,
    lastAt: 0,
  });
  s.runs += 1;
  if (rep && rep.clipped) s.clipped += 1;
  s.droppedMsgs += (rep && rep.droppedMsgs) || 0;
  s.droppedChars += (rep && rep.droppedChars) || 0;
  if (rep && rep.digest) s.digestRuns += 1;
  s.lastSummaryChars = String(summary || "").length;
  s.lastAt = Date.now();
  return s;
}

// v43 · 压缩摘要请求的输入投影（头部锚点 + 最近尾部 + 事实台帐）。
function __piCompactSource(list, cfg) {
  const cap = Math.max(4000, Math.floor((cfg?.contextWindow || 65536) * 0.32) * 4);
  const per = 1400,
    perTail = 600;
  globalThis.__piCompactV43Last = { clipped: !1, droppedMsgs: 0, droppedChars: 0, digest: "" };
  // 单条裁剪：保留 head 1400 + tail 600，并显式标注省略了多少字符。
  const clip = (m) => {
    const c0 = m.content;
    let c = c0,
      cut = 0;
    if (typeof c0 === "string") {
      if (c0.length > per + perTail) {
        cut = c0.length - per - perTail;
        c = c0.slice(0, per) + `\n…[本条已裁剪，省略 ${cut} 字符]…\n` + c0.slice(-perTail);
      }
    } else if (Array.isArray(c0)) {
      const raw = JSON.stringify(c0);
      if (raw.length > per + perTail) {
        cut = raw.length - per - perTail;
        c = raw.slice(0, per) + `\n…[本条已裁剪，省略 ${cut} 字符]…\n` + raw.slice(-perTail);
      }
    }
    return { msg: m, content: c, cut };
  };
  const items = (list || []).map(clip);
  const headCap = Math.max(1200, Math.floor(cap * 0.34)),
    tailCap = Math.max(1200, cap - headCap);
  // 1) 头部锚点：第一条（用户目标）一定进，其余按预算。
  const head = [];
  let used = 0;
  for (let i = 0; i < items.length; i++) {
    const size = __piCompactV43Size(items[i].content);
    if (head.length && used + size > headCap) break;
    used += size;
    head.push(i);
  }
  // 2) 最近尾部：从最后一条往前装（当前进展 / 最后一条失败输出）。
  const tail = [];
  let tUsed = 0;
  for (let i = items.length - 1; i >= head.length; i--) {
    const size = __piCompactV43Size(items[i].content);
    if (tail.length && tUsed + size > tailCap) break;
    tUsed += size;
    tail.unshift(i);
  }
  const tailStart = tail.length ? tail[0] : items.length;
  let out = [];
  for (const i of head) out.push({ ...items[i].msg, content: items[i].content });
  const dropped = items.slice(head.length, tailStart);
  let droppedChars = 0;
  for (const d of dropped) droppedChars += __piCompactV43Size(d.content);
  if (dropped.length) {
    out.push({
      role: "user",
      content: `[已省略中间 ${dropped.length} 条消息（约 ${droppedChars} 字符）：它们的关键事实已由脚本抽取到下方事实台帐]`,
      timestamp: Date.now(),
    });
  }
  for (const i of tail) out.push({ ...items[i].msg, content: items[i].content });
  const cutChars = items.reduce((a, x) => a + x.cut, 0);
  const clipped = dropped.length > 0 || cutChars > 0 || items.length > head.length + tail.length;
  // 3) 发生裁剪才补台帐：小历史逐字保持 v16 的输出形状（零回归）。
  let digest = "";
  if (clipped) {
    digest = __piCompactV43Digest(list);
    if (digest) out.push({ role: "user", content: digest, timestamp: Date.now() });
  }
  // v44：投影边界丢父调用时把孤儿工具输出降级为 user（否则压缩请求 400 → 静默降级本地摘要）
  out = __piCompactV44ToolFix(out);
  globalThis.__piCompactV43Last = {
    clipped,
    droppedMsgs: dropped.length,
    droppedChars,
    cutChars,
    digest,
    sourceChars: out.reduce((a, m) => a + __piCompactV43Size(m.content), 0),
  };
  return out;
}
// v16 · 不依赖模型的本地结构化摘要（Claude Code 风格）：目标 / 文件 / 进展 / 未完成事项。
function __piLocalSummary(list) {
  const users = [], paths = new Set(), tails = [];
  for (const m of list) {
    const c = m.content;
    let txt = "";
    if (typeof c === "string") txt = c;
    else if (Array.isArray(c))
      txt = c
        .map((x) =>
          !x || typeof x !== "object" ? "" :
          x.type === "text" ? String(x.text || "") :
          x.type === "toolCall" ? "[工具调用]" :
          x.type === "image" ? "[图片]" : "",
        )
        .join(" ");
    if (m.role === "user" && txt.trim() && users.length < 6)
      users.push(txt.trim().replace(/\s+/g, " ").slice(0, 300));
    const found = txt.match(/[\w./-]+\.(?:js|ts|tsx|jsx|py|md|json|html|css|toml|ya?ml|sh|txt)\b/g) || [];
    for (const p of found) if (paths.size < 24) paths.add(p);
    if (txt.trim()) tails.push((m.role || "msg") + "：" + txt.trim().replace(/\s+/g, " ").slice(0, 220));
  }
  return [
    "[此前对话的压缩摘要（模型摘要不可用，已自动降级为本地摘要）]",
    "用户目标与主要请求：",
    ...(users.length ? users.map((u, i) => "  " + (i + 1) + ". " + u) : ["  （无）"]),
    "涉及文件与路径：",
    "  " + (paths.size ? [...paths].join("、") : "（无）"),
    "最近进展与未完成事项：",
    ...(tails.length ? tails.slice(-8).map((x) => "  - " + x) : ["  （无）"]),
    "说明：更早的完整消息仍保留在会话节点中，可点「查看摘要」回溯；请从以上要点继续，不要重复已完成的工作。",
  ].join("\n").slice(0, 4000);
}

// ===== v44 · 压缩目标预算 =====
// 自动压缩只保留 0.8×trigger 的尾部（强制压缩沿用 v16 的 0.6），并给摘要自身预留额度。
// 否则 after ≈ trigger + 摘要token → Ng(after) 恒真 → 下一次请求立刻再压一次（第二次起零收益）。
function __piCompactV44Target(trigger, force) {
  return Math.floor(Math.max(0, Number(trigger) || 0) * (force ? 0.6 : 0.8));
}
function __piCompactV44Reserve(target) {
  const d = Math.max(0, Number(target) || 0),
    learned = Number(globalThis.__piCompactV44SummaryTokens),
    guess =
      Number.isFinite(learned) && learned > 0 ? learned + 128 : Math.max(512, Math.floor(d * 0.28));
  return Math.max(384, Math.min(Math.max(384, Math.floor(d * 0.4)), Math.round(guess)));
}
// 摘要超预算时按 token 截断：正文可砍，【确定性事实台帐…】段优先逐字保留。
function __piCompactV44Cap(text, budget) {
  const s = String(text || ""),
    lim = Math.max(64, Number(budget) || 0),
    mk = (x) => [{ role: "user", content: "[此前对话的压缩摘要]\\n" + x }],
    mark = "\\n…（摘要超长，已按 token 预算截断；确定性事实台帐优先保留）";
  let cut = s.indexOf("【确定性事实台帐"),
    tail = cut > 0 ? s.slice(cut) : "",
    at = cut > 0 ? cut : s.length,
    build = (n) => s.slice(0, n) + mark + (tail ? "\\n" + tail : "");
  if (ht(mk(s)) <= lim) return { text: s, capped: !1, dropped: 0 };
  let lo = 0,
    hi = at;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    ht(mk(build(mid))) <= lim ? (lo = mid) : (hi = mid - 1);
  }
  let out = build(lo);
  if (ht(mk(out)) > lim) {
    // 台帐自己也超预算（罕见）：退化为纯前缀截断，宁短勿爆。
    (tail = ""), (lo = 0), (hi = s.length);
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      ht(mk(build(mid))) <= lim ? (lo = mid) : (hi = mid - 1);
    }
    out = build(lo);
  }
  return { text: out, capped: !0, dropped: Math.max(0, s.length - out.length) };
}
// 投影 head/tail 边界可能只留下 tool 结果、丢掉它的 assistant(tool_calls) 父消息，
// OpenAI 兼容上游会直接 400（tool 消息必须紧跟 tool_calls）。降级成 user 文本，内容不丢。
function __piCompactV44ToolFix(list) {
  const ids = new Set();
  for (const m of list || []) {
    const c = m && m.content;
    if (!Array.isArray(c)) continue;
    for (const x of c) x && x.type === "toolCall" && x.id && ids.add(x.id);
  }
  return (list || []).map((m) => {
    // 只处理「有 id 但父调用不在投影里」这一真实 400 情形；无 id 的合成消息保持原样
    // （会话树里的工具结果一定带 toolCallId，无 id 只可能来自手工构造）。
    if (!m || m.role !== "toolResult" || !m.toolCallId || ids.has(m.toolCallId)) return m;
    const t = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
    return { role: "user", content: "【工具输出】" + t, timestamp: m.timestamp };
  });
}
// 只累加不参与判定；存 __piCompactV44Stat（无 s），避免与函数名同名互相覆盖。
function __piCompactV44Stats(r) {
  const s = (globalThis.__piCompactV44Stat = globalThis.__piCompactV44Stat || {
    runs: 0, capped: 0, overTarget: 0, trimmedTail: 0,
    lastTarget: 0, lastAfter: 0, lastSummaryTokens: 0, lastAt: 0,
  });
  if (!r) return s;
  (s.runs++,
    r.capped > 0 && s.capped++,
    r.overTarget && s.overTarget++,
    (s.trimmedTail += r.trimmedTail || 0),
    (s.lastTarget = r.target || 0),
    (s.lastAfter = r.afterPredicted || 0),
    (s.lastSummaryTokens = r.summaryTokens || 0),
    (s.lastAt = Date.now()));
  return s;
}

// v44 标记
const __piCompactionV44 = true;
async function Fg(t, e, n, s, i = {}) {
  const r = ht(t.state.messages);
  try {
    const o = t.state.messages,
      l = o[0]?.role === "system" ? o[0] : void 0;
    let a = o.filter((_) => _.role !== "system");
    const c = new Set(i.omitEntryIds || []);
    if (c.size) {
      const _ = or(e),
        P = new Set(_.filter((R) => c.has(R.entryId)).map((R) => JSON.stringify(R.message)));
      a = a.filter((R) => !P.has(JSON.stringify(R)));
    }
    const { trigger: __piTrig } = Or(n),
      // v44：自动压缩目标降到 0.8×trigger（v16 的强制压缩仍 0.6），并给摘要自身预留额度。
      // 否则 after ≈ trigger + 摘要token，下一次请求会立刻再压一次（第二次起零收益）。
      d = __piCompactV44Target(__piTrig, i.force),
      __v44r = __piCompactV44Reserve(d),
      __v44keep = Math.max(1, d - __v44r),
      __v44uPlain = sc(a, d),
      u = Math.min(sc(a, __v44keep), Math.max(0, a.length - 1));
    if (u <= 0) return { compacted: !1, before: r, after: r, summary: "" };
    const h = a.slice(0, u),
      g = a.slice(u);
    if (!h.length) return { compacted: !1, before: r, after: r, summary: "" };
    const b = or(e);
    let y;
    if ((b.length === o.length && (y = b[b.length - g.length]?.entryId), !y)) {
      const _ = JSON.stringify(g[0]);
      y = b
        .slice()
        .reverse()
        .find((P) => JSON.stringify(P.message) === _)?.entryId;
    }
    if (!y) return { compacted: !1, before: r, after: r, summary: "", error: "未找到压缩切点节点" };
    // v16：摘要请求原来把整段待压缩历史原样塞进去，长对话时它自己就超出模型窗口、
    // 抛错后压缩被标记为失败，上下文永远降不下来、持续 400。这里限制输入规模，
    // 并在模型摘要失败时用本地结构化摘要兜底，保证 compacted 一定为 true。
    const f = [].concat(l ? [l] : [], __piCompactSource(h, n), [
        { role: "user", content: jg(""), timestamp: Date.now() },
      ]);
    let k = "";
    try {
      k = await Cg(__piAccountV42Cfg(n, e), f, "你是会话压缩器，只输出摘要。", s);
    } catch (err) {
      k = __piLocalSummary(h);
    }
    if (!String(k || "").trim()) k = __piLocalSummary(h);
    // v43：投影发生过裁剪时，把脚本逐字抽取的事实台帐并进摘要（模型漏写也丢不掉）。
    try {
      const __v43 = globalThis.__piCompactV43Last || {};
      if (__v43.digest && String(k).indexOf("确定性事实台帐") < 0)
        k = String(k).trim() + "\n\n" + __v43.digest;
      __piCompactV43Stats(__v43, String(k || ""));
      globalThis.__piCompactV43Last = {};
    } catch (_) {}
    // v44：摘要自身也占窗口——先按实测摘要 token 把尾部弹性放回（reserve 只是上界），
    // 仍超 target 才截断摘要正文（台帐段逐字保留）。保证 after ≤ target < trigger。
    let __v44g = g,
      __v44u = u,
      __v44 = {
        target: d,
        reserve: __v44r,
        keep: __v44keep,
        trimmedTail: Math.max(0, u - __v44uPlain),
        summaryTokens: 0,
        capped: 0,
        rebased: 0,
        afterPredicted: 0,
        overTarget: !1,
      };
    if (!s?.aborted)
      try {
        const __mkSum = (x) => ({ role: "user", content: "[此前对话的压缩摘要]\n" + x }),
          __sysTok = l ? ht([l]) : 0;
        __v44.summaryTokens = ht([__mkSum(k)]);
        const __cand = Math.min(
          sc(a, Math.max(256, d - __sysTok - __v44.summaryTokens)),
          Math.max(0, a.length - 1),
        );
        if (__cand > 0 && __cand < u) {
          const __g2 = a.slice(__cand),
            __y2 =
              (b.length === o.length && b[b.length - __g2.length]?.entryId) ||
              b
                .slice()
                .reverse()
                .find((P) => JSON.stringify(P.message) === JSON.stringify(__g2[0]))?.entryId;
          __y2 && ((y = __y2), (__v44u = __cand), (__v44g = __g2), (__v44.rebased = u - __cand));
        }
        if (__sysTok + __v44.summaryTokens + ht(__v44g) > d) {
          const __c2 = __piCompactV44Cap(k, Math.max(64, d - __sysTok - ht(__v44g) - 64));
          (k = __c2.text),
            (__v44.capped = __c2.capped ? Math.max(1, __c2.dropped) : 0),
            (__v44.summaryTokens = ht([__mkSum(k)]));
        }
        (__v44.trimmedTail = Math.max(0, __v44u - __v44uPlain)),
          (__v44.afterPredicted = __sysTok + __v44.summaryTokens + ht(__v44g)),
          (__v44.overTarget = __v44.afterPredicted > d);
        globalThis.__piCompactV44SummaryTokens = Math.max(
          64,
          Math.min(Math.floor(d * 0.4), __v44.summaryTokens),
        );
        __piCompactV44Stats(__v44);
      } catch (_) {}
    if (s?.aborted) return { compacted: !1, before: r, after: r, summary: "", aborted: !0 };
    Bm(e, k, y), (t.state.messages = Qt(e));
    const T = ht(t.state.messages);
    return { compacted: !0, before: r, after: T, summary: k, firstKeptId: y, target: d, retrim: __v44 };

  } catch (o) {
    return o?.name === "AbortError"
      ? { compacted: !1, before: r, after: r, summary: "", aborted: !0 }
      : { compacted: !1, before: r, after: r, summary: "", error: String(o?.message || o) };
  }
}
const Ug = `You are a minimal, extensible coding agent running entirely in the user's browser.
You act through tools; the runtime executes them. Think step by step, be concise, and prefer doing over describing.
When a task asks for a runnable artifact, write a self-contained file into the workspace and preview it.
When a task calls for a file deliverable, directly call write to produce the real file (and preview it), never just describe a plan.
Never fabricate tool results or file contents you have not read.`;
function Hi(t) {
  return {
    id: t.model || "unset",
    name: t.model || "unset",
    api: t.format,
    provider: "byok",
    baseUrl: t.baseUrl,
    reasoning: !1,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: t.contextWindow || 65536,
    maxTokens: t.maxTokens || 8192,
  };
}
function zg(t) {
  return {
    get workspace() {
      return t.getSession().workspace;
    },
    get sessionId() {
      return t.getSession().id;
    },
    get skills() {
      return t.getSkills();
    },
    onPreview: (e) => t.onPreview(e),
    onFileChange: (e) => t.onFileChange(e),
    // v14.6：把宿主扩展列表暴露给工具上下文，extension 工具据此读写 w.extensions；
    // 原先 t() 只有 workspace/sessionId/skills/onPreview/onFileChange，取不到扩展。
    getExtensions: () => t.getExtensions(),
  };
}
// ── v6: 子代理（独立上下文 + 结构化 compact 回传） ──────────────────
// Claude Code 的 Task 子代理在隔离窗口里跑，只把压缩后的结论带回主对话。
// Pi 内核没有子代理类型，但 Um 是纯 JS 类：new Um({ initialState }) 配一份
// 独立的 messages 数组就是隔离上下文；结论用内核已有的 Cg() 摘要通道压缩。
const __piSubBase = {
  maxTurns: 8,
  timeoutMs: 90000,
  compactMinToolCalls: 1,
  transcriptMaxChars: 24000,
  toolResultChars: 1200,
  toolCallChars: 600,
  summaryMaxChars: 6000,
  readonly: true,
  allowedTools: ["read", "list", "grep", "find", "extract"],
};
function __piSubCfg() {
  const o = (typeof window !== "undefined" && window.__piSubCfg) || {};
  return Object.assign({}, __piSubBase, o);
}
function __piSubClip(t, n) {
  const s = String(t == null ? "" : t);
  return s.length > n ? s.slice(0, n) + "\n…[已截断 " + (s.length - n) + " 字]" : s;
}
function __piSubText(c) {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((x) => (x && x.type === "text" ? String(x.text || "") : "")).join("\n");
}
const __piSubPersona = [
  "You are a focused subagent running in an isolated context.",
  "You act only through the read-only tools provided. The main agent cannot see your",
  "tool outputs; only a compressed handoff summary will be returned to it.",
  "Work step by step, cite real tool results, never fabricate file contents or paths.",
  "Preserve every file path verbatim in your conclusions so the main agent can read it back.",
  "Do not ask the user questions. Finish with a concise factual conclusion.",
].join(" ");
const __piSubCompactSys = [
  "你是长程任务的上下文压缩器。把子代理在隔离上下文中的执行轨迹压缩成一份",
  "可直接交接给主代理的结构化摘要。只输出下面六个段落，不要客套话、不要复述轨迹原文。",
  "所有文件路径必须原样保留（禁止概括成「相关文件」），因为主代理要靠它们回读。",
].join("\n");
const __piSubCompactTpl = [
  "请严格按以下段落输出：",
  "## 目标", "<一句话复述子任务>",
  "## 已完成", "- [x] 结论 + 依据（工具名 / 路径）",
  "## 关键决策", "- 决策 + 理由（最多 3 条）",
  "## 文件与路径", "- /workspace/xxx（作用）—— 路径原样保留",
  "## 未决问题", "- 无法确认或没有工具权限的部分",
  "## 下一步", "- 给主代理的可执行建议",
  "",
  "规则：只依据轨迹中真实出现过的工具结果；没有内容的段落写「无」；总长不超过 900 字。",
].join("\n");
function __piSubTranscript(msgs, cfg) {
  const out = [];
  for (const m of msgs || []) {
    if (!m || m.role === "system") continue;
    if (m.role === "user") {
      out.push("[任务] " + __piSubClip(__piSubText(m.content), 4000));
    } else if (m.role === "assistant") {
      const txt = __piSubText(m.content);
      if (txt.trim()) out.push("[子代理] " + __piSubClip(txt, 4000));
      const calls = Array.isArray(m.content) ? m.content.filter((c) => c && c.type === "toolCall") : [];
      for (const c of calls)
        out.push("[工具调用] " + c.name + " " + __piSubClip(JSON.stringify(c.arguments || {}), cfg.toolCallChars));
    } else if (m.role === "toolResult") {
      out.push("[工具结果] " + __piSubClip(__piSubText(m.content), cfg.toolResultChars));
    }
  }
  return __piSubClip(out.join("\n\n"), cfg.transcriptMaxChars);
}
function __piSubLastText(msgs, cfg) {
  let last = "";
  for (let i = (msgs || []).length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && m.role === "assistant") {
      const t = __piSubText(m.content).trim();
      if (t) { last = t; break; }
    }
  }
  return __piSubClip(last || "（子代理未产出文本结论）", cfg.summaryMaxChars);
}
// 零 UI 副作用的独立 streamFn。返回 xr() 队列，与主 UI 的实时渲染通道完全隔离。
// ha(..., false, ...) 内部 `i && window.__piLive` 短路，所以不会把子代理的
// 流式字节推到主界面；同时完整继承 Ps() 的 v5 指数退避与 DSML 兼容解析。
function __piSubStream(cfg) {
  return (model, context, opts) => {
    const q = xr();
    const sig = opts && opts.signal;
    const W = (typeof window !== "undefined" ? window : {});
    const saveRx = W.__piRx, saveFrame = W.__piFrame;
    const errMsg = (text, aborted) => ({
      role: "assistant",
      content: [{ type: "text", text: "" }],
      api: cfg.format,
      provider: "custom",
      model: cfg.model,
      usage: { input: 0, output: 0, totalTokens: 0, cost: 0, cacheRead: 0, cacheWrite: 0 },
      stopReason: aborted ? "aborted" : "error",
      errorMessage: text,
      timestamp: Date.now(),
    });
    (async () => {
      try {
        if (sig && sig.aborted) throw new Error("已中止");
        const { sys, tools, messages } = yg(context);
        const R = await ha(cfg, sys, tools, messages, !1, sig);
        Wi(q, (R && R.events) || []);
        if (!q.done) q.push({ type: "error", reason: "error", error: errMsg("子代理请求未正常结束", !!(sig && sig.aborted)) });
      } catch (e) {
        if (!q.done) q.push({ type: "error", reason: "error", error: errMsg(String((e && e.message) || e), !!(sig && sig.aborted)) });
      } finally {
        W.__piRx = saveRx;
        W.__piFrame = saveFrame;
      }
    })();
    return q;
  };
}
async function __piSubRun(args, host, toolCtx, signal, onUpdate) {
  const cfg = __piSubCfg();
  const W = (typeof window !== "undefined" ? window : {});
  const log = (W.__piSubLog = W.__piSubLog || []);
  const t0 = Date.now();
  const rec = {
    task: __piSubClip(String((args && args.task) || ""), 120),
    turns: 0, toolCalls: 0, transcriptChars: 0, summaryChars: 0,
    compact: "skipped", elapsedMs: 0, error: "", timedOut: false,
  };
  const fail = (text, code) => {
    rec.error = code;
    rec.elapsedMs = Date.now() - t0;
    log.push(rec);
    return { content: [{ type: "text", text: "错误：" + text }], details: { error: code } };
  };
  const task = __piSubClip(String((args && args.task) || ""), 8000).trim();
  if (!task) return fail("subagent 需要非空 task 参数", "empty_task");
  if ((W.__piSubDepth || 0) >= 1) return fail("子代理内不能再次委派（防递归，深度上限 1）", "recursion_blocked");

  let hostCfg;
  try { hostCfg = Object.assign({}, host.getConfig ? host.getConfig() : {}); }
  catch (e) { return fail("读取供应商配置失败：" + String((e && e.message) || e), "config_failed"); }

  // v42: 子代理的请求沿用父会话账本桶，而不是运行期间被别的会话改写的全局 id。
  if (!Object.prototype.hasOwnProperty.call(hostCfg, "__piAccountSession")) {
    let __sid, __has = !1;
    try {
      const __s = host.getSession && host.getSession();
      if (__s) { __sid = __s.id || __s.sessionId || ""; __has = !0; }
    } catch (_) {}
    if (!__has) { try { __sid = globalThis.__piActiveSessionId || ""; } catch (_) { __sid = ""; } }
    hostCfg.__piAccountSession = __sid;
  }

  // 只读白名单 + 硬剔除危险工具；子代理工具集里永远不含 subagent 本身。
  let subTools;
  try {
    const allow = (cfg.readonly ? cfg.allowedTools : cfg.allowedTools.concat(["write", "edit"]))
      .filter((n) => ["subagent", "delete", "preview", "shell", "skill"].indexOf(n) < 0);
    subTools = ig(() => toolCtx).filter((x) => allow.indexOf(x.name) >= 0);
  } catch (e) { return fail("装配子代理工具失败：" + String((e && e.message) || e), "tools_failed"); }
  if (!subTools.length) return fail("当前配置下子代理没有任何可用工具", "no_tools");

  const sysNode = {
    role: "system",
    content: __piSubPersona,
    sections: {
      task: "<subagent_task>\n" + task + (args && args.focus ? "\n重点线索：" + __piSubClip(String(args.focus), 2000) : "") + "\n</subagent_task>",
      rules: "你是子代理；主代理看不到你的工具输出，只能收到一份压缩后的交接摘要。只读、不写文件、不登记产物；路径必须原样写出。",
    },
    toolsAdded: subTools.map(ln),
    timestamp: Date.now(),
  };
  const userMsg = { role: "user", content: [{ type: "text", text: task }], timestamp: Date.now() };

  let turns = 0, agent = null, timedOut = false;
  const stopAll = () => {
    try { if (ac) ac.abort(); } catch (e) {}
    try { if (agent) agent.abort(); } catch (e) {}
  };
  const ac = new AbortController();
  const onAbort = () => stopAll();
  if (signal && signal.addEventListener) signal.addEventListener("abort", onAbort, { once: !0 });

  try {
    agent = new Um({
      initialState: { messages: [sysNode], tools: subTools, model: Hi(hostCfg), thinkingLevel: "off" },
      streamFn: __piSubStream(hostCfg),
      convertToLlm: (n) => n.filter((m) => ["system", "user", "assistant", "toolResult"].indexOf(m.role) >= 0),
      transformContext: async (n) => {
        const keepFrom = Math.max(0, n.length - 6);
        return n.map((m, i) => {
          if (m.role !== "toolResult" || i >= keepFrom) return m;
          return {
            ...m,
            content: Array.isArray(m.content)
              ? m.content.map((c) => c && c.type === "text" && c.text && c.text.length > cfg.toolResultChars
                  ? { ...c, text: __piToolBudgetV45(c.text, cfg.toolResultChars, "子代理早期结果已压缩") }
                  : c)
              : m.content,
          };
        });
      },
      finishTurn: () => { turns += 1; return turns >= cfg.maxTurns ? { action: "end" } : void 0; },
      toolExecution: "sequential",
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
    });
    if (onUpdate) { try { onUpdate({ content: [{ type: "text", text: "子代理已启动（独立上下文）" }] }); } catch (e) {} }
    W.__piSubDepth = 1;
    const timer = setTimeout(() => { timedOut = true; stopAll(); }, cfg.timeoutMs);
    try { await agent.prompt([userMsg]); } finally { clearTimeout(timer); }
  } catch (e) {
    rec.error = "run_failed:" + String((e && e.message) || e);
  } finally {
    W.__piSubDepth = 0;
    if (signal && signal.removeEventListener) signal.removeEventListener("abort", onAbort);
  }

  let msgs = [];
  try { msgs = agent && agent.state ? agent.state.messages.slice() : []; } catch (e) {}
  let toolCalls = 0;
  for (const m of msgs) {
    if (m && m.role === "assistant" && Array.isArray(m.content))
      toolCalls += m.content.filter((c) => c && c.type === "toolCall").length;
  }
  rec.turns = turns;
  rec.toolCalls = toolCalls;
  rec.timedOut = timedOut;

  const transcript = __piSubTranscript(msgs, cfg);
  rec.transcriptChars = transcript.length;
  let summary = "", mode = "skipped";
  if (toolCalls >= cfg.compactMinToolCalls && !timedOut && !(signal && signal.aborted)) {
    try {
      const compactMsgs = [
        { role: "user", content: "以下是子代理在隔离上下文中的完整执行轨迹：\n\n" + transcript + "\n\n" + __piSubCompactTpl, timestamp: Date.now() },
      ];
      summary = __piSubClip(String(await Cg(hostCfg, compactMsgs, __piSubCompactSys, ac.signal) || "").trim(), cfg.summaryMaxChars);
      mode = summary ? "ok" : "empty";
    } catch (e) {
      rec.error = (rec.error ? rec.error + " | " : "") + "compact_failed:" + String((e && e.message) || e);
      mode = "fallback";
    }
  } else if (toolCalls > 0 && !mode.startsWith("ok")) {
    mode = "fallback";
  }
  if (mode !== "ok") summary = __piSubLastText(msgs, cfg);
  rec.compact = mode;
  rec.summaryChars = summary.length;
  rec.elapsedMs = Date.now() - t0;
  log.push(rec);

  const head = [
    "<subagent_result",
    ' task="' + rec.task.replace(/"/g, "&quot;") + '"',
    ' turns="' + turns + '"',
    ' tool_calls="' + toolCalls + '"',
    ' compact="' + mode + '"',
    ' transcript_chars="' + rec.transcriptChars + '"',
    ' summary_chars="' + rec.summaryChars + '"',
    (rec.transcriptChars ? ' ratio="' + (rec.summaryChars / rec.transcriptChars).toFixed(2) + '"' : ""),
    (rec.timedOut ? ' timed_out="1"' : ""),
    ">",
  ].join("");
  const tail = [
    "</subagent_result>",
    "",
    "[说明] 以上内容由独立上下文的子代理产出；中间的工具输出不会进入主对话，也不会占用主上下文窗口。",
    "子代理为只读，未修改任何文件；如需落地，请由主代理自行写入并用 read 回读核实。",
    (mode === "fallback" ? "[注意] 结构化压缩未成功，已降级为子代理末轮结论，请主代理自行复核。" : ""),
    (rec.error ? "[诊断] " + rec.error : ""),
  ].filter((x) => x !== "").join("\n");
  return {
    content: [{ type: "text", text: head + "\n" + summary + "\n" + tail }],
    details: { subagent: rec },
  };
}
function __piSubTool(host, toolCtx) {
  // 只写调试引用：让浏览器回测能取到真实装配上下文，直接驱动 __piSubRun，
  // 避免依赖模型「碰巧」决定调用 subagent 工具。不读取、不修改宿主状态。
  if (typeof window !== "undefined") {
    try { window.__piSubHost = { host, toolCtx }; } catch (e) {}
  }
  return {
    name: "subagent",
    label: "委派子代理",
    description:
      "在独立上下文中运行一个只读子代理，把大量 read/grep/find 的中间输出隔离掉，只把压缩后的结构化结论带回主对话。适合：跨多文件检索、代码库调研、长日志排查、需要读很多文件但主上下文要保持干净的任务。子代理看不到主对话历史，task 必须自包含（写清背景、目标、期望产物）；它是只读的，不会写文件或登记产物。",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "自包含的子任务描述：背景、要查什么、要回答什么、期望结论形态" },
        focus: { type: "string", description: "可选：重点路径或线索，逗号分隔" },
      },
      required: ["task"],
    },
    async execute(id, args, signal, onUpdate) {
      return __piSubRun(args, host, toolCtx, signal, onUpdate);
    },
  };
}
function __piSubAttach(base, host, toolCtx) {
  try {
    if (base.some((x) => x.name === "subagent")) return base;
    const mode = host.getMode && host.getMode();
    if (!mode || !Array.isArray(mode.allowedTools) || mode.allowedTools.length === 0) return base;
    base.push(__piSubTool(host, toolCtx));
  } catch (e) {}
  return base;
}
if (typeof window !== "undefined") {
  window.__piSubRuntime = {
    cfg: __piSubCfg, run: __piSubRun, attach: __piSubAttach,
    tool: __piSubTool, transcript: __piSubTranscript, stream: __piSubStream,
  };
}
// ── v6 子代理运行时结束 ────────────────────────────────────────────
// ── v7: 声明式钩子总线（HookBus） ────────────────────────────────
// 组合语义分型：把「多个扩展怎么合并」从业务 handler 里抽成 5 种执行策略。
// manifest 纯 JSON，use 只映射内置注册表；不执行字符串代码、不加载远程
// 代码，与现有 enabled + trusted 双开关安全模型一致。
const __piHookBus = (() => {
  const API = 1;

  // 15 个内核插槽 + 2 个通配/新增观察点。writes 是该 point 允许的 patch 字段。
  const POINTS = {
    transformContext:           { kind: "Waterfall", writes: ["messages"], onError: "fallback" },
    convertToLlm:               { kind: "Waterfall", writes: ["messages"], onError: "fallback" },
    onPayload:                  { kind: "Observe",   writes: ["observed", "note"], onError: "warn" },
    onResponse:                 { kind: "Observe",   writes: ["observed", "note"], onError: "warn" },
    onProviderStreamEvent:      { kind: "Observe",   writes: ["observed", "note"], onError: "warn" },
    onEvent:                    { kind: "Observe",   writes: ["observed", "note"], onError: "warn" },
    onCompact:                  { kind: "Observe",   writes: ["observed", "note"], onError: "warn" },
    prepareRequest:             { kind: "Waterfall", writes: ["context", "model", "thinkingLevel"], onError: "fallback" },
    prepareNextTurn:            { kind: "Waterfall", writes: ["context", "messages", "model", "thinkingLevel"], onError: "fallback" },
    prepareNextTurnWithContext: { kind: "Waterfall", writes: ["context", "messages", "model", "thinkingLevel"], onError: "fallback" },
    getSteeringMessages:        { kind: "Collect",   writes: ["items"], onError: "warn" },
    getFollowUpMessages:        { kind: "Collect",   writes: ["items"], onError: "warn" },
    beforeToolCall:             { kind: "Bail",      writes: ["block", "reason", "terminate"], onError: "fallback" },
    getApiKey:                  { kind: "Bail",      writes: ["apiKey"], onError: "warn" },
    afterToolCall:              { kind: "Decide",    writes: ["content", "details", "usage", "isError", "terminate"], onError: "fallback" },
    finishTurn:                 { kind: "Decide",    writes: ["action", "messages"], onError: "warn" },
    streamFn:                   { kind: "Observe",   writes: ["observed", "note"], onError: "warn" },
  };

  // 内置 handler 注册表：全部是本地纯函数。manifest 的 use 只能引用这里的键。
  const USE = {
    "noop":             () => ({}),
    "audit":            (ctx) => ({ observed: ctx.point }),
    "trace-forward":    (ctx) => ({ observed: ctx.point }),
    "append-prompt":    (ctx, st, o) => ({ items: o && o.text != null ? [String(o.text)] : [] }),
    "checklist-init":   (ctx, st, o) => ({ items: Array.isArray(o && o.items) ? o.items.slice() : [] }),
    "deny-tools":       (ctx, st, o) => ({ items: Array.isArray(o && o.denyTools) ? o.denyTools.slice() : [] }),
    "truncate-context": (ctx, st, o) => ({ messages: __hbTruncate(ctx.messages, (o && Number(o.maxChars)) || 5000) }),
    "summarize":        (ctx, st, o) => {
      const msgs = __hbTruncate(ctx.messages, (o && Number(o.maxChars)) || 2000);
      if (!o || !o.injectTodo) return { messages: msgs };
      const snap = (st && st.todoSnapshot) || "";
      if (!snap) return { messages: msgs };
      return { messages: msgs.concat([{ role: "user", content: "<todo_state>\n" + snap + "\n</todo_state>", timestamp: Date.now() }]) };
    },
    "patch-messages":   (ctx, st, o) => ({ messages: (o && o.messages) || ctx.messages }),
    "patch-context":    (ctx, st, o) => ({ context: (o && o.context) || ctx.context }),
    "step-gate":        (ctx, st, o) => (o && o.block ? { block: !0, reason: String(o.reason || "step-gate blocked") } : {}),
    "require-confirm":  (ctx, st, o) => ({ block: !0, reason: String((o && o.reason) || "需要确认") }),
    "api-key":          (ctx, st, o) => ({ apiKey: (o && o.key) || "" }),
    "self-check":       (ctx, st, o) => {
      if (!o || !o.verify) return { action: (o && o.action) || "continue" };
      const tr = ctx && ctx.turnResult;
      if (tr && Array.isArray(tr.toolResults) && tr.toolResults.length > 0) return {};
      const msgs = tr && tr.context && Array.isArray(tr.context.messages) ? tr.context.messages : [];
      const n = (st.checks = (st.checks || 0) + 1);
      if (n > (Number(o.maxRetries) || 1)) return {};
      const items = (st && Array.isArray(st.items) && st.items) || [];
      const undone = items.filter((x) => x && x.status !== "done");
      if (!undone.length) return {};
      msgs.push({ role: "user", content: "[长程任务自检] 清单仍有 " + undone.length + " 项未完成：" + undone.map((x) => x.text).join(" / ") + "。请继续推进，完成后用 todo 工具标记 done，再给出终答。", timestamp: Date.now() });
      return { action: "continue" };
    },
    "end":              () => ({ action: "end" }),
    "rewrite-result":   (ctx, st, o) => ({ content: o && "content" in o ? o.content : null, terminate: !!(o && o.terminate) }),
    // v8: 两个真正作用于工具执行链路的内置 handler。both are pure local functions.
    "guard-tool":       (ctx, st, o) => {
      const t = ctx && ctx.toolCall && ctx.toolCall.name;
      const list = Array.isArray(o && o.tools) ? o.tools : [];
      if (!t || !list.includes(t)) return {};
      return { block: !0, reason: String((o && o.reason) || ("工具 " + t + " 已被 HookBus 阻断")) };
    },
    "compact-result":   (ctx, st, o) => {
      const max = Math.max(200, Math.min(6e4, Number(o && o.maxChars) || 1500));
      const p = ctx && ctx.result;
      // afterToolCall.norm 未拆包：p 是整个 payload（p.result 才是工具结果）；
      // 也兼容直接传工具结果的形态（手工 run / 未来修 adapter 时无需改 handler）。
      const r = p && Array.isArray(p.content) ? p : (p && p.result);
      if (!r || !Array.isArray(r.content)) return {};
      return { content: r.content.map((c) =>
        c && c.type === "text" && String(c.text == null ? "" : c.text).length > max
          ? Object.assign({}, c, { text: __piToolBudgetV45(String(c.text == null ? "" : c.text), max, "HookBus 工具输出压缩") })
          : c) };
    },
    "counter":          (ctx, st) => { st.round = (st.round || 0) + 1; return {}; },
    "boom":             () => { throw new Error("handler boom"); },
    "slow":             (ctx, st, o) => new Promise((res) => setTimeout(() => res({}), (o && o.ms) || 50)),
    "bad-caps":         () => ({ system: "越权字段" }),
    "evidence-check":  (ctx, st, o) => {
      // v18: 证据化结束自检。仅在终答轮（无待执行工具）生效，工具轮直接跳过。
      const tr = ctx && ctx.turnResult;
      if (tr && Array.isArray(tr.toolResults) && tr.toolResults.length > 0) return {};
      const msgs = tr && tr.context && Array.isArray(tr.context.messages) ? tr.context.messages : [];
      const n = (st.evidenceChecks = (st.evidenceChecks || 0) + 1);
      const max = Number(o && o.maxRetries) || 2;
      if (n > max) return {}; // 熔断：避免空转烧 token
      const items = (st && Array.isArray(st.items) && st.items) || [];
      const undone = items.filter((x) => x && x.status !== "done");
      // 从会话历史里的 toolResult 提取产物文本，作为「机器事实」证据。
      const toolText = msgs.filter((m) => m && m.role === "toolResult").map((m) => {
        const c = m.content;
        if (Array.isArray(c)) return c.map((b) => b && (b.text || b.content) ? String(b.text || b.content) : "").join(" ");
        return typeof c === "string" ? c : "";
      }).join("\n");
      const expect = (o && Array.isArray(o.expectAny)) ? o.expectAny.map(String) : [];
      const missing = expect.length && !expect.some((e) => toolText.includes(e));
      if (!undone.length && !missing) return {};
      const bits = [];
      if (undone.length) bits.push("清单仍有 " + undone.length + " 项未完成：" + undone.map((x) => x.text).join(" / "));
      if (missing) bits.push("缺少产物证据（期望工具结果出现：" + expect.join(" / ") + "）");
      msgs.push({ role: "user", content: "[长程任务证据自检] " + bits.join("；") + "。请补齐后用 todo 工具标记 done，再给出终答。", timestamp: Date.now() });
      return { action: "continue" };
    },
    "delivery-check":  (ctx, st, o) => {
      // v20: 交付自检。核对交付物本体（文件写入/预览证据），仅终答轮生效。
      const tr = ctx && ctx.turnResult;
      if (tr && Array.isArray(tr.toolResults) && tr.toolResults.length > 0) return {}; // 工具轮跳过
      const msgs = tr && tr.context && Array.isArray(tr.context.messages) ? tr.context.messages : [];
      const n = (st.deliveryChecks = (st.deliveryChecks || 0) + 1);
      const max = Number(o && o.maxRetries) || 1;
      if (n > max) return {}; // 熔断：避免空转
      // 从工具结果文本里抽取交付物证据：写入路径 / 预览登记
      const toolText = msgs.filter((m) => m && m.role === "toolResult").map((m) => {
        const c = m.content;
        if (Array.isArray(c)) return c.map((b) => b && (b.text || b.content) ? String(b.text || b.content) : "").join(" ");
        return typeof c === "string" ? c : "";
      }).join("\n");
      const paths = (o && Array.isArray(o.requirePaths)) ? o.requirePaths.map(String) : ["/workspace/"];
      const hasWrite = /已写入|写入成功|written|saved|created/i.test(toolText);
      const hasPath = paths.some((e) => toolText.indexOf(e) >= 0);
      const needPreview = !!(o && o.requirePreview);
      const hasPreview = /preview|预览|资源卡片/i.test(toolText);
      const bits = [];
      if (!hasWrite && !hasPath) bits.push("未发现文件写入证据（期望路径含 " + paths.join(" / ") + "）");
      if (needPreview && !hasPreview) bits.push("未发现产物预览登记证据");
      if (!bits.length) return {}; // 交付物充分，放行
      msgs.push({ role: "user", content: "[交付自检] " + bits.join("；") + "。请确认产物已真实写入工作区" + (needPreview ? "并登记预览" : "") + "，再给出终答；不要夸大未验证的结果。", timestamp: Date.now() });
      return { action: "continue" };
    },
  };

  // shim 的真实成本：每个 point 的入参归一化与返回值反解。执行器通用，
  // 但适配器必须逐点写——原方案里 normalize(args) 一笔带过的地方。
  function __hbTouched(o) {
    const s = new Set();
    for (const p of o.patches) for (const k of Object.keys(p.patch || {})) s.add(k);
    return s;
  }
  function __hbW(b, o, key) {
    return __hbTouched(o).has(key) && o.ctx[key] !== undefined ? o.ctx[key] : b;
  }
  function __hbObj(b, o, keys) {
    const t = __hbTouched(o);
    if (!t.size) return b;
    const out = Object.assign({}, b || {});
    for (const k of keys) if (t.has(k) && o.ctx[k] !== undefined) out[k] = o.ctx[k];
    return Object.keys(out).length ? out : b;
  }
  const ADAPTERS = {
    transformContext:           { norm: (a) => ({ messages: a[0], signal: a[1] }), denorm: (b, o) => __hbW(b, o, "messages") },
    convertToLlm:               { norm: (a) => ({ messages: a[0] }), denorm: (b, o) => __hbW(b, o, "messages") },
    onPayload:                  { norm: (a) => ({ payload: a[0] }), denorm: (b) => b },
    onResponse:                 { norm: (a) => ({ response: a[0] }), denorm: (b) => b },
    onProviderStreamEvent:      { norm: (a) => ({ event: a[0] }), denorm: (b) => b },
    onEvent:                    { norm: (a) => ({ event: a[0] }), denorm: (b) => b },
    onCompact:                  { norm: (a) => ({ info: a[0] }), denorm: (b) => b },
    prepareRequest:             { norm: (a) => ({ context: a[0] && a[0].context, model: a[0] && a[0].model, thinkingLevel: a[0] && a[0].thinkingLevel, signal: a[1] }), denorm: (b, o) => __hbObj(b, o, ["context", "model", "thinkingLevel"]) },
    prepareNextTurn:            { norm: (a) => ({ turnResult: a[0], signal: a[1] }), denorm: (b, o) => __hbObj(b, o, ["context", "messages", "model", "thinkingLevel"]) },
    prepareNextTurnWithContext: { norm: (a) => ({ turnResult: a[0], signal: a[1] }), denorm: (b, o) => __hbObj(b, o, ["context", "messages", "model", "thinkingLevel"]) },
    getSteeringMessages:        { norm: () => ({}), denorm: (b, o) => (o.collected.length ? (Array.isArray(b) ? b : []).concat(o.collected) : b) },
    getFollowUpMessages:        { norm: () => ({}), denorm: (b, o) => (o.collected.length ? (Array.isArray(b) ? b : []).concat(o.collected) : b) },
    beforeToolCall:             { norm: (a) => ({ assistantMessage: a[0] && a[0].assistantMessage, toolCall: a[0] && a[0].toolCall, args: a[0] && a[0].args, context: a[0] && a[0].context, signal: a[1] }), denorm: (b, o) => (o.control === "bail" ? Object.assign({}, b || {}, o.result || {}) : b) },
    getApiKey:                  { norm: (a) => ({ provider: a[0] }), denorm: (b, o) => (o.control === "bail" && o.result && o.result.apiKey ? o.result.apiKey : b) },
    afterToolCall:              { norm: (a) => ({ result: a[0], signal: a[1] }), denorm: (b, o) => (o.votes.length ? Object.assign({}, b || {}, o.result || {}) : b) },
    finishTurn:                 { norm: (a) => ({ turnResult: a[0], signal: a[1] }), denorm: (b, o) => { const act = (b && b.action === "end") ? "end" : o.decision; return act ? { action: act } : b; } },
    streamFn:                   { norm: (a) => ({ model: a[0], context: a[1], config: a[2] }), denorm: (b) => b, warn: "返回事件流队列而非 patch，仅可观测、不可改写" },
  };

  const REGS = [];       // {extId, point, use, kind, priority, dependsOn, when, onError, caps, opts, timeoutMs}
  const EXTS = new Map();// id -> {id, apiVersion, enabled, trusted, state:{scope,persist,schema}, points}
  const STATES = new Map();
  const trace = [];
  const warns = [];
  const listeners = {};

  function __hbClone(v) {
    if (v == null) return {};
    try { return JSON.parse(JSON.stringify(v)); } catch (e) { return {}; }
  }
  function __hbMs(t0) {
    return Math.round(((typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now()) - t0);
  }
  function __hbNow() {
    return (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
  }
  function __hbTruncate(msgs, max) {
    if (!Array.isArray(msgs)) return msgs;
    return msgs.map((m) => {
      if (!m || m.role !== "toolResult" || !Array.isArray(m.content)) return m;
      return Object.assign({}, m, {
        content: m.content.map((c) =>
          c && c.type === "text" && String(c.text || "").length > max
            ? Object.assign({}, c, { text: __piToolBudgetV45(String(c.text || ""), max, "HookBus 投影截断") })
            : c),
      });
    });
  }

  // 受限 when 求值器：只支持 field OP literal 与 && 连接，不执行字符串代码。
  function __hbVal(path, ctx, st) {
    const parts = String(path).split(".");
    let base = ctx;
    if (parts[0] === "ctx" || parts[0] === "context") { parts.shift(); }
    else if (parts[0] === "state") { base = st || {}; parts.shift(); }
    let v = base;
    for (const p of parts) { if (v == null) return undefined; v = v[p]; }
    return v;
  }
  function __hbLit(s) {
    s = String(s).trim();
    if (s === "true") return !0;
    if (s === "false") return !1;
    if (s === "null") return null;
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    const f = s.charCodeAt(0), l = s.charCodeAt(s.length - 1);
    if ((f === 34 && l === 34) || (f === 39 && l === 39)) return s.slice(1, -1);
    return s;
  }
  function __hbCmp(a, op, b) {
    let x = a, y = b;
    if (typeof x === "string" && typeof y === "number") x = Number(x);
    if (typeof x === "number" && typeof y === "string" && /^-?\d+(\.\d+)?$/.test(y)) y = Number(y);
    if (op === "==") return x === y;
    if (op === "!=") return x !== y;
    if (op === ">") return x > y;
    if (op === "<") return x < y;
    if (op === ">=") return x >= y;
    if (op === "<=") return x <= y;
    return !1;
  }
  function __hbWhen(when, ctx, st) {
    if (when == null || when === !0 || when === "always" || when === "") return !0;
    if (when === !1) return !1;
    if (typeof when === "object" && !Array.isArray(when))
      return __hbCmp(__hbVal(when.field, ctx, st), when.op || "==", when.value);
    if (typeof when !== "string") return !1;
    for (const part of when.split("&&")) {
      const m = part.match(/^\s*([A-Za-z_$][\w.$]*)\s*(==|!=|>=|<=|>|<)\s*(.+?)\s*$/);
      if (!m) { warns.push("when 无法解析，按 false 处理: " + part); return !1; }
      if (!__hbCmp(__hbVal(m[1], ctx, st), m[2], __hbLit(m[3]))) return !1;
    }
    return !0;
  }

  function __hbScope(scope, ctx) {
    if (scope === "per-session") return "session:" + (ctx.sessionId || "default");
    if (scope === "per-turn") return "turn:" + (ctx.sessionId || "default") + ":" + (ctx.turn || 0);
    if (scope === "per-request") return "req:" + (ctx.requestId || "default");
    return "global";
  }
  function __hbStateKey(h, base) {
    const e = EXTS.get(h.extId);
    return __hbScope((e && e.state && e.state.scope) || "global", base) + "|" + h.extId;
  }
  function stateFor(h, base) {
    const k = __hbStateKey(h, base);
    let st = STATES.get(k);
    if (!st) { st = {}; STATES.set(k, st); }
    return st;
  }
  function __hbCaps(raw, def, h) {
    if (raw == null) return {};
    if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("handler 必须返回 patch 对象");
    const allow = new Set(def.writes || []);
    if (h.caps && Array.isArray(h.caps.writes))
      for (const k of Array.from(allow)) if (!h.caps.writes.includes(k)) allow.delete(k);
    for (const k of Object.keys(raw))
      if (!allow.has(k)) throw new Error("caps 越权写入字段: " + k);
    return raw;
  }
  function __hbTopo(hs) {
    hs.sort((a, b) => a.priority - b.priority);
    const done = new Set(), out = [];
    let guard = 0;
    while (out.length < hs.length && guard++ < 1000) {
      let moved = !1;
      for (const h of hs) {
        if (done.has(h)) continue;
        const deps = (h.dependsOn || []).map((d) => hs.find((x) => x.extId === d || x.use === d)).filter(Boolean);
        if (deps.every((d) => done.has(d))) { out.push(h); done.add(h); moved = !0; }
      }
      if (!moved) {
        warns.push("dependsOn 存在环，按 priority 兜底");
        for (const h of hs) if (!done.has(h)) { out.push(h); done.add(h); }
        break;
      }
    }
    hs.length = 0;
    hs.push(...out);
  }
  function __hbMerge(out, kind, patch, h) {
    if (kind === "Waterfall") {
      Object.assign(out.ctx, patch);
      out.patches.push({ ext: h.extId, patch: patch });
    } else if (kind === "Collect") {
      const items = Array.isArray(patch.items) ? patch.items : (Array.isArray(patch.messages) ? patch.messages : []);
      for (const it of items) {
        const k = typeof it === "string" ? it : JSON.stringify(it);
        if (!out._seen.has(k)) { out._seen.add(k); out.collected.push(it); }
      }
      const max = (h.opts && h.opts.maxItems) || out.maxItems;
      if (max && out.collected.length > max) out.collected.length = max;
      out.patches.push({ ext: h.extId, patch: patch });
    } else if (kind === "Bail") {
      const hit = patch.block === !0 || patch.terminate === !0 || (out.point === "getApiKey" && !!patch.apiKey);
      if (hit) { out.control = "bail"; out.result = patch; out.patches.push({ ext: h.extId, patch: patch }); }
    } else if (kind === "Observe") {
      out.observed.push({ ext: h.extId, patch: patch });
    } else if (kind === "Decide") {
      out.votes.push({ ext: h.extId, patch: patch, priority: h.priority });
      if (patch.action === "end") out.decision = "end";
      else if (patch.action === "continue" && out.decision !== "end") out.decision = "continue";
      if (patch.cancel === true) out.decision = "cancel";
      for (const k of ["content", "details", "usage", "isError", "terminate", "messages", "message", "entries", "cancel", "action"])
        if (k in patch) out.result[k] = patch[k];
    }
  }
  async function __hbCall(h, ctx, st) {
    const f = USE[h.use] || USE.noop;
    const p = Promise.resolve().then(() => f(ctx, st, h.opts || {}, h));
    const ms = h.timeoutMs || 2000;
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("hook 超时 " + ms + "ms")), ms); });
    try { return await Promise.race([p, timeout]); } finally { clearTimeout(timer); }
  }
  function __hbEmpty(point, ctx, why) {
    return { point: point, kind: (__piP1PointDef(point) || {}).kind || "Observe", ctx: ctx, control: "continue",
      collected: [], observed: [], votes: [], patches: [], decision: null, result: {}, trace: [],
      maxItems: 0, _seen: new Set(), skipped: why };
  }
  function emit(type, payload) {
    for (const f of listeners[type] || []) {
      try { f(payload); } catch (e) { warns.push("listener error: " + String(e)); }
    }
    if (type === "hook:trace" && Array.isArray(payload)) {
      for (const t of payload) trace.push(t);
      if (trace.length > 300) trace.splice(0, trace.length - 300);
    }
  }
  async function run(point, ctx, opts) {
    const def = __piP1PointDef(point);
    if (!def) { warns.push("未知 point，忽略: " + point); return __hbEmpty(point, ctx || {}, "unknown_point"); }
    const base = Object.assign({}, ctx || {}, { point: point, hookCtx: ctx || {} });
    const hs = REGS.filter((h) => h.point === point)
      .filter((h) => { const e = EXTS.get(h.extId); return e && e.enabled && e.trusted; })
      .filter((h) => __hbWhen(h.when, base, stateFor(h, base)))
      .slice();
    if (!hs.length) return __hbEmpty(point, base, "no_handlers"); // 热路径快返回，不产生开销
    __hbTopo(hs);
    const out = { point: point, kind: def.kind, ctx: base, control: "continue",
      collected: [], observed: [], votes: [], patches: [], decision: null, result: {}, trace: [],
      maxItems: (opts && opts.maxItems) || 0, _seen: new Set() };
    const keys = new Set(hs.map((h) => __hbStateKey(h, base)));
    const snap = new Map();
    for (const k of keys) snap.set(k, __hbClone(STATES.get(k) || {}));
    let fatal = null;
    for (const h of hs) {
      const t0 = __hbNow();
      let patch = null, err = null;
      const tries = h.onError === "retry" ? 2 : 1;
      for (let a = 0; a < tries; a++) {
        try { patch = __hbCaps(await __hbCall(h, out.ctx, stateFor(h, base)), def, h); err = null; break; }
        catch (e) { err = e; }
      }
      if (err) {
        const act = h.onError || def.onError || "warn";
        out.trace.push({ ext: h.extId, point: point, ms: __hbMs(t0), status: "error",
          error: String(err.message || err), onError: act });
        if (act === "abort") { for (const kv of snap) STATES.set(kv[0], kv[1]); fatal = err; break; }
        continue; // warn / fallback / retry 耗尽：丢弃该 handler 的 patch
      }
      __hbMerge(out, def.kind, patch, h);
      out.trace.push({ ext: h.extId, point: point, ms: __hbMs(t0), status: "ok",
        patchKeys: Object.keys(patch), control: out.control });
      if (out.control === "bail") break;
    }
    if (def.kind === "Decide" && out.decision && out.control === "continue") out.control = "decide";
    emit("hook:trace", out.trace);
    if (fatal) throw fatal;
    return out;
  }
  function fire(point, ctx) {
    try {
      const p = run(point, ctx);
      if (p && p.catch) p.catch((e) => warns.push("fire error: " + String(e)));
    } catch (e) { warns.push("fire throw: " + String(e)); }
  }
  function __hbWritesIntersect(def, h, x) {
    const aw = new Set((h.caps && h.caps.writes) || def.writes || []);
    const bw = new Set((x.caps && x.caps.writes) || (__piP1PointDef(x.point) && __piP1PointDef(x.point).writes) || []);
    for (const k of aw) if (bw.has(k)) return !0;
    return !1;
  }
  function register(m) {
    const warnings = [];
    if (!m || typeof m !== "object") return { ok: !1, warnings: ["manifest 必须是对象"] };
    if (m.apiVersion !== API) {
      warnings.push("未知 apiVersion " + m.apiVersion + "，整份忽略");
      return { ok: !1, warnings: warnings };
    }
    const id = String(m.id || ("ext_" + Math.random().toString(36).slice(2, 9)));
    if (EXTS.has(id)) { warnings.push("重复 id，忽略"); return { ok: !1, warnings: warnings }; }
    const e = { id: id, apiVersion: API, enabled: !!m.enabled, trusted: !!m.trusted,
      state: Object.assign({ scope: "global", persist: !1, schema: "" }, m.state || {}), points: [] };
    EXTS.set(id, e);
    for (const h of (Array.isArray(m.hooks) ? m.hooks : [])) {
      const def = POINTS[h.point];
      if (!def) { warnings.push("未知 point 忽略: " + h.point); continue; }
      if (!USE[h.use]) { warnings.push("未知 use 忽略: " + h.use); continue; }
      if (h.kind && h.kind !== def.kind)
        warnings.push("kind 与 point 声明不符: " + h.point + " 期望 " + def.kind + " 得到 " + h.kind);
      if (h.conflict === "reject" && REGS.some((x) => x.point === h.point && __hbWritesIntersect(def, h, x))) {
        warnings.push("writes 冲突拒绝: " + h.point); continue;
      }
      REGS.push({ extId: id, point: h.point, use: h.use, kind: def.kind,
        priority: Number(h.priority) || 10, dependsOn: Array.isArray(h.dependsOn) ? h.dependsOn : [],
        when: h.when, onError: h.onError, caps: h.caps, opts: h.opts || {},
        timeoutMs: Number(h.timeoutMs) || 2000 });
      e.points.push(h.point);
    }
    if (id === "long-task" && e.enabled && e.trusted && typeof window !== "undefined")
      try { window.__piLongTaskAttach && window.__piLongTaskAttach(); } catch (err) { warns.push("todo 挂载失败: " + String(err)); }
    if (id === "todo-visual" && e.enabled && e.trusted && typeof window !== "undefined")
      try { window.__piTodoAttach && window.__piTodoAttach(); } catch (err) { warns.push("todo-visual 挂载失败: " + String(err)); }
    emit("hook:register", { id: id, warnings: warnings });
    return { ok: !0, id: id, warnings: warnings, hooks: e.points.length };
  }
  function trust(id) { const e = EXTS.get(id); if (e) e.trusted = !0; return !!e; }
  function enable(id, v) {
    const e = EXTS.get(id);
    if (e) {
      e.enabled = v === undefined ? !e.enabled : !!v;
      if (id === "long-task" && e.enabled && e.trusted && typeof window !== "undefined")
        try { window.__piLongTaskAttach && window.__piLongTaskAttach(); } catch (err) { warns.push("todo 挂载失败: " + String(err)); }
      if (id === "todo-visual" && e.enabled && e.trusted && typeof window !== "undefined")
        try { window.__piTodoAttach && window.__piTodoAttach(); } catch (err) { warns.push("todo-visual 挂载失败: " + String(err)); }
    }
    return !!e;
  }
  function unregister(id) {
    EXTS.delete(id);
    for (let i = REGS.length - 1; i >= 0; i--) if (REGS[i].extId === id) REGS.splice(i, 1);
  }
  function list() {
    return Array.from(EXTS.values()).map((e) => ({ id: e.id, apiVersion: e.apiVersion,
      enabled: e.enabled, trusted: e.trusted, state: e.state, points: e.points.slice() }));
  }
  function getState(extId, scope, ctx) {
    const key = __hbScope(scope || "global", ctx || {}) + "|" + extId;
    return STATES.get(key) || {};
  }
  function patchState(extId, patch, scope, ctx) {
    const key = __hbScope(scope || "global", ctx || {}) + "|" + extId;
    STATES.set(key, Object.assign({}, STATES.get(key) || {}, patch || {}));
    return STATES.get(key);
  }
  function shim(point, original) {
    const a = ADAPTERS[point];
    if (!a) { warns.push("shim 未知 point: " + point); return original; }
    if (a.warn) warns.push("shim " + point + ": " + a.warn);
    return async (...args) => {
      const out = await run(point, a.norm(args));
      const base = original ? await original(...args) : undefined;
      return a.denorm(base, out, args);
    };
  }
  // v10: original 优先的链式 shim。长程任务用的三点是「内核已有实现并直接传入」
  // 的插槽，必须让内核实现先跑、handler 在其输出上叠加，而不是像 v8 shim 那样覆盖。
  // 零 handler 时 run() 走 no_handlers 快返回，denorm 原样返回 base —— 与 v8 建立的
  // 「零扩展逐字节等价」不变量一致：不产生 trace、不 emit、不改入参。
  function chain(point, original, feed) {
    const a = ADAPTERS[point];
    if (!a) { warns.push("chain 未知 point: " + point); return original; }
    if (a.warn) warns.push("chain " + point + ": " + a.warn);
    return async (...args) => {
      const base = original ? await original(...args) : undefined;
      const seed = feed ? feed(base, args) : a.norm(args);
      const out = await run(point, Object.assign({}, seed || {}, { point: point }));
      return a.denorm(base, out, args);
    };
  }
  function on(type, fn) { (listeners[type] = listeners[type] || []).push(fn); return () => {
    const a = listeners[type] || [], i = a.indexOf(fn); if (i >= 0) a.splice(i, 1);
  }; }
  function stats() {
    return { apiVersion: API, points: Object.keys(POINTS).length,
      legacyPoints: Object.keys(bus.LEGACY_POINTS || {}).length, uses: Object.keys(USE).length,
      adapters: Object.keys(ADAPTERS).length, exts: EXTS.size, hooks: REGS.length,
      states: STATES.size, trace: trace.length, warns: warns.length };
  }
  const bus = { API, POINTS, USE, ADAPTERS, has, dispatch: (e, a) => __piP1DispatchEvent(e, a), register, trust, enable, unregister, list,
    run, fire, shim, chain, on, emit, getState, patchState, stats, trace, warns,
    _internals: { REGS, EXTS, STATES, USE } };
  if (typeof window !== "undefined") {
    window.__piHookBus = bus;
    window.__piHookTrace = trace;
    window.__piHookWarns = warns;
  }
  return bus;
})();


// __PI_P1_BEGIN: event plane
// P1/A · Pi 41 事件 + 原 17 HookPoint（LEGACY_POINTS）+ 58 适配器。
const __PI_P1_POINTS = {
  project_trust: { kind: "Decide", writes: ["trust", "remember", "handled"], onError: "warn" },
  resources_discover: { kind: "Waterfall", writes: ["resources", "paths", "skills", "prompts", "themes"], onError: "fallback" },
  mcp_servers_change: { kind: "Observe", writes: ["observed", "servers"], onError: "warn" },
  session_start: { kind: "Observe", writes: ["observed", "reason", "previousSessionFile"], onError: "warn" },
  session_info_changed: { kind: "Observe", writes: ["observed", "name"], onError: "warn" },
  session_before_switch: { kind: "Decide", writes: ["cancel", "reason", "targetSessionFile"], onError: "warn" },
  session_before_fork: { kind: "Decide", writes: ["cancel", "entryId", "position"], onError: "warn" },
  session_before_compact: { kind: "Decide", writes: ["cancel", "customInstructions", "instructions", "compaction"], onError: "warn" },
  session_compact: { kind: "Observe", writes: ["observed", "compactionEntry", "reason", "willRetry", "fromExtension"], onError: "warn" },
  session_compact_failed: { kind: "Observe", writes: ["observed", "errorMessage", "aborted", "willRetry", "fromExtension"], onError: "warn" },
  session_shutdown: { kind: "Observe", writes: ["observed", "reason"], onError: "warn" },
  session_before_tree: { kind: "Decide", writes: ["cancel", "customInstructions", "summary", "replaceInstructions", "label"], onError: "warn" },
  session_tree: { kind: "Observe", writes: ["observed", "newLeafId", "oldLeafId", "summaryEntry"], onError: "warn" },
  context: { kind: "Waterfall", writes: ["messages", "context", "sessionId"], onError: "fallback" },
  context_with_system: { kind: "Waterfall", writes: ["context", "messages", "system", "tools", "prompt"], onError: "fallback" },
  before_provider_request: { kind: "Waterfall", writes: ["payload", "url", "model", "messages"], onError: "fallback" },
  before_provider_headers: { kind: "Waterfall", writes: ["headers"], onError: "fallback" },
  after_provider_response: { kind: "Observe", writes: ["observed", "status", "headers", "response"], onError: "warn" },
  provider_stream_event: { kind: "Observe", writes: ["observed", "event"], onError: "warn" },
  before_agent_start: { kind: "Waterfall", writes: ["systemPrompt", "systemPromptOptions", "messages", "context"], onError: "fallback" },
  agent_start: { kind: "Observe", writes: ["observed", "agent", "event"], onError: "warn" },
  agent_end: { kind: "Observe", writes: ["observed", "agent", "messages"], onError: "warn" },
  agent_before_settle: { kind: "Decide", writes: ["entries", "action"], onError: "warn" },
  agent_settled: { kind: "Observe", writes: ["observed", "aborted", "entries"], onError: "warn" },
  ui_prompt_start: { kind: "Observe", writes: ["observed", "title", "id"], onError: "warn" },
  ui_prompt_end: { kind: "Observe", writes: ["observed", "id"], onError: "warn" },
  turn_start: { kind: "Observe", writes: ["observed", "turn", "event"], onError: "warn" },
  turn_end: { kind: "Decide", writes: ["entries", "action", "message", "toolResults"], onError: "warn" },
  message_start: { kind: "Observe", writes: ["observed", "message"], onError: "warn" },
  message_update: { kind: "Observe", writes: ["observed", "message", "delta"], onError: "warn" },
  message_end: { kind: "Decide", writes: ["message", "text", "content"], onError: "warn" },
  tool_execution_start: { kind: "Observe", writes: ["observed", "toolCall", "event"], onError: "warn" },
  tool_execution_update: { kind: "Observe", writes: ["observed", "partialResult", "event"], onError: "warn" },
  tool_execution_end: { kind: "Decide", writes: ["result", "isError", "event"], onError: "warn" },
  model_select: { kind: "Observe", writes: ["observed", "provider", "modelId"], onError: "warn" },
  thinking_level_select: { kind: "Observe", writes: ["observed", "level"], onError: "warn" },
  user_bash: { kind: "Decide", writes: ["handled", "result", "command"], onError: "fallback" },
  input: { kind: "Decide", writes: ["text", "images", "handled"], onError: "fallback" },
  tool_call: { kind: "Bail", writes: ["block", "reason", "terminate", "args"], onError: "fallback" },
  tool_result: { kind: "Decide", writes: ["content", "details", "usage", "isError"], onError: "fallback" },
  cache_warming_decision: { kind: "Decide", writes: ["action", "warm", "stop", "promptCacheKey"], onError: "warn" },
};
// 41 个事件名，逐字对齐 Pi ExtensionEvent（排除 session entry draft）。
const __PI_P1_EVENTS = Object.keys(__PI_P1_POINTS);
const __piP1Generic = (a) => ({ norm: (args) => Object.assign({}, (args && args[0]) || {}),
  denorm: (b) => b });
function __piP1PointDef(point) {
  return __piHookBus.POINTS[point] || (__piHookBus.LEGACY_POINTS || {})[point] || null;
}
function has(point) {
  return !!(__piHookBus && __piHookBus._internals && __piHookBus._internals.REGS.some((h) => h.point === point));
}
function __piP1Run(point, ctx, opts) {
  if (!has(point)) return Promise.resolve({ point: point, kind: (__piP1PointDef(point) || {}).kind,
    control: "continue", decision: null, result: {}, patches: [], observed: [], collected: [], votes: [], trace: [] });
  return __piHookBus.run(point, ctx, opts);
}
async function __piP1Emit(name, payload) {
  if (!has(name)) return null;
  return await __piHookBus.run(name, payload || {});
}
async function __piP1Decide(name, payload) {
  if (!has(name)) return {};
  const o = await __piHookBus.run(name, payload || {});
  return Object.assign({}, o.result || {}, { cancelled: !!(o.result && o.result.cancel), control: o.control });
}
const __PI_P1_ADAPTERS = {
  context: { norm: (a) => ({ messages: a && a[0] && a[0].messages, context: a && a[0] && a[0].context, sessionId: a && a[0] && a[0].sessionId }),
    denorm: (b, o) => (o.patches.length ? Object.assign({}, b || {}, o.ctx.messages ? { messages: o.ctx.messages } : {}) : b) },
  context_with_system: { norm: (a) => Object.assign({}, a && a[0] || {}),
    denorm: (b, o) => (o.patches.length ? Object.assign({}, b || {}, { context: o.ctx.context || b }) : b) },
  before_provider_request: { norm: (a) => Object.assign({}, a && a[0] || {}),
    denorm: (b, o) => (o.patches.length ? Object.assign({}, b || {}, { payload: o.ctx.payload != null ? o.ctx.payload : b.payload, url: o.ctx.url || b.url }) : b) },
  before_provider_headers: { norm: (a) => ({ headers: a && a[0] && a[0].headers }),
    denorm: (b, o) => {
      if (!o.patches.length || !o.ctx.headers) return b;
      const h = Object.assign({}, b || {}, o.ctx.headers);
      for (const k of Object.keys(h)) if (h[k] === null || h[k] === undefined) delete h[k];
      return h;
    } },
  before_agent_start: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b) => b },
  input: { norm: (a) => ({ text: a && a[0] && a[0].text, images: a && a[0] && a[0].images }),
    denorm: (b, o) => (o.patches.length ? Object.assign({}, b || {}, o.result || {}) : b) },
  turn_end: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => (o.decision ? { action: o.decision } : b) },
  message_end: { norm: (a) => ({ message: a && a[0] && a[0].message }), denorm: (b, o) => (o.result && o.result.message ? o.result.message : b) },
  tool_call: { norm: (a) => ({ toolCall: a && a[0] && a[0].toolCall, args: a && a[0] && a[0].args }),
    denorm: (b, o) => (o.control === "bail" ? Object.assign({}, b || {}, o.result || {}) : b) },
  tool_result: { norm: (a) => ({ result: a && a[0] && a[0].result, isError: a && a[0] && a[0].isError }),
    denorm: (b, o) => (o.votes.length ? Object.assign({}, b || {}, o.result || {}) : b) },
  cache_warming_decision: { norm: (a) => Object.assign({}, a && a[0] || {}),
    denorm: (b, o) => (o.decision ? Object.assign({}, b || {}, { action: o.decision }) : b) },
  project_trust: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => (o.votes.length ? Object.assign({}, b || {}, o.result || {}) : b) },
  session_before_compact: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => Object.assign({}, b || {}, o.result || {}) },
  session_before_switch: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => Object.assign({}, b || {}, o.result || {}) },
  session_before_fork: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => Object.assign({}, b || {}, o.result || {}) },
  session_before_tree: { norm: (a) => Object.assign({}, a && a[0] || {}), denorm: (b, o) => Object.assign({}, b || {}, o.result || {}) },
};
for (const name of __PI_P1_EVENTS) if (!__PI_P1_ADAPTERS[name]) __PI_P1_ADAPTERS[name] = __piP1Generic(name);
const __PI_LEGACY_POINTS = Object.assign({}, __piHookBus.POINTS);
for (const k of Object.keys(__piHookBus.POINTS)) delete __piHookBus.POINTS[k];
Object.assign(__piHookBus.POINTS, __PI_P1_POINTS);
Object.assign(__piHookBus.ADAPTERS, __PI_P1_ADAPTERS);
__piHookBus.LEGACY_POINTS = __PI_LEGACY_POINTS;
__piHookBus.has = has;
__piHookBus.dispatch = (evt, agent) => __piP1DispatchEvent(evt, agent);
__piHookBus.P1 = { events: __PI_P1_EVENTS.slice(), points: __PI_P1_POINTS,
  legacy: __PI_LEGACY_POINTS, adapters: __PI_P1_ADAPTERS,
  emit: __piP1Emit, decide: __piP1Decide, run: __piP1Run, has: has };

// agent core 10 事件桥接：Observe 只读，Decide 回写 evt，agent_end 前后串接 settle 事件。
const __PI_P1_CORE = {
  agent_start: "agent_start", agent_end: "agent_end", turn_start: "turn_start", turn_end: "turn_end",
  message_start: "message_start", message_update: "message_update", message_end: "message_end",
  tool_execution_start: "tool_execution_start", tool_execution_update: "tool_execution_update",
  tool_execution_end: "tool_execution_end",
};
// 保留 v40 B9 静态锚点：Ps 里 `const d = ss(...)` 原样存在，P1 在包装函数里做请求瀑布。
async function __piP1Provider(d, t, i, r) {
  if (d && d.body) {
    const __p1pr = await __piP1Run("before_provider_request", { payload: d.body, url: d.url, model: t.model, messages: r, sessionId: t.sessionId || "" });
    if (__p1pr.patches.length) {
      if (__p1pr.ctx.payload != null) d.body = __p1pr.ctx.payload;
      if (__p1pr.ctx.url) d.url = __p1pr.ctx.url;
    }
    const __fixed = __piApplyProviderCompat(d, t, r);
    if (__fixed && __fixed !== d) { d.body = __fixed.body; d.headers = __fixed.headers; d.url = __fixed.url; }
    const __p1ph = await __piP1Run("before_provider_headers", { headers: d.headers, model: t.model, sessionId: t.sessionId || "" });
    if (__p1ph.patches.length && __p1ph.ctx.headers) {
      const __nh = Object.assign({}, d.headers || {}, __p1ph.ctx.headers);
      for (const __k of Object.keys(__nh)) if (__nh[__k] === null || __nh[__k] === undefined) delete __nh[__k];
      d.headers = __nh;
    }
    const __p1w = await __piP1Run("cache_warming_decision", { model: t.model, messages: r, sessionId: t.sessionId || "" });
    const __p1wa = __p1w.decision || (__p1w.result && __p1w.result.action) || (__p1w.ctx && __p1w.ctx.warm ? "warm" : null);
    if (__p1wa === "stop") delete d.body.prompt_cache_key;
    else if (__p1wa === "warm" && !d.body.prompt_cache_key) d.body.prompt_cache_key = String(t.sessionId || "warm");
  }
  const u = await fn(d, t, i, r);
  await __piP1Emit("after_provider_response", { status: u && u.status, headers: u && u.headers, response: u, sessionId: t.sessionId || "" });
  return u;
}
async function __piP1DispatchEvent(evt, agent) {
  if (!evt || !agent) return true;
  const name = __PI_P1_CORE[evt.type];
  if (!name) return true;
  if (!has(name) && !has("agent_before_settle") && !has("agent_settled")) return true;
  const ctx = { event: evt, agent: agent, message: evt.message, toolCall: evt.toolCall,
    partialResult: evt.partialResult, result: evt.result, isError: evt.isError,
    messages: evt.messages, toolResults: evt.toolResults, sessionId: agent.runSessionId || "" };
  const o = await __piHookBus.run(name, ctx);
  if (name === "message_end" && o.result && o.result.message) evt.message = o.result.message;
  if (name === "turn_end") {
    if (o.result && o.result.message) evt.message = o.result.message;
    const action = o.decision || (o.result && o.result.action);
    if (action) evt.__hookAction = action;
  }
  if (name === "tool_execution_end") {
    if (o.result && "result" in o.result) evt.result = o.result.result;
    if (o.result && "isError" in o.result) evt.isError = o.result.isError;
  }
  if (name === "agent_end" && (has("agent_before_settle") || has("agent_settled"))) {
    const pre = await __piHookBus.run("agent_before_settle", { entries: evt.messages || [], action: evt.__hookAction || null, agent: agent });
    if (pre.result && pre.result.entries) evt.messages = pre.result.entries;
    if (pre.result && pre.result.action) evt.__hookAction = pre.result.action;
    await __piP1Emit("agent_settled", { aborted: !!agent.stopped, entries: evt.messages || [], sessionId: ctx.sessionId });
  }
  return true;
}
if (typeof window !== "undefined") {
  window.__piHookBus = __piHookBus;
  window.__piHookBusP1 = __piHookBus.P1;
  window.__piHookBusNotifyMcpChange = (servers) => __piHookBus.run("mcp_servers_change", { servers: servers || [] });
  window.__piHookBusSelectThinkingLevel = (level) => __piHookBus.run("thinking_level_select", { level: level });
}
// __PI_P1_END: event plane

// ── v10: 长程任务清单工具（默认不挂载，零扩展等价） ──────────────────
// 仅在 long-task manifest 被 register()+enable() 后，由 buildAgent 注册的
// window.__piLongTaskAttach() 追加进 agent.state.tools（Fm 的 setter 支持运行时替换）。
const __piTodoTool = {
  name: "todo",
  label: "长程任务清单",
  description: "维护长程任务清单。传入 items（步骤文本数组）建立/更新清单；done（已完成步骤文本或序号数组）标记完成。清单快照会注入后续请求上下文，供结束自检核对机器事实。",
  parameters: {
    type: "object",
    properties: {
      items: { type: "array", items: { type: "string" }, description: "按顺序的步骤文本" },
      done: { type: "array", items: { type: "string" }, description: "已完成的步骤文本或序号" },
    },
    required: ["items"],
  },
  async execute(y, f) {
    const items = Array.isArray(f.items) ? f.items.map(String) : [];
    const done = new Set(Array.isArray(f.done) ? f.done.map(String) : []);
    const list = items.map((t, i) => ({ text: t, status: done.has(t) || done.has(String(i)) ? "done" : "pending" }));
    const snap = list.map((x, i) => (i + 1) + ". [" + (x.status === "done" ? "x" : " ") + "] " + x.text).join("\n");
    try { __piHookBus.patchState("long-task", { items: list, todoSnapshot: snap, checks: 0 }); } catch (e) {}
    return de("已更新长程任务清单：\n" + snap, { items: list });
  },
};

// ── v28: 可视化任务清单扩展（默认不挂载，纯新增）────────────────────────
// 状态只在 HookBus "todo" 命名空间保存一份；todo_write 仅在 todo-visual
// 扩展被显式 register+trust+enable（或 window.__piTodo.enable()）后挂载。
const __PI_TODO_MAX_ITEMS = 30, __PI_TODO_MAX_TEXT = 200, __PI_TODO_MAX_FORM = 120;
const __PI_TODO_STATUS = { pending: 1, in_progress: 1, completed: 1 };
function __piNormTodoStatus(v) {
  let s = String(v == null ? "" : v).toLowerCase().trim();
  if (s === "doing" || s === "running" || s === "in-progress" || s === "in progress" || s === "active") s = "in_progress";
  else if (s === "done" || s === "finished" || s === "complete" || s === "✓" || s === "x") s = "completed";
  else if (s !== "pending" && s !== "in_progress" && s !== "completed") s = "pending";
  return s;
}
function __piTodoEsc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function __piNormalizeTodo(args, prev) {
  const a = args && typeof args === "object" ? args : {};
  const op = a.op === "update" || a.op === "clear" ? a.op : "replace";
  const P = prev && typeof prev === "object" ? prev : { items: [], version: 0 };
  let items = [];
  if (op === "update" && Array.isArray(P.items)) items = P.items.slice().map((x) => Object.assign({}, x));
  let raw = op === "clear" ? [] : (Array.isArray(a.items) ? a.items : []);
  const keyOf = (it) => (it && typeof it.id === "string" && it.id)
    ? "id:" + it.id : "tx:" + String((it && it.text) || "").trim().toLowerCase();
  const seen = new Set();
  for (const r of raw) {
    const o = r && typeof r === "object" ? r : { text: String(r) };
    const text = String(o.text == null ? "" : o.text).slice(0, __PI_TODO_MAX_TEXT);
    if (!text) continue;
    const item = {
      id: (typeof o.id === "string" && o.id) ? o.id : text,
      text: text,
      activeForm: String(o.activeForm == null ? "" : o.activeForm).slice(0, __PI_TODO_MAX_FORM),
      status: __piNormTodoStatus(o.status),
      note: String(o.note == null ? "" : o.note).slice(0, __PI_TODO_MAX_TEXT),
      updatedAt: Date.now(),
    };
    const k = keyOf(item);
    const idx = items.findIndex((x) => keyOf(x) === k);
    if (idx >= 0) items[idx] = item; else { items.push(item); seen.add(k); }
    if (items.length >= __PI_TODO_MAX_ITEMS) break;
  }
  // 去重兜底（同 id 或同 text 保留最后一次）
  const out = [], idx = new Map();
  for (const it of items) { const k = keyOf(it); if (idx.has(k)) out[idx.get(k)] = it; else { idx.set(k, out.length); out.push(it); } }
  return { items: out, version: (P.version || 0) + 1, updatedAt: Date.now(), source: "tool" };
}
function __piTodoGet() {
  try {
    const s = __piHookBus.getState("todo", "global") || {};
    return s.state && Array.isArray(s.state.items)
      ? s.state : { items: [], version: 0, updatedAt: 0, source: "none" };
  } catch (e) { return { items: [], version: 0, updatedAt: 0, source: "none" }; }
}
function __piTodoCommit(state) {
  try { __piHookBus.patchState("todo", { state: state }); } catch (e) {}
  try { __piHookBus.emit("todo:change", state); } catch (e) {}
  try { if (typeof window !== "undefined" && window.__piTodoRender) window.__piTodoRender(state); } catch (e) {}
  return state;
}

// 可视化任务清单工具（默认不挂载；见 __piTodoVisualManifest）。
const __piTodoWriteTool = {
  name: "todo_write",
  label: "任务清单",
  description: "维护可视化任务清单（Task list 卡片）。items 为 [{text,status,activeForm?}]，status 取 pending|in_progress|completed；op=replace|update|clear，默认 replace。用于让 Task list 卡片随任务进度实时更新。",
  parameters: {
    type: "object",
    properties: {
      op: { type: "string", enum: ["replace", "update", "clear"], description: "默认 replace" },
      items: { type: "array", items: { type: "object", properties: {
        text: { type: "string" },
        status: { type: "string", enum: ["pending", "in_progress", "completed"] },
        activeForm: { type: "string" },
      }, required: ["text"] } },
      note: { type: "string" },
    },
    required: ["items"],
  },
  async execute(y, f) {
    const prev = __piTodoGet();
    const state = __piNormalizeTodo(f, prev);
    __piTodoCommit(state);
    const done = state.items.filter((x) => x.status === "completed").length;
    const brief = state.items.map((x) =>
      (x.status === "completed" ? "✓" : x.status === "in_progress" ? "◐" : "○") +
      (x.status === "in_progress" && x.activeForm ? x.activeForm : x.text)
    ).join("  ");
    return de("任务清单(" + done + "/" + state.items.length + ")：\n" + brief, { state: state });
  },
};

// manifest 默认关闭：enabled/trusted 均为 false → 默认不挂载 todo_write。
const __piTodoVisualManifest = {
  id: "todo-visual", apiVersion: 1, enabled: false, trusted: false,
  state: { scope: "global", persist: false }, hooks: [],
};

// 宿主 API + 卡片渲染（纯新增，挂到 window，供工具/预览/回测驱动）。
(function () {
  let factory = null;
  const subs = [];
  function emitChange(state) { subs.slice().forEach((fn) => { try { fn(state); } catch (e) {} }); }
  try { __piHookBus.on("todo:change", emitChange); } catch (e) {}

  function defaultRender(state) {
    if (typeof document === "undefined") return;
    const host = document.querySelector(".pi-cards");
    if (!host) return;
    let card = host.querySelector("details.pi-todo");
    if (!card) {
      card = document.createElement("details");
      card.className = "pi-think pi-todo";
      card.open = true; // 未完成保持展开（对齐截图）；全部完成后下方 setTimeout 自动折叠
      card.innerHTML = '<summary><span class="pi-ico">▤</span>' +
        '<span class="pi-name">Task list</span>' +
        '<span class="pi-status" data-count="0/0">0/0</span>' +
        '<span class="pi-chev">›</span></summary><div class="pi-body"></div>';
      host.appendChild(card);
    }
    const cur = Number(card.getAttribute("data-version") || 0);
    if (state.version < cur) return; // 乱序保护：旧版本不回退
    card.setAttribute("data-version", String(state.version));
    const done = state.items.filter((x) => x.status === "completed").length;
    const st = card.querySelector(".pi-status");
    if (st) { st.textContent = done + "/" + state.items.length; st.setAttribute("data-count", done + "/" + state.items.length); }
    const body = card.querySelector(".pi-body");
    if (body) {
      body.innerHTML = state.items.map((x) => {
        const cls = x.status === "completed" ? "done" : x.status === "in_progress" ? "in_progress" : "pending";
        const ico = x.status === "completed" ? "✓"
          : x.status === "in_progress" ? '<span class="pi-todo-spin" aria-label="进行中"></span>' : "○";
        const txt = x.status === "in_progress" && x.activeForm ? x.activeForm : x.text;
        return '<div class="pi-todo-row ' + cls + '"><span class="pi-todo-ico">' + ico + '</span>' +
          '<span class="pi-todo-text' + (x.status === "in_progress" ? " strong" : "") + '">' +
          __piTodoEsc(txt) + '</span></div>';
      }).join("") || '<div class="pi-todo-empty">暂无任务 · 由 todo_write 维护</div>';
    }
    if (state.items.length && done === state.items.length) {
      card.classList.remove("running");
      setTimeout(function () { card.open = false; }, 3000);
    }
  }
  function doRender(state) {
    state = state || __piTodoGet();
    if (factory) { try { factory(state); return; } catch (e) {} }
    defaultRender(state);
  }
  window.__piTodoRender = doRender;
  window.__piTodo = {
    get: __piTodoGet,
    set: function (s) { return __piTodoCommit(__piNormalizeTodo(Object.assign({}, s || {}, { op: "replace" }), __piTodoGet())); },
    update: function (patches) { return __piTodoCommit(__piNormalizeTodo({ op: "update", items: patches || [] }, __piTodoGet())); },
    clear: function () { return __piTodoCommit(__piNormalizeTodo({ op: "clear" }, __piTodoGet())); },
    subscribe: function (fn) { if (typeof fn === "function") subs.push(fn); return function () { const i = subs.indexOf(fn); if (i >= 0) subs.splice(i, 1); }; },
    render: function (s) { doRender(s); },
    mount: function () { doRender(); },
    unmount: function () { if (typeof document !== "undefined") { const c = document.querySelector("details.pi-todo"); if (c && c.parentElement) c.parentElement.removeChild(c); } },
    setFactory: function (fn) { factory = fn; },
    // 便捷启用：显式 trust+enable todo-visual → 触发 attach（默认不调用）。
    enable: function () {
      try {
        let listed = false;
        try { listed = (__piHookBus.list() || []).some((x) => x && x.id === "todo-visual"); } catch (e) {}
        if (!listed) __piHookBus.register(__piTodoVisualManifest);
        __piHookBus.trust("todo-visual");
        __piHookBus.enable("todo-visual", true);
        return true;
      } catch (e) { return false; }
    },
    disable: function () { try { __piHookBus.enable("todo-visual", false); } catch (e) {} return true; },
  };
})();

function Rs(t, e) {
  const s = __piResolveExts(t.getExtensions()).active
    .flatMap((i) =>
      i.kind === "before-tool" && Array.isArray(i.config?.denyTools) ? i.config.denyTools : [],
    );
  const __base = rg(
    ig(() => e),
    t.getMode().allowedTools.filter((i) => !s.includes(i)),
  ).filter((n) => n.name !== "skill" || t.getSkills().some((k) => k.enabled));
  return __piSubAttach(__base, t, e);
}
function Gi(t, e = zg(t)) {
  const n = t.getMode(),
    s = {};
  (s.project = `<project_context>
${t.getAgentsMd()}
</project_context>`),
    (s.skills = `<available_skills>
${lp(t.getSkills())}
</available_skills>`),
    (s.mode = `<active_mode name="${n.name}">
${n.prompt}
</active_mode>`);
  for (const r of __piResolveExts(t.getExtensions()).active) (s[`ext_${r.id}`] = r.prompt);
  s.runtime = `<runtime>
工作区路径：${e.workspace}。文件按会话隔离：write/edit/delete 只作用于当前会话，其他会话不可见；/AGENTS.md 与 /skills/** 为共享只读资源。工具：以本轮实际挂载的工具定义为准，含 crawl（抓取外部 https 网页，原文落盘 /workspace/crawl/ 供 read 读取）、read/write/edit/list/delete/preview/shell/grep/find/extract（preview 把产物登记到对话末尾资源卡片；extract 处理 /artifacts/** 上传附件）。${(t.getSkills() || []).some((k) => k.enabled && !k.disableModelInvocation) ? __PI_V2.renderPolicy() : "当前没有可用的 Skill，禁止调用 skill 工具或编造 skill 名。"}运行态：浏览器，无系统 shell；复杂 Node 任务可经 WebContainer（/container）执行。
</runtime>`;
  const i = Rs(t, e)
    .filter((x) => x.name !== "skill" || t.getSkills().some((k) => k.enabled))
    .map(ln);
  return { role: "system", content: Ug, sections: s, toolsAdded: i, timestamp: Date.now() };
}
class qg {
  agent;
  h;
  session;
  toolCtx;
  messageEntryIds = new WeakMap();
  busy = !1;
  runConfig;
  runSkills;
  runWorkspace;
  runSessionId;
  requestCount = 0;
  stopped = !1;
  compactionController;
  lastAutoCompactLeaf;
  pending = [];
  saves = Promise.resolve();
  constructor(e) {
    (this.h = e), (this.session = e.getSession());
    const n = this;
    (this.toolCtx = {
      get workspace() {
        return n.runWorkspace ?? n.session.workspace;
      },
      get sessionId() {
        return n.runSessionId ?? n.session.id;
      },
      get skills() {
        return n.runSkills ?? n.h.getSkills();
      },
      onPreview: (s) => e.onPreview(s),
      onFileChange: (s) => e.onFileChange(s),
      // v14.7：主循环实际用的是 this.toolCtx（不是 Gi 的默认参数 zg(t)），
      // 必须在这里把宿主扩展列表带给工具，否则 extension 工具取不到 getExtensions。
      getExtensions: () => e.getExtensions(),
    }),
      Qt(this.session).some((s) => s.role === "system") ||
        (qi(this.session, Gi(e, this.toolCtx)), this.save().catch(() => {})),
      (this.agent = this.buildAgent());
  }
  config() {
    return this.runConfig ?? this.h.getConfig();
  }
  save() {
    const e = this.saves.then(() => this.h.onSave());
    return (this.saves = e.catch((n) => this.h.onError(n?.message || String(n)))), e;
  }
  buildAgent() {
    const e = new Um({
      initialState: {
        messages: Qt(this.session),
        tools: Rs(this.h, this.toolCtx),
        model: Hi(this.config()),
        thinkingLevel: "off",
      },
      streamFn: Eg(() => this.config()),
      convertToLlm: (n) =>
        n.filter((s) => ["system", "user", "assistant", "toolResult"].includes(s.role)),
      transformContext: __piHookBus.chain("transformContext", async (n) => {
        let s = Dg(n, this.config());
        for (const i of this.h
          .getExtensions()
          .filter((r) => r.enabled && r.trusted && r.kind === "context")) {
          const r = Math.max(500, Math.min(6e4, Number(i.config?.maxToolChars) || 5e3));
          s = s.map((o) =>
            o.role === "toolResult"
              ? {
                  ...o,
                  content: o.content.map((l) =>
                    l.type === "text" && l.text.length > r
                      ? {
                          ...l,
                          // v45：头尾保真（旧实现只留开头，失败/报错在尾部被丢）
                          text: __piToolBudgetV45(l.text, r, "扩展截断，仅影响此次请求"),
                        }
                      : l,
                  ),
                }
              : o,
          );
        }
        return s;
      }, (base, args) => ({ messages: Array.isArray(base) ? base : args[0] })),
      prepareNextTurn: async (n) => {
        this.assertCurrentSession(n);
        const s = await this.autoCompact(n);
        return this.assertCurrentSession(n), s?.compacted ? this.turnUpdate() : void 0;
      },
      prepareRequest: async (n, s) => {
        if ((this.assertCurrentSession(s), this.requestCount >= 80))
          throw new Error("已达到每次发送最多 80 轮的安全上限。");
        const i = await this.autoCompact(s);
        return (
          this.assertCurrentSession(s),
          this.requestCount++,
          i?.compacted ? this.turnUpdate() : void 0
        );
      },
      finishTurn: __piHookBus.chain("finishTurn", () => {
        if (this.stopped || this.requestCount >= 80)
          return (
            this.stopped ||
              this.h.onError("已达到每次发送最多 80 轮的安全上限，未消费队列已保留。"),
            { action: "end" }
          );
      }),
      // v8: 只给这两个「内核已预留、one-agent 从未传入」的插槽做 shim。
      // shim() 不带 original：零扩展时 denorm 返回 undefined，等价于从未传入。
      beforeToolCall: __piHookBus.shim("beforeToolCall"),
      afterToolCall: __piHookBus.shim("afterToolCall"),
      toolExecution: "sequential",
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
    });
    if (typeof window !== "undefined")
      window.__piLongTaskAttach = () => {
        const cur = e.state.tools;
        if (!cur.some((x) => x && x.name === "todo")) e.state.tools = cur.concat([__piTodoTool]);
      };
    if (typeof window !== "undefined")
      window.__piTodoAttach = () => {
        const cur = e.state.tools;
        if (!cur.some((x) => x && x.name === "todo_write")) e.state.tools = cur.concat([__piTodoWriteTool]);
      };
    return e.subscribe((n) => this.onPiEvent(n)), e;
  }
  assertCurrentSession(e) {
    if ((e?.throwIfAborted(), this.stopped)) throw new DOMException("已中止", "AbortError");
    if (this.h.getSession() !== this.session)
      throw new Error("运行中不能切换会话，请停止后再恢复。");
  }
  turnUpdate() {
    return {
      context: {
        messages: this.agent.state.messages.slice(),
        tools: this.agent.state.tools.slice(),
      },
    };
  }
  async onPiEvent(e) {
    if (e.type === "message_end") {
      const n = e.message;
      if (!this.messageEntryIds.has(n)) {
        const s =
          n.role === "system"
            ? hn(this.session, { type: "system_checkpoint", message: n, meta: { checkpoint: !1 } })
            : zm(this.session, n);
        this.messageEntryIds.set(n, s.id);
      }
      (this.pending = this.pending.filter((s) => s.message !== n)),
        this.notifyQueues(),
        await this.save();
    } else e.type === "agent_end" && (await this.save());
    this.h.onEvent(e);
  }
  async autoCompact(e) {
    const n = this.config();
    // v16：上一轮 400「输入过长」会置位，下一轮无条件强制压缩，绕开估算与 leaf 去重。
    const __forced = globalThis.__piForceCompactNext === !0;
    if (__forced) globalThis.__piForceCompactNext = !1;
    if (
      (!this.h.isAutoCompact() && !__forced) ||
      !n.model ||
      (!Ng(ht(this.agent.state.messages), n) && !__forced) ||
      (this.lastAutoCompactLeaf === this.session.leafId && !__forced)
    )
      return;
    this.lastAutoCompactLeaf = this.session.leafId;
    const s = await this.runCompaction("auto", __forced, e);
    return (this.lastAutoCompactLeaf = this.session.leafId), s;
  }
  async runCompaction(e, n, s, i) {
    const __p1reason = e === "auto" ? "threshold" : e;
    const __p1before = await __piP1Decide("session_before_compact", { reason: __p1reason,
      willRetry: !!n, fromExtension: false, sessionId: this.session && this.session.id, customInstructions: null });
    if (__p1before.cancelled) return { compacted: false, aborted: true, cancelled: true };
    if (this.compactionController) throw new Error("压缩已在进行中。");
    const r = new AbortController();
    this.compactionController = r;
    const o = () => r.abort();
    (s?.aborted || this.stopped) && r.abort(), s?.addEventListener("abort", o, { once: !0 });
    let l;
    try {
      return (
        this.h.onCompactionState?.({ status: "start", reason: e }),
        (l = await Fg(this.agent, this.session, this.config(), r.signal, {
          force: n,
          omitEntryIds: i,
        })),
        l.compacted
          ? (await __piP1Emit("session_compact", { compactionEntry: l.entry || l.summaryEntry || null,
              reason: __p1reason, willRetry: !!n, fromExtension: false, sessionId: this.session && this.session.id }),
            await this.save(),
            this.h.onCompact({ before: l.before, after: l.after, summary: l.summary || "" }))
          : l.error && !l.aborted && (await __piP1Emit("session_compact_failed", {
              errorMessage: l.error, aborted: false, willRetry: !!n, fromExtension: false,
              sessionId: this.session && this.session.id }), this.h.onError(`压缩失败：${l.error}`)),
        l
      );
    } finally {
      s?.removeEventListener("abort", o),
        (this.compactionController = void 0),
        this.h.onCompactionState?.({
          status: "end",
          reason: e,
          aborted: r.signal.aborted || l?.aborted,
          error: l?.error,
        });
    }
  }
  restore() {
    if (this.isBusy) return this.h.onError("运行或压缩中不能恢复/切换会话。"), !1;
    this.clearQueues(), (this.session = this.h.getSession());
    let e = Qt(this.session);
    return (
      e.some((n) => n.role === "system") ||
        (qi(this.session, Gi(this.h, this.toolCtx)),
        (e = Qt(this.session)),
        this.save().catch(() => {})),
      this.agent.reset(),
      (this.agent.state.messages = e),
      (this.agent.state.tools = Rs(this.h, this.toolCtx)),
      (this.agent.state.model = Hi(this.h.getConfig())),
      (this.messageEntryIds = new WeakMap()),
      (this.lastAutoCompactLeaf = void 0),
      (this.stopped = !1),
      !0
    );
  }
  refresh() {
    return this.isBusy
      ? (this.h.onError("运行或压缩中不能刷新配置或工具。"), !1)
      : this.h.getSession() !== this.session
        ? (this.h.onError("请先恢复当前会话。"), !1)
        : (qi(this.session, Gi(this.h, this.toolCtx)),
          (this.agent.state.messages = Qt(this.session)),
          (this.agent.state.tools = Rs(this.h, this.toolCtx)),
          (this.agent.state.model = Hi(this.h.getConfig())),
          (this.lastAutoCompactLeaf = void 0),
          this.save().catch(() => {}),
          !0);
  }
  get isBusy() {
    return this.busy || !!this.compactionController || this.agent.state.isStreaming;
  }
  get queuedMessages() {
    return {
      steering: this.pending.filter((e) => e.kind === "steering").map((e) => e.text),
      followUp: this.pending.filter((e) => e.kind === "followUp").map((e) => e.text),
    };
  }
  notifyQueues() {
    this.h.onQueuesChange?.(this.queuedMessages);
  }
  async send(e, n) {
    if (this.isBusy) {
      this.h.onError("Agent 正在运行，请使用 steering 或 follow-up。");
      return;
    }
    if (this.h.getSession() !== this.session) {
      this.h.onError("请先恢复当前会话。");
      return;
    }
    const s = e.trim();
    if (!s && !n?.length) return;
    let i = s;
    const r = s.match(/^\/skill:([a-z0-9_-]+)\s*([\s\S]*)$/i);
    if (r) {
      const l = this.h.getSkills().find((a) => a.name === r[1] || a.name === `skill-${r[1]}`);
      l
        ? (i = `<skill name="${l.name}">
${l.content}
</skill>

${r[2] || "请按该 skill 的规范执行。"}`)
        : this.h.onError(
            `未找到 skill：${r[1]}。当前没有可用的 skill，请直接描述任务，不要编造名称`,
          );
    }
    const o = ca(this.session);
    (this.busy = !0),
      (this.stopped = !1),
      (this.requestCount = 0),
      (this.lastAutoCompactLeaf = void 0),
      (this.runConfig = { ...this.h.getConfig() }),
      (this.runSkills = JSON.parse(JSON.stringify(this.h.getSkills()))),
      (this.runWorkspace = this.session.workspace),
      (this.runSessionId = this.session.id);
    try {
      await this.agent.prompt(i, n);
      const l = this.agent.state.messages[this.agent.state.messages.length - 1];
      if (
        !this.stopped &&
        this.requestCount < 80 &&
        l?.role === "assistant" &&
        l.stopReason === "error" &&
        this.isOverflow(l)
      ) {
        const a = this.messageEntryIds.get(l);
        if (
          a &&
          (await this.runCompaction("overflow", !0, void 0, [a])).compacted &&
          !this.stopped
        ) {
          this.assertCurrentSession();
          const d = this.agent.state.messages[this.agent.state.messages.length - 1];
          (d?.role === "user" || d?.role === "toolResult") && (await this.agent.continue());
        }
      }
    } catch (l) {
      !this.stopped && l?.name !== "AbortError" && this.h.onError(l?.message || String(l));
    } finally {
      this.agent.clearAllQueues();
      for (const l of this.pending)
        l.kind === "steering" ? this.agent.steer(l.message) : this.agent.followUp(l.message);
      this.notifyQueues();
      try {
        await this.save();
      } finally {
        (this.runConfig = void 0),
          (this.runSkills = void 0),
          (this.runWorkspace = void 0),
          (this.runSessionId = void 0),
          (this.busy = !1),
          o();
      }
    }
    return this.queuedMessages;
  }
  isOverflow(e) {
    return (
      qp(e, this.config().contextWindow) || /上下文.*(超|溢)|输入.*过长/.test(e.errorMessage || "")
    );
  }
  enqueue(e, n) {
    if (!n.trim()) return;
    const s = { role: "user", content: n.trim(), timestamp: Date.now() };
    this.pending.push({ kind: e, text: n.trim(), message: s }),
      e === "steering" ? this.agent.steer(s) : this.agent.followUp(s),
      this.notifyQueues();
  }
  steer(e) {
    this.enqueue("steering", e);
  }
  followUp(e) {
    this.enqueue("followUp", e);
  }
  abort() {
    return (
      (this.stopped = !0),
      this.compactionController?.abort(),
      this.agent.abort(),
      this.queuedMessages
    );
  }
  clearQueues() {
    const e = this.queuedMessages;
    return (this.pending = []), this.agent.clearAllQueues(), this.notifyQueues(), e;
  }
  async compactNow() {
    const e = ht(this.agent.state.messages);
    if (this.isBusy || this.h.getSession() !== this.session)
      return (
        this.h.onError("运行、压缩或会话未恢复时不能手动压缩。"),
        { compacted: !1, before: e, after: e }
      );
    const n = ca(this.session);
    (this.busy = !0), (this.stopped = !1);
    try {
      const s = await this.runCompaction("manual", !0);
      return { compacted: s.compacted, before: s.before, after: s.after };
    } finally {
      (this.busy = !1), n();
    }
  }
}
async function Vn(t = "/workspace", e) {
  const n = ["/AGENTS.md"];
  let s = "";
  for (const r of t.split("/").filter(Boolean)) (s += "/" + r), n.push(s + "/AGENTS.md");
  return (
    await Promise.all(
      n.map(async (r, o) => {
        const a = await _p(o === 0 ? H : e || H, r);
        return a
          ? `<!-- ${r} -->
${a}`
          : "";
      }),
    )
  ).filter(Boolean).join(`

`);
}
const ut = 3,
  ic = 720 * 3600 * 1e3;
function Bg(t, e) {
  const n = [t, e].filter(Boolean);
  if (n.length) return n.length === 1 ? n[0] : AbortSignal.any(n);
}
async function Ki(t, e, n, s) {
  const i = ss({ ...t, tools: "prompt" }, "", [], n, !1);
  return (i.body.max_tokens = e), fn(i, { ...t }, !1, s);
}
const Wg = [2048, 4096, 8192];
async function rc(t, e = {}, n, s) {
  const i = Bg(n, s),
    r = await Ne.acquire(t.providerId || "", t.rpm || {}, { probe: !0, signal: i });
  try {
    if (t.format === "gemini") {
      const y = (await nc(t, i)).find((f) => f.id === t.model)?.declared || {};
      return {
        maxOutput: y.maxOutput || e.maxOutput || 8192,
        outputSource: y.maxOutput ? "declared" : "unknown",
        contextWindow: y.contextWindow || e.contextWindow,
        contextSource: y.contextWindow ? "declared" : "unknown",
        confidence: y.maxOutput ? 2 : 0,
        requestsUsed: 0,
        detail: y.maxOutput
          ? `Gemini 静默截断型：models API 声明 ctx ${y.contextWindow} / out ${y.maxOutput}`
          : "Gemini models API 未返回声明容量，保持手动值",
      };
    }
    const o = { role: "user", content: "ping", timestamp: Date.now() };
    if (!!(e.contextWindow && e.maxOutput)) {
      const g = await Ki(t, e.maxOutput, [o], i);
      let b = e.maxOutput,
        y = "declared",
        f = !1;
      if (!g.ok) {
        const R = await dt(g),
          D = Es(R);
        if (D?.maxOutput) (b = D.maxOutput), (y = "probed"), (f = !0);
        else if (g.status === 401 || g.status === 403)
          throw new Error(`密钥无效（HTTP ${g.status}）`);
      }
      const k = "x ".repeat(Math.max(16, Math.floor(e.contextWindow / 2))),
        T = await Ki(t, 1, [{ role: "user", content: k, timestamp: Date.now() }], i);
      let _ = e.contextWindow,
        P = "declared";
      if (!T.ok) {
        const R = await dt(T),
          D = Es(R);
        D?.contextWindow &&
          (D.contextWindow < _ && (f = !0), (_ = Math.min(_, D.contextWindow)), (P = "probed"));
      }
      return {
        maxOutput: b,
        outputSource: y,
        contextWindow: _,
        contextSource: P,
        confidence: f ? 1 : 2,
        requestsUsed: 2,
        detail: `声明值校验${f ? "（错误解析出更小上限，已写回）" : "通过"}：ctx ${_} / out ${b}`,
      };
    }
    const a = await Promise.allSettled(Wg.map((g) => Ki(t, g, [o], i)));
    let c,
      d,
      u = !0,
      h;
    for (const g of a) {
      if (g.status !== "fulfilled") {
        (u = !1), (h = h || String(g.reason?.message || g.reason));
        continue;
      }
      const b = g.value;
      if (b.ok) continue;
      u = !1;
      const y = await dt(b),
        f = Es(y);
      if (
        (f?.maxOutput && (c = c === void 0 ? f.maxOutput : Math.min(c, f.maxOutput)),
        f?.contextWindow && (d = d === void 0 ? f.contextWindow : Math.min(d, f.contextWindow)),
        b.status === 401 || b.status === 403)
      )
        throw new Error(`密钥无效（HTTP ${b.status}）`);
    }
    if (c)
      return {
        maxOutput: c,
        outputSource: "probed",
        contextWindow: d,
        contextSource: d ? "probed" : "unknown",
        confidence: 2,
        requestsUsed: 3,
        detail: `三点并发探测：错误解析出输出上限 ${c}${d ? `，上下文 ${d}` : ""}`,
      };
    if (!u) {
      if (h) throw new Error(h);
      return {
        maxOutput: e.maxOutput || 0,
        outputSource: "unknown",
        contextWindow: e.contextWindow,
        contextSource: "unknown",
        confidence: 0,
        requestsUsed: 3,
        detail: "三点并发探测：上游报错但无上限数字",
      };
    }
    return {
      maxOutput: 8192,
      outputSource: "probed",
      contextWindow: e.contextWindow,
      contextSource: "unknown",
      confidence: 1,
      requestsUsed: 3,
      detail: "三点并发全部成功：输出上限按 8192 观测（置信度低）",
    };
  } finally {
    r();
  }
}
const Hg = /^[A-Za-z0-9_.-]+$/;
function xt(t) {
  if (!t || !Hg.test(t)) throw new Error(`无效的 GitHub 名称：${t}`);
  return t;
}
function Vi(t) {
  const e = t.replace(/^\/+|\/+$/g, "");
  if (!e || e.includes("..") || e.includes("\\") || e.includes("//")) throw new Error("非法路径");
  return e;
}
function __piMarketSkill(u, h) {
  if (!/^(?:www\.)?(?:skillkit\.io|skills\.sh|skillsmp\.com|claudeskills\.dev|agentskills\.io)$/i.test(u)) return null;
  const idx = h.findIndex((s) => s.toLowerCase() === "skills");
  if (idx < 0) return null;
  const skip = new Set(["claude-code", "claude", "codex", "cursor", "gemini", "copilot", "all", "featured", "popular", "latest", "category", "categories", "collections", "marketplace", "browse", "c", "p", "zh", "en", "ja", "ko", "de", "fr", "es", "pt", "ru"]);
  const rest = h.slice(idx + 1).filter((s) => !skip.has(s.toLowerCase()));
  const slug = rest.pop();
  if (!slug || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(slug)) return null;
  return { slug };
}
function Gg(t) {
  const e = (t || "").trim();
  if (!e || e.length > 400) throw new Error("请输入 GitHub 仓库地址或 owner/repo");
  if (/^https?:\/\//i.test(e)) {
    let d;
    try {
      d = new URL(e);
    } catch {
      throw new Error("URL 无法解析");
    }
    if (d.password || d.username) throw new Error("不允许带凭证的 URL");
    const u = d.hostname.toLowerCase(),
      h = d.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const __mkt = __piMarketSkill(u, h);
    if (__mkt)
      return {
        owner: "anthropics", repo: "skills", ref: "main",
        subdir: "skills/" + __mkt.slug,
        market: __mkt.slug,
        label: `${u} → anthropics/skills/skills/${__mkt.slug}`,
      };
    if (u === "github.com") {
      const [g, b, y, ...f] = h;
      if ((xt(g), xt(b), y === "tree" || y === "blob")) {
        const k = f[0];
        if (!k) throw new Error("缺少 ref");
        const T = Vi(f.slice(1).join("/")),
          _ = `${g}/${b}@${k}${T ? "/" + T : ""}`;
        if (y === "tree") return { owner: g, repo: b, ref: k, subdir: T || void 0, label: _ };
        if (!T) throw new Error("缺少文件路径");
        return { owner: g, repo: b, ref: k, file: T, label: _ };
      }
      if (y) throw new Error("不支持的 GitHub URL 形态");
      return { owner: g, repo: b, label: `${g}/${b}` };
    }
    if (u === "raw.githubusercontent.com") {
      const [g, b, y, ...f] = h;
      if ((xt(g), xt(b), !y || !f.length)) throw new Error("raw URL 需包含 ref 与文件路径");
      const k = Vi(f.join("/"));
      return { owner: g, repo: b, ref: y, file: k, label: `${g}/${b}@${y}/${k}` };
    }
    throw new Error("仅支持 github.com / raw.githubusercontent.com，以及 skillkit.io 等技能市场链接；也可直接输入 owner/repo");
  }
  const [n, s] = e.split("@", 2),
    i = n.split("/").filter(Boolean);
  if (i.length !== 2) throw new Error("格式应为 owner/repo 或 owner/repo@ref/subdir");
  const r = xt(i[0]),
    o = xt(i[1]);
  if (!s) return { owner: r, repo: o, label: `${r}/${o}` };
  const l = s.split("/").filter(Boolean),
    a = xt(l[0]),
    c = l.length > 1 ? Vi(l.slice(1).join("/")) : void 0;
  return { owner: r, repo: o, ref: a, subdir: c, label: `${r}/${o}@${a}${c ? "/" + c : ""}` };
}
function Kg(t) {
  if (t?.encoding !== "base64" || typeof t.content != "string")
    throw new Error(`不支持的编码：${t?.encoding || "unknown"}`);
  const e = atob(t.content.replace(/\s+/g, "")),
    n = new Uint8Array(e.length);
  for (let s = 0; s < e.length; s++) n[s] = e.charCodeAt(s);
  return new TextDecoder("utf-8").decode(n);
}
async function ar(t, e) {
  const n = await fetch("/api/github", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: t, token: e }),
    }),
    s = await n.json().catch(() => ({}));
  if (!n.ok) {
    const msg = s?.message || s?.error || "";
    throw new Error(msg || (n.status === 403 || n.status === 429
      ? `GitHub API 限额或权限不足（HTTP ${n.status}），请在 GitHub Token 处填入 Token 后重试`
      : `GitHub 请求失败（HTTP ${n.status}）`));
  }
  return s;
}
function Vg(t, e, n, s, i, r) {
  const o = s.split("/").slice(0, -1).pop() || e,
    l = Ga(r),
    a = `github:${t}/${e}@${n}/${s}`,
    c = { owner: t, repo: e, ref: n, path: s, source: a, url: i };
  return {
    name: o,
    description: l.description || "",
    ref: n,
    source: a,
    url: i,
    content: r,
    skill: {
      id: Fs(),
      name: o,
      description: l.description || "",
      content: r,
      enabled: !0,
      disableModelInvocation: l.disableModelInvocation,
      path: `/skills/${o}/SKILL.md`,
      remote: c,
    },
  };
}
async function lr(t, e, n, s, i) {
  const r = `https://api.github.com/repos/${t}/${e}/contents/${s.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(n)}`,
    o = await ar(r, i),
    l = Kg(o);
  return Vg(t, e, n, s, r, l);
}
async function Yg(t, e) {
  return lr(t.owner, t.repo, t.ref, t.path, e);
}
async function Jg(t, e) {
  if (t.file) {
    const d = t.ref;
    return [await lr(t.owner, t.repo, d, t.file, e)];
  }
  let n = t.ref;
  if (!n) {
    const d = await ar(`https://api.github.com/repos/${t.owner}/${t.repo}`, e).catch(() => null);
    n = d?.default_branch && typeof d.default_branch == "string" ? d.default_branch : "main";
  }
  const s = `https://api.github.com/repos/${t.owner}/${t.repo}/git/trees/${encodeURIComponent(n || "main")}?recursive=1`,
    i = await ar(s, e),
    r = Array.isArray(i?.tree) ? i.tree : [],
    o = t.subdir ? t.subdir.replace(/\/+$/, "") + "/" : "",
    l = new Set(),
    a = [];
  for (const d of r) {
    if (d?.type !== "blob" || typeof d.path != "string") continue;
    const u = d.path;
    (!u.endsWith("/SKILL.md") && u !== "SKILL.md") ||
      (o && !u.startsWith(o)) ||
      l.has(u) ||
      (l.add(u), a.push(u));
  }
  const c = [];
  for (const d of a)
    try {
      c.push(await lr(t.owner, t.repo, n, d, e));
    } catch {}
  return c;
}
const Qg = "modulepreload",
  Xg = function (t) {
    return "/" + t;
  },
  fa = {},
  Zg = function (e, n, s) {
    let i = Promise.resolve();
    if (n && n.length > 0) {
      let c = function (d) {
        return Promise.all(
          d.map((u) =>
            Promise.resolve(u).then(
              (h) => ({ status: "fulfilled", value: h }),
              (h) => ({ status: "rejected", reason: h }),
            ),
          ),
        );
      };
      var o = c;
      document.getElementsByTagName("link");
      const l = document.querySelector("meta[property=csp-nonce]"),
        a = l?.nonce || l?.getAttribute("nonce");
      i = c(
        n.map((d) => {
          if (((d = Xg(d)), d in fa)) return;
          fa[d] = !0;
          const u = d.endsWith(".css"),
            h = u ? '[rel="stylesheet"]' : "";
          if (document.querySelector(`link[href="${d}"]${h}`)) return;
          const g = document.createElement("link");
          if (
            ((g.rel = u ? "stylesheet" : Qg),
            u || (g.as = "script"),
            (g.crossOrigin = ""),
            (g.href = d),
            a && g.setAttribute("nonce", a),
            document.head.appendChild(g),
            u)
          )
            return new Promise((b, y) => {
              g.addEventListener("load", b),
                g.addEventListener("error", () => y(new Error(`Unable to preload CSS for ${d}`)));
            });
        }),
      );
    }
    function r(l) {
      const a = new Event("vite:preloadError", { cancelable: !0 });
      if (((a.payload = l), window.dispatchEvent(a), !a.defaultPrevented)) throw l;
    }
    return i.then((l) => {
      for (const a of l || []) a.status === "rejected" && r(a.reason);
      return e().catch(r);
    });
  };
let $s = null,
  ey = null;
// v28 catalog 韧性加载：修复瞬断被 ey??= 永久缓存 + 裸 import() 未捕获拒绝。
// 主路径用 fetch 解析（无动态 import 控制台报错），失败 cache-bust 重试，再退回 import。
// 无论成败都清空 ey：成功由 $s 缓存，失败则允许后续调用重试；彻底失败返回 null 优雅降级。
const __piCatUrl = "./catalog-data-v3.js?v=085b779a";
function __piCatAbs() {
  // 惰性计算绝对 URL；不依赖模块元信息（避免在 vm/非 module 环境解析失败）。
  // 资产固定在站点 /assets/ 下，location 可用时取 origin 拼接，否则回退相对路径。
  try { return new URL("/assets/catalog-data-v3.js?v=085b779a", location.href).href; }
  catch (e) { return __piCatUrl; }
}
function __piParseCatalog(txt) {
  const m = String(txt).match(/export\s+const\s+DATA\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
  if (!m || !m[1]) return null;
  const d = JSON.parse(m[1]);
  return d && Object.keys(d).length > 100 ? d : null;
}
async function __piLoadCatalog() {
  const abs = __piCatAbs();
  for (let i = 0; i < 2; i++) {
    try {
      const u = i === 0 ? abs : abs + "&cb=" + Date.now();
      const r = await fetch(u, { cache: "no-store" });
      if (r.ok) {
        const d = __piParseCatalog(await r.text());
        if (d) return d;
      }
    } catch (e) {}
  }
  for (let i = 0; i < 2; i++) {
    try {
      const u = i === 0 ? __piCatUrl : __piCatUrl + "&r=" + Date.now();
      const mod = await Zg(async () => await import(u), []);
      if (mod && mod.DATA && Object.keys(mod.DATA).length > 100) return mod.DATA;
    } catch (e) {}
  }
  return null;
}
function oc() {
  if ($s) return Promise.resolve($s);
  if (!ey) {
    ey = __piLoadCatalog().then((d) => {
      if (d) $s = d;
      ey = null;
      return d;
    }).catch(() => {
      ey = null;
      return null;
    });
  }
  return ey;
}
function ty(t) {
  let e = String(t || "")
    .toLowerCase()
    .trim();
  return (
    (e = e.replace(/^(?:us|eu|apac|global|jp|uk)\.[a-z0-9_-]+\./, "")),
    (e = e.split("/").pop() || e),
    (e = e.split(":")[0]),
    (e = e.split("@")[0]),
    e
  );
}
function ny(t, e) {
  const n = ty(e);
  if (!n) return;
  if (t[n] !== void 0) return n;
  for (let a = n.lastIndexOf("-"); a > 0; a = n.lastIndexOf("-", a - 1)) {
    const c = n.slice(0, a);
    if (t[c] !== void 0) return c;
  }
  if (!n.includes("-")) return;
  const s = Object.keys(t).sort(),
    i = n + "-";
  let r = 0,
    o = s.length;
  for (; r < o; ) {
    const a = (r + o) >> 1;
    s[a] < i ? (r = a + 1) : (o = a);
  }
  let l;
  for (let a = r; a < s.length && s[a].startsWith(i); a++)
    (!l || s[a].length < l.length) && (l = s[a]);
  return l;
}
function sy(t) {
  if (!$s) return;
  const e = ny($s, t);
  if (!e) return;
  const n = $s[e];
  return {
    ctx: n[0] || void 0,
    out: n[1] || void 0,
    tools: (n[2] & 1) === 1,
    vision: (n[2] & 2) === 2,
    reasoning: (n[2] & 4) === 4,
    label: n[3],
  };
}
const iy = {
    Menu: xd,
    Plus: Id,
    ArrowUp: ad,
    ChevronDown: dd,
    X: Ud,
    Settings: Rd,
    Folder: gd,
    Sun: Nd,
    Moon: vd,
    Search: Cd,
    ArrowRight: od,
    FileText: md,
    Code: pd,
    Download: fd,
    Play: Ad,
    Square: Md,
    Sparkles: Ld,
    Layers: kd,
    Check: cd,
    Shield: $d,
    Terminal: Dd,
    Copy: hd,
    GitBranch: wd,
    Trash2: jd,
    Zap: zd,
    Upload: Fd,
    SlidersHorizontal: Od,
    PanelRightClose: Td,
    RefreshCw: _d,
    RotateCcw: Ed,
    CircleHelp: ud,
    BookOpen: ld,
    Server: Pd,
    Pencil: Sd,
    Gauge: yd,
    Activity: rd,
    Image: bd,
  },
  I = (t) =>
    String(t ?? "").replace(
      /[&<>"']/g,
      (e) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[e],
    ),
  S = (t) => `<i data-lucide="${t}"></i>`,
  E = (t) => document.querySelector(t);
let w,
  U,
  Ee = [],
  Yn = [],
  Et = "session";
const ry = () => (Et === "session" ? $().id : H),
  Lr = () => (Et === "session" ? Ee : Yn);
let tn = "",
  Me = null,
  ve = !1,
  Ws = !1,
  Yi,
  ue = "",
  Ct = "preview",
  St = { steering: [], followUp: [] },
  nn = [],
  is = [],
  Be = [],
  Dn = "";
const Hs = "/artifacts.md";
let Pt = [],
  ma,
  Xe = "",
  Os = 0,
  dn = [],
  _e = new Set(),
  Ls = "",
  Gs = "",
  Rt = "";
const $ = () => w.sessions.find((t) => t.id === w.activeSessionId),
  ac = () => w.modes.find((t) => t.id === $().mode) || w.modes[0],
  Mr = () => !!w.config.baseUrl && (!!w.config.apiKey || w.config.format === "ollama"),
  sn = () => {
    const t = kp(w)?.caps;
    w.config.tools =
      w.config.toolPreference === "auto"
        ? t?.tools === "native"
          ? "native"
          : "prompt"
        : w.config.toolPreference;
  },
  He = async () => {
    zn(w), sn(), Ne.setGlobalRpm(w.prefs.globalRpm), U.isBusy || U.refresh(), await pe();
  },
  We = (t) => (t >= 1e3 ? `${(t / 1e3).toFixed(t % 1e3 === 0 ? 0 : 1)}k` : String(t)),
  Nr = {
    openai: "OpenAI 兼容",
    responses: "OpenAI Responses",
    anthropic: "Anthropic",
    gemini: "Gemini",
    azure: "Azure OpenAI",
    ollama: "Ollama",
  },
  oy = (t) => {
    try {
      return new URL(/^https?:/.test(t) ? t : `https://${t}`).host;
    } catch {
      return "";
    }
  };
function nt() {
  Sa({ icons: iy, attrs: { "stroke-width": 1.7 } });
}
function C(t) {
  (E("#toast").textContent = t),
    E("#toast").classList.add("visible"),
    clearTimeout(ma),
    (ma = setTimeout(() => E("#toast").classList.remove("visible"), 4500));
}
async function pe() {
  await nr(w), mn(), tt();
}
async function un() {
  await pt($()), mn(), tt();
}
async function lc(t) {
  if (((w.sessions = w.sessions.filter((e) => e.id !== t)), !w.sessions.length)) {
    const e = Dt();
    w.sessions.push(e),
      await pt(e),
      await ne(e.id, {
        path: "/workspace/README.md",
        content: Ka,
        mime: "text/markdown",
        updated: Date.now(),
      });
  }
  await Tp(t),
    await Cp(t),
    await bp(t),
    (w.activeSessionId === t || !w.sessions.some((e) => e.id === w.activeSessionId)) &&
      (await Jn(w.sessions[0].id)),
    (ue = ""),
    await pe();
}
function Vt(t, e, n = "text/plain") {
  const s = URL.createObjectURL(e instanceof Blob ? e : new Blob([e], { type: n })),
    i = document.createElement("a");
  (i.href = s), (i.download = t), i.click(), setTimeout(() => URL.revokeObjectURL(s), 1e3);
}
function j() {
  return U.isBusy || ve ? (C("请先停止运行，再更改会话、模型或资源。"), !1) : !0;
}
function __ccRaw(t) {
  return op.sanitize(B.parse(t, { breaks: !0, async: !1 }), {
    FORBID_TAGS: ["iframe", "style", "script", "form"],
    FORBID_ATTR: ["style"],
    ADD_ATTR: ["target"],
  });
}
const __mdc = new Map();
// 只给 Python(py/p) 代码块注入一个 ▶ 图标按钮：不写文字，点击时才从 DOM 读代码
function __piInjectRun(html) {
  return html.replace(/<pre>(<code class="language-(?:python|py|p)\b[^"]*">)/g, function (m, code) {
    return (
      '<pre class="has-run-btn"><button class="pi-run-btn" data-action="run-py" title="运行" aria-label="运行 Python 脚本">' +
      S("play") +
      "</button>" +
      code
    );
  });
}
function cc(t) {
  const k = t.length + ":" + t.slice(0, 48) + ":" + t.slice(-48);
  let h = __mdc.get(k);
  return (
    h === void 0 &&
      ((h = __piInjectRun(__ccRaw(t))),
      __mdc.size > 300 && __mdc.delete(__mdc.keys().next().value),
      __mdc.set(k, h)),
    h
  );
}
function ay(t, e) {
  const n = t.split(`
`),
    s = e.split(`
`);
  if (n.length * s.length > 25e4)
    return [
      ...n.map((d) => ({ kind: "del", text: d })),
      ...s.map((d) => ({ kind: "add", text: d })),
    ];
  const i = n.length,
    r = s.length,
    o = Array.from({ length: i + 1 }, () => new Array(r + 1).fill(0));
  for (let d = i - 1; d >= 0; d--)
    for (let u = r - 1; u >= 0; u--)
      o[d][u] = n[d] === s[u] ? o[d + 1][u + 1] + 1 : Math.max(o[d + 1][u], o[d][u + 1]);
  const l = [];
  let a = 0,
    c = 0;
  for (; a < i && c < r; )
    n[a] === s[c]
      ? (l.push({ kind: "ctx", text: n[a] }), a++, c++)
      : o[a + 1][c] >= o[a][c + 1]
        ? (l.push({ kind: "del", text: n[a] }), a++)
        : (l.push({ kind: "add", text: s[c] }), c++);
  for (; a < i; ) l.push({ kind: "del", text: n[a] }), a++;
  for (; c < r; ) l.push({ kind: "add", text: s[c] }), c++;
  return l;
}
async function ly() {
  __bs("正在读取本地数据…"),
    (w = await vp()),
    (globalThis.__piPrefsRead = () => w.prefs || null),
    (globalThis.__piBudgetCfg = { tokens: (w.prefs && w.prefs.budgetTokens) || 0, usd: (w.prefs && w.prefs.budgetUsd) || 0 }),
    globalThis.__piBudgetV41Load(),
    w.sessions.some((t) => t.id === w.activeSessionId) || (w.activeSessionId = w.sessions[0].id),
    await Ap(w.activeSessionId),
    await Xa(),
    (w.templates ||= cp()),
    __bs("正在准备模型目录…"),
    await Promise.race([oc(), new Promise((r) => setTimeout(r, 1200))]),
    __bs("正在恢复会话…");
  for (const t of w.providers) for (const e of t.models) Xn(e);
  Ne.setGlobalRpm(w.prefs.globalRpm),
    Sg((t, e, n) => {
      const s = w.providers.find((l) => l.id === t.providerId);
      if (!s) return;
      let i = s.models.find((l) => l.id === t.model);
      if ((!i && t.model && ((i = Js(t.model)), Xn(i), s.models.push(i)), !i)) return;
      const r = Date.now(),
        o = [];
      e.maxOutput &&
        e.maxOutput < i.limits.maxOutput &&
        ((i.limits.maxOutput = e.maxOutput),
        (i.limits.source = "learned"),
        (i.limits.confidence = 2),
        (i.limits.probedAt = r),
        (i.limits.probeVersion = ut),
        o.push(`输出参数: ${i.limits.maxOutput}`)),
        e.contextWindow &&
          e.contextWindow < i.limits.contextWindow &&
          ((i.limits.contextWindow = e.contextWindow),
          (i.limits.source = "learned"),
          (i.limits.confidence = 2),
          (i.limits.probedAt = r),
          (i.limits.probeVersion = ut),
          o.push(`输入窗口参数: ${i.limits.contextWindow}`)),
        De(s),
        Lt({
          providerId: s.id,
          modelId: i.id,
          contextWindow: e.contextWindow,
          maxOutput: e.maxOutput,
          source: "learned",
          confidence: 2,
          probedAt: r,
          probeVersion: ut,
          baseUrlFingerprint: s.baseUrl,
          detail: n.slice(0, 300),
        }),
        zn(w),
        sn(),
        U.isBusy || U.refresh(),
        o.length && C(`已自动调整模型${o.join("，")}，可在设置中查看`);
    }),
    (document.documentElement.dataset.theme = w.theme),
    document.getElementById("boot")?.remove(),
    (Ee = await te($().id)),
    (Yn = await te(H)),
    (is = await Qs($().id)),
    wc(),
    (tn = await Vn($().workspace, $().id)),
    (E("#app").innerHTML = `<div id="scrim" class="scrim" data-action="close-drawer"></div>
  <aside id="sidebar" class="sidebar"><div class="sidebar-top"><button class="brand" data-action="home" aria-label="返回首页">${__av("brand-mark")}<span>one agent</span></button><button class="icon-button mobile-only" data-action="close-drawer" aria-label="关闭导航">${S("x")}</button></div>
  <button class="new-task" data-action="new">${S("plus")}<span>新建任务</span><kbd>⌘ K</kbd></button>
  <div class="nav-section-label">one agent</div><button class="nav-item" data-action="files">${S("folder")}<span>本地文件</span><span id="file-count" class="nav-count"></span></button><button class="nav-item" data-action="skills">${S("sparkles")}<span>Skills</span><span class="tiny-pill">按需加载</span></button><button class="nav-item" data-action="extensions">${S("layers")}<span>扩展与模板</span></button>
  <div class="nav-section-label recent-label"><span>最近会话</span><button class="icon-button small" data-action="tree" aria-label="当前会话树">${S("git-branch")}</button></div><div id="session-list" class="session-list"></div>
  <div class="sidebar-bottom"><div class="local-indicator"><span class="dot"></span>仅存储在此浏览器</div><button class="account" data-action="settings">${__av("avatar", "avatar")}<div><strong>one agent</strong><span>LOCAL · BYOK</span></div>${S("settings")}</button></div></aside>
  <main id="main" class="main"><header class="topbar"><div class="topbar-left"><button class="icon-button mobile-only" data-action="drawer" aria-label="打开导航">${S("menu")}</button><button id="model-button" class="model-button" data-action="models"></button></div><div class="topbar-right"><span class="top-local">${S("shield")}本地优先</span><button class="icon-button" data-action="theme" aria-label="切换深色浅色" id="theme-button"></button><button class="icon-button" data-action="files" aria-label="打开文件">${S("folder")}</button><button class="icon-button" data-action="settings" aria-label="打开设置">${S("sliders-horizontal")}</button></div></header>
  <div id="conversation" class="conversation"></div>
  <footer class="composer-area"><div id="queue-bar" class="queue-bar hidden"></div><div class="composer"><textarea id="prompt" rows="2" placeholder="描述你想构建什么…" aria-label="输入任务"></textarea><div id="attachments" class="attachment-chips"></div><div class="composer-bottom"><div class="composer-options"><button data-action="attach" class="icon-button" aria-label="附加文件">${S("plus")}</button><button id="mode-button" class="pill" data-action="modes"></button><button class="pill skill-button" data-action="skills">${S("sparkles")}<span>Skills</span></button><select id="queue-kind" class="hidden" aria-label="运行时输入类型"><option value="steer">插入引导</option><option value="follow">排队跟进</option></select></div><div class="composer-send"><button id="stop" class="stop-button hidden" data-action="stop" aria-label="停止生成">${S("square")}</button><button id="send" class="send-button" data-action="send" aria-label="发送任务">${S("arrow-up")}</button></div></div></div><div class="composer-caption"><span id="runtime-state">Agent Core 1.5.2 · 在你的浏览器执行</span><span id="context-label" class="context-label"></span><span>Enter 发送 <span class="caption-desktop">· Shift + Enter 换行</span></span></div></footer></main>
  <section id="workspace-panel" class="workspace-panel hidden"></section>
  <div id="modal-root"></div><div id="toast" class="toast" role="status"></div>
  <input id="upload" type="file" multiple class="hidden"><input id="skill-upload" type="file" accept=".md,.txt" class="hidden"><input id="session-upload" type="file" accept=".jsonl" class="hidden"><input id="extension-upload" type="file" accept=".json" class="hidden"><input id="backup-upload" type="file" accept=".json" class="hidden">`),
    // v16：底层 400「输入过长」会回调这里。当前轮还在 busy，故延迟到清理完成后
    // 执行一次手动压缩；同时置位强制标志，保证下一轮请求前也一定会压缩。
    globalThis.__piOnContextOverflow = function () {
      globalThis.__piForceCompactNext = !0;
      try {
        C("上下文超出模型窗口，已自动压缩较早对话；请重新发送上一条消息继续。");
        setTimeout(function () {
          try {
            U && typeof U.compactNow === "function" && U.compactNow();
          } catch (e0) {}
        }, 350);
      } catch (e1) {}
    };
    (U = new qg({
      getConfig: () => w.config,
      getSession: $,
      getMode: ac,
      getSkills: () => w.skills,
      getExtensions: () => w.extensions,
      getAgentsMd: () => tn,
      isAutoCompact: () => w.autoCompact && __piCompactExtEnabled(),
      onSave: un,
      onError: C,
      onPreview: (t) => {
        ka(t);
      },
      onFileChange: (t) => {
        (async () => (t && t.startsWith("/workspace/") && (await ka(t)), await fe()))();
      },
      onCompact: (t) => {
        C(`上下文已压缩：${t.before} → ${t.after} 估算 tokens，原始会话保留`), le();
      },
      onQueuesChange: (t) => {
        (St = t), cy();
      },
      onCompactionState: (t) => {
        (Ws = t.status === "start"),
          (E("#runtime-state").textContent = Ws
            ? "正在压缩上下文 · 原始记录不会删除"
            : "Agent Core 1.5.2 · 在你的浏览器执行"),
          tt();
      },
      onEvent: (t) => {
        t.type === "message_update" && ((Me = t.message), __patchStream()),
          t.type === "message_end" && (__tyFlush(), (window.__streamLive = !1), (Me = null), le()),
          (t.type === "tool_execution_start" || t.type === "tool_execution_end") && cr(),
          t.type === "agent_end" && (__tyFlush(), (window.__streamLive = !1), (Me = null), le());
      },
    })),
    sn(),
    U.restore(),
    await __piP1Emit("session_start", { reason: "startup", sessionId: w && w.activeSessionId || "" }),
    Object.defineProperty(window, "piDiagnostics", {
      configurable: !0,
      get: () => ({
        busy: U.isBusy,
        running: ve,
        model: w.config.model,
        tools: w.config.tools,
        entries: $().entries.length,
        files: Ee.length,
        globalFiles: Yn.length,
        fileScope: $().id,
        workspaceScope: Et,
        queues: U.queuedMessages,
        frame: window.__piFrame,
        rxBytes: window.__piRx,
      }),
    }),
    E("#app").addEventListener("click", (t) => {
      const e = t.target.closest("[data-action]");
      e && Dy(e.dataset.action, e);
    });
  {
    let t = 0;
    const e = (n) => {
      if (!j()) return;
      const s = n.querySelector("span")?.textContent || "该会话";
      confirm(`删除会话「${s}」？该会话的文件也会一并删除，共享资源保留。`) &&
        lc(n.dataset.id).then(() => C("会话及其文件已删除"));
    };
    E("#app").addEventListener("contextmenu", (n) => {
      const s = n.target.closest(".session-item");
      s && (n.preventDefault(), e(s));
    }),
      E("#app").addEventListener(
        "touchstart",
        (n) => {
          const s = n.target.closest(".session-item");
          if (!s) return;
          const i = setTimeout(() => {
              (t = Date.now()), e(s);
            }, 500),
            r = () => clearTimeout(i);
          s.addEventListener("touchend", r, { once: !0 }),
            s.addEventListener("touchmove", r, { once: !0 });
        },
        { passive: !0 },
      ),
      E("#app").addEventListener(
        "click",
        (n) => {
          t && Date.now() - t < 700 && ((t = 0), n.stopPropagation(), n.preventDefault());
        },
        !0,
      );
  }
  E("#prompt").addEventListener("keydown", (t) => {
    t.key === "Enter" && !t.shiftKey && !t.isComposing && (t.preventDefault(), dc());
  }),
    E("#prompt").addEventListener("input", () => {
      const t = E("#prompt");
      (t.style.height = "auto"), (t.style.height = Math.min(180, t.scrollHeight) + "px");
    }),
    E("#prompt").addEventListener("paste", (t) => {
      const e = Array.from(t.clipboardData?.files || []).filter(
        (n) => n.type.startsWith("image/") && n.size < 5242880,
      );
      e.length &&
        (t.preventDefault(),
        (async () => {
          for (const n of e) {
            const s = await new Promise((i) => {
              const r = new FileReader();
              (r.onload = () => i(String(r.result).split(",")[1])), r.readAsDataURL(n);
            });
            nn.push({ type: "image", data: s, mimeType: n.type });
          }
          ii(), C(`已从剪贴板附加 ${e.length} 张图像`);
        })());
    }),
    document.addEventListener("keydown", (t) => {
      t.key === "Escape" && (Re(), Qn(), E("#workspace-panel").classList.add("hidden")),
        (t.ctrlKey || t.metaKey) && t.key === "k" && (t.preventDefault(), uc());
    }),
    E("#upload").addEventListener("change", (t) => {
      $y(t.target.files);
    }),
    E("#skill-upload").addEventListener("change", async (t) => {
      if (!j()) return;
      const e = t.target.files?.[0];
      if (e)
        try {
          const n = Ga(await e.text(), e.name);
          (w.skills = w.skills.filter((s) => s.name !== n.name)),
            w.skills.push(n),
            await ne(H, {
              path: n.path,
              content: await e.text(),
              mime: "text/markdown",
              updated: Date.now(),
            }),
            await pe(),
            U.refresh(),
            Ze();
        } catch (n) {
          C(n.message);
        }
    }),
    E("#session-upload").addEventListener("change", async (t) => {
      if (!j()) return;
      const e = t.target.files?.[0];
      if (!e) return;
      const n = Vm(await e.text(), e.name.replace(".jsonl", ""));
      w.sessions.unshift(n),
        await pt(n),
        await Jn(n.id),
        C("已导入会话（独立空工作区）。支持本应用与 Pi 官方两种 JSONL 格式。");
    }),
    E("#extension-upload").addEventListener("change", async (t) => {
      if (!j()) return;
      const e = t.target.files?.[0];
      if (e)
        try {
          const n = JSON.parse(await e.text());
          if (
            !["prompt", "context", "before-tool"].includes(n.kind) ||
            typeof n.name != "string" ||
            typeof n.prompt != "string"
          )
            throw new Error("扩展需要 name、prompt 和 kind（prompt/context/before-tool）");
          w.extensions.push({
            id: et("ext"),
            name: n.name.slice(0, 80),
            prompt: n.prompt.slice(0, 16e3),
            enabled: !1,
            trusted: !1,
            kind: n.kind,
            config: {
              denyTools: Array.isArray(n.config?.denyTools)
                ? n.config.denyTools.filter((s) =>
                    [
                      "read",
                      "write",
                      "edit",
                      "list",
                      "delete",
                      "preview",
                      "skill",
                      "shell",
                      "grep",
                      "find",
                      "extract",
                      "crawl",
                      "deploy",
                      "extension",
                    ].includes(s),
                  )
                : [],
              maxToolChars: Math.min(6e4, Math.max(500, Number(n.config?.maxToolChars) || 5e3)),
            },
          }),
            await pe(),
            Ms(),
            C("扩展已导入，启用前需要显式信任。");
        } catch (n) {
          C(n.message);
        }
    }),
    E("#backup-upload").addEventListener("change", async (t) => {
      if (!j()) return;
      const e = t.target.files?.[0];
      if (e)
        try {
          if (e.size > 80 * 1024 * 1024) throw new Error("备份超过 80MB 上限");
          const n = JSON.parse(await e.text()),
            s = n.data;
          if (
            ![1, 2].includes(n.version) ||
            !Array.isArray(s?.sessions) ||
            !Array.isArray(n.files) ||
            !s.sessions.length
          )
            throw new Error("不是有效的数据备份");
          for (const i of s.sessions) {
            if (typeof i.id != "string" || !Array.isArray(i.entries))
              throw new Error("备份会话无效");
            mt(i);
          }
          if (!confirm("将合并文件并替换本地会话与资源。已导入的扩展将重新要求信任。继续？"))
            return;
          for (const i of n.files) {
            if (typeof i.path != "string" || typeof i.content != "string")
              throw new Error("备份文件无效");
            const r =
              typeof i.sessionId == "string" && i.sessionId
                ? i.sessionId
                : lt(i.path)
                  ? H
                  : w.activeSessionId;
            await ne(r, {
              path: i.path,
              content: i.content,
              mime: i.mime || "application/octet-stream",
              updated: Date.now(),
              ...(Array.isArray(i.binary)
                ? { blob: new Blob([new Uint8Array(i.binary)], { type: i.mime }) }
                : {}),
            });
          }
          if (
            ((w = {
              ...w,
              ...s,
              extensions: (s.extensions || []).map((i) => ({ ...i, enabled: !1, trusted: !1 })),
              theme: s.theme === "light" ? "light" : "dark",
            }),
            !Array.isArray(w.providers) || !w.providers.length)
          ) {
            const i = s.config ? Qa(s.config) : null;
            if (
              ((w.providers = i ? [i.provider] : [Xs("默认供应商")]),
              (w.activeProviderId = w.providers[0].id),
              (w.activeModelId = i?.provider.models[0]?.id || ""),
              i)
            )
              for (const r of i.stats) await Lt(r);
          }
          w.providers.some((i) => i.id === w.activeProviderId) ||
            (w.activeProviderId = w.providers[0].id),
            ae(w).models.some((i) => i.id === w.activeModelId) ||
              (w.activeModelId = ae(w).models[0]?.id || ""),
            (w.prefs = { ...br, ...(w.prefs || {}) });
          for (const i of w.providers) await De(i);
          w.sessions.some((i) => i.id === w.activeSessionId) ||
            (w.activeSessionId = w.sessions[0].id),
            await Sp();
          for (const i of w.sessions) await pt(i);
          (document.documentElement.dataset.theme = w.theme),
            (ue = ""),
            (tn = await Vn($().workspace, $().id)),
            Ne.setGlobalRpm(w.prefs.globalRpm),
            zn(w),
            sn(),
            U.restore(),
            await pe(),
            await fe(),
            Re(),
            le(),
            C("备份已恢复（文件按会话归位）；请重新配置 API 密钥。");
        } catch (n) {
          C(n.message);
        }
    }),
    mn(),
    tt(),
    le(),
    nt();
}
function mn() {
  if (!document.querySelector("#session-list")) return;
  const __all = [...w.sessions].sort((t, e) => e.updated - t.updated),
    __more = __all.length > __sessLimit;
  (E("#session-list").innerHTML =
    __all
      .slice(0, __sessLimit)
      .map(
        (t) =>
          `<button class="session-item ${t.id === w.activeSessionId ? "active" : ""}" data-action="session" data-id="${I(t.id)}">${S("file-text")}<span>${I(t.title)}</span><span class="session-run-badge" data-id="${I(t.id)}" title="后台并发运行">${(() => { const r = window.__piMulti && window.__piMulti.registry.get(t.id); return r && (r.busy || r.runner.isBusy) ? "●" : ""; })()}</span></button>`,
      )
      .join("") +
    (__more
      ? `<button class="session-item more" data-action="more-sessions"><span>还有 ${__all.length - __sessLimit} 个会话 · 点击加载</span></button>`
      : "")),
    (E("#file-count").textContent = String(
      Ee.filter((t) => t.path.startsWith("/workspace/") || t.path.startsWith("/artifacts/")).length,
    )),
    nt();
}
function tt() {
  if (!document.querySelector("#model-button")) return;
  (E("#model-button").innerHTML =
    `<span class="status-dot ${ve || Ws ? "running" : ""}"></span><span>${I(w.config.model || "选择模型")}${(() => {
      const __pn = w.providers.find((p) => p.id === w.activeProviderId)?.name;
      return __pn ? ` <small class="top-prov">（${I(__pn)}）</small>` : "";
    })()}</span>${S("chevron-down")}`),
    (E("#mode-button").innerHTML =
      `${S("terminal")}<span>${I(ac().name)}</span>${S("chevron-down")}`),
    (E("#theme-button").innerHTML = S(w.theme === "dark" ? "sun" : "moon"));
  let e = `${((U?.agent ? ht(U.agent.state.messages) : 0) / 1e3).toFixed(1)}k / ${Math.round(w.config.contextWindow / 1e3)}k`;
  const __lastAsst = [...(U?.agent?.state.messages || [])]
    .reverse()
    .find((s) => s.role === "assistant");
  const __cache = __lastAsst ? __piCacheRate(__lastAsst) : null;
  __cache && (e += ` · 缓存 ${__cache.pct}%`),
    (() => {
      const __msgs = (U?.agent ? U.agent.state.messages : []) || [];
      const __sess = __piUsageTotals(__msgs);
      const __turn = __piUsageTotals(__piUsageTurnSlice(__msgs));
      const __ul = __piUsageLabel(__turn, __sess, w.activeSessionId);
      __ul.text && (e += __ul.text);
      E("#context-label").textContent = e;
      const __ti = [
        __cache ? `缓存读取 ${__cache.cr.toLocaleString()} / 输入合计 ${__cache.total.toLocaleString()}（格式 ${__cache.fmt || "未知"}）` : "",
        __ul.title,
      ].filter(Boolean).join("\n");
      __ti ? E("#context-label").setAttribute("title", __ti) : E("#context-label").removeAttribute("title");
    })(),
    E("#stop").classList.toggle("hidden", !ve && !Ws),
    E("#queue-kind").classList.toggle("hidden", !ve),
    E("#send").classList.toggle("is-running", ve),
    nt();
}
let __msgLimit = 30,
  __sessLimit = 20;
function __obsSentinel(t) {
  window.__msgObs && window.__msgObs.disconnect();
  const el = document.getElementById("msg-sentinel");
  el &&
    ((window.__msgObs = new IntersectionObserver(
      (es) => {
        for (const x of es)
          if (x.isIntersecting) {
            __msgLimit += 30;
            const sh = t.scrollHeight,
              st = t.scrollTop;
            le(!0);
            t.scrollTop = st + (t.scrollHeight - sh);
            break;
          }
      },
      { root: t, rootMargin: "400px" },
    )),
    window.__msgObs.observe(el));
}
var __pc = {
  reasonLen: 0,
  reasonText: "",
  reasonOpen: null,
  toolOpen: null,
  buf: "",
  toolBuf: "",
  inTool: false,
};
var __PC_TAG = "<tool_call>",
  __PC_END = "</tool_call>",
  __PC_MAX_BUF = 16000;
// 滚动窗只保留最近 24 行 DOM 节点（可视 6 行），超出即从顶部回收
var __PC_MAX_LINES = 24;
// 6 行视窗的滚动速率参数：行高与 CSS --pi-row 对齐（22px）。
// 每滚过一行按 110ms 计，时长 = 行数 × 110ms，钳制在 70~280ms；
// 窗口扩到 6 行后既不瞬移，也不会慢到拖尾。
var __PC_ROW_PX = 22,
  __PC_ROW_MS = 110,
  __PC_SCROLL_MIN_MS = 70,
  __PC_SCROLL_MAX_MS = 280;
// 思考区 think 滚动窗：6 行，行高 19px（与 11.5px/1.7 字体对齐），每行 100ms
var __PI_THINK_ROW_PX = 19,
  __PI_THINK_ROW_MS = 100,
  __PI_THINK_MAX_LINES = 20;
function __pcEsc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
function __pcReset() {
  __pc.reasonLen = 0;
  __pc.reasonText = "";
  __pc.reasonOpen = null;
  __pc.toolOpen = null;
  __pc.buf = "";
  __pc.toolBuf = "";
  __pc.inTool = false;
}
function __pcSlot() {
  return document.getElementById("__stream-slot");
}
function __pcLines() {
  var e = __pcSlot();
  return e ? e.querySelector(".pi-lines") : null;
}
function __pcTraces() {
  var e = __pcSlot();
  return e ? e.querySelector(".pi-traces") : null;
}
// 思考/工具卡片独立于 4 行滚动窗，避免被上下渐灰遮罩裁切（参考设计）
function __pcCards() {
  var e = __pcSlot();
  return e ? e.querySelector(".pi-cards") : null;
}
// [优化 2·内存] 回收窗口外的行节点，避免长会话积累上万个 DOM 节点
function __pcTrim(p) {
  if (!p) return;
  var kids = p.children,
    over = kids.length - __PC_MAX_LINES;
  for (var i = 0; i < over; i++) p.removeChild(p.firstElementChild);
}
// depth 只用来给「最新一行」画闪烁光标；文字不再做逐行明暗渲染，
// 层次完全由 CSS 的上下半透明遮盖提供。末尾空行是「正在输入」的光标占位。
function __pcMarkDepth(p) {
  if (!p) return;
  var kids = p.children,
    n = kids.length,
    from = Math.max(0, n - 6);
  // 按物理行位置标注：depth 0 = 可视窗最下一行（最新），5 = 最上一行（最旧）。
  // 末尾空行是「正在输入」的光标占位，也占第 6 行，保证层级不被打乱。
  for (var i = from; i < n; i++) {
    var d = String(n - 1 - i);
    if (kids[i].dataset.depth !== d) kids[i].dataset.depth = d;
  }
}
// 按「需要滚过几行」计算时长并用 easeOutCubic 逐帧滚动。
// 6 行窗口下 delta 通常只有 1 行（22px），时长 110ms；连续 delta 会取消上一帧重新计时。
// 明暗不再逐行渲染：所有行同色，层次完全由 CSS 的上下半透明遮盖提供。
function __piSmoothScroll(el, rowPx, rowMs, maxMs) {
  if (!el) return;
  var target = Math.max(0, el.scrollHeight - el.clientHeight),
    start = el.scrollTop,
    delta = target - start;
  if (el.__piRaf) cancelAnimationFrame(el.__piRaf);
  if (delta <= 0.5) {
    el.__piRaf = 0;
    el.scrollTop = target;
    return;
  }
  var rows = delta / rowPx,
    dur = Math.min(maxMs, Math.max(__PC_SCROLL_MIN_MS, rows * rowMs)),
    t0 = 0;
  function step(ts) {
    if (!el.isConnected) {
      el.__piRaf = 0;
      return;
    }
    if (!t0) t0 = ts;
    var k = Math.min(1, (ts - t0) / dur),
      e = 1 - Math.pow(1 - k, 3);
    el.scrollTop = start + delta * e;
    if (k < 1) el.__piRaf = requestAnimationFrame(step);
    else {
      el.__piRaf = 0;
      el.scrollTop = target;
    }
  }
  el.__piRaf = requestAnimationFrame(step);
}
// 思考区：把推理流按行拆成 DOM，配合 6 行窗口与上下半透明遮盖滚动
function __piThinkAppend(v, p) {
  if (!v) return;
  var a = String(v).split("\n"),
    line = p.lastElementChild;
  if (!line || !line.classList.contains("pi-think-line")) {
    line = document.createElement("div");
    line.className = "pi-think-line";
    p.appendChild(line);
  }
  for (var i = 0; i < a.length; i++) {
    if (a[i]) line.appendChild(document.createTextNode(a[i]));
    if (i < a.length - 1) {
      line = document.createElement("div");
      line.className = "pi-think-line";
      p.appendChild(line);
    }
  }
  while (p.children.length > __PI_THINK_MAX_LINES) p.removeChild(p.firstElementChild);
}
function __pcScroll() {
  var l = __pcLines();
  if (l) {
    // 主滚动窗只在真正有正文时出现：推理阶段 .pi-lines 是空的，
    // 不渲染空框，避免和 thinking 卡片同时出现两个框（其中一个还是空的）。
    var con = l.parentElement;
    if (con && con.classList) {
      var hasText = !!(l.textContent && l.textContent.trim());
      // 流式吐字只在活动卡片（tool / thinking）内进行：.pi-cards 里还有
      // running 卡片时主滚动窗让位，避免普通输出框与 tools 框并存；
      // 卡片折叠进 traces 后 running 类被移除，判定自动转 false。
      var cs = __pcCards();
      var cardActive = !!(cs && cs.querySelector("details.running"));
      con.classList.toggle("is-empty", !hasText || cardActive);
    }
    // 6 行滚动窗，按滚过行数用 easeOutCubic 平滑滚动
    __piSmoothScroll(l, __PC_ROW_PX, __PC_ROW_MS, __PC_SCROLL_MAX_MS);
  }
  var t = E("#conversation");
  t && t.scrollHeight - t.scrollTop - t.clientHeight < 180 && (t.scrollTop = t.scrollHeight);
}
function __pcCurLine(p) {
  var l = p.lastElementChild;
  if (l && l.classList && l.classList.contains("pi-line")) return l;
  var d = document.createElement("div");
  d.className = "pi-line";
  p.appendChild(d);
  return d;
}
function __pcAppend(v, p) {
  if (!v) return;
  var a = String(v).split("\n"),
    l = __pcCurLine(p);
  for (var i = 0; i < a.length; i++) {
    if (a[i]) l.appendChild(document.createTextNode(a[i]));
    if (i < a.length - 1) {
      var d = document.createElement("div");
      d.className = "pi-line";
      p.appendChild(d);
      l = d;
    }
  }
  __pcTrim(p);
  __pcMarkDepth(p);
  __pcScroll();
}
function __pcThink(cls, name, desc) {
  var x = document.createElement("details");
  x.className = "pi-think " + cls + " running";
  x.open = true;
  x.innerHTML =
    '<summary><span class="pi-ico"></span><span class="pi-name">' +
    __pcEsc(name) +
    '</span><span class="pi-desc">' +
    __pcEsc(desc) +
    '</span><span class="pi-status running" aria-label="运行中" title="运行中"></span><span class="pi-chev">›</span></summary><div class="pi-body"></div>';
  var c = __pcCards();
  if (c) c.appendChild(x);
  __pcScroll();
  return x;
}
function __pcFold(x, meta, cls, steps) {
  if (!x) return;
  x.classList.remove("running");
  x.classList.add("done");
  var st = x.querySelector(".pi-status");
  if (st) {
    st.className = "pi-status done";
    st.textContent = "";
    st.setAttribute("aria-label", meta);
    st.setAttribute("title", meta);
  }
  var m = x.querySelector(".pi-meta");
  if (m) m.textContent = meta;
  // 推理链按句拆成编号步骤，展开即可回看完整思考（参考 trace-body-inner）
  if (typeof steps === "string" && steps) {
    var b = x.querySelector(".pi-body");
    if (b) {
      var arr = (steps.match(/[^。！？.!?\n]+[。！？.!?\n]?/g) || [])
        .filter(function (v) {
          return v.trim();
        })
        .slice(-40);
      b.innerHTML = arr
        .map(function (v, i) {
          return (
            '<div class="pi-step"><span class="pi-step-num">' +
            String(i + 1).padStart(2, "0") +
            "</span>" +
            __pcEsc(v.trim()) +
            "</div>"
          );
        })
        .join("");
    }
  }
  x.open = false;
  var tr = __pcTraces();
  if (tr && x.parentElement) {
    tr.appendChild(x);
    // [优化 2·内存] 折叠后的痕迹最多保留 8 条
    while (tr.children.length > 8) tr.removeChild(tr.firstElementChild);
  }
  x.className = cls;
  // 折叠痕迹淡入上浮浮现（同步完成，无异步竞态）
  x.classList.add("pi-fold-in");
  // 卡片折叠后立刻恢复主滚动窗显隐，不等下一条 delta
  __pcScroll();
}
function __pcReasonPush(d) {
  var el = __ensureStream();
  if (!el) return;
  var x = __pc.reasonOpen;
  if (!x) {
    x = __pcThink("pi-reason", "Deep thinking", "正在推理");
    __pc.reasonOpen = x;
  }
  var b = x && x.querySelector(".pi-body");
  if (b) {
    // 推理卡片用 6 行滚动窗：上下半透明遮盖，按行高计算滚动速率
    var lines = b.querySelector(".pi-think-lines");
    if (!lines) {
      b.textContent = "";
      lines = document.createElement("div");
      lines.className = "pi-think-lines";
      b.appendChild(lines);
    }
    __piThinkAppend(d, lines);
    __piSmoothScroll(b, __PI_THINK_ROW_PX, __PI_THINK_ROW_MS, __PC_SCROLL_MAX_MS);
  }
  // [优化 2·内存] 推理文本只保留尾部 8000 字
  __pc.reasonText = (__pc.reasonText + d).slice(-8000);
  __pcScroll();
}
function __pcCloseReason() {
  if (!__pc.reasonOpen) return;
  var x = __pc.reasonOpen,
    ds = x.querySelector(".pi-desc");
  if (ds) ds.textContent = "已完成推理";
  __pcFold(
    x,
    "已完成",
    "pi-trace pi-reason-trace pi-trace-done",
    __pc.reasonText,
  );
  __pc.reasonOpen = null;
}
function __pcOpenTool(name, desc) {
  if (__pc.toolOpen) __pcCloseTool("已结束");
  __pc.toolOpen = __pcThink("pi-tool", name || "tool_call", desc || "解析调用参数");
}
function __pcToolSetName(n) {
  var x = __pc.toolOpen;
  if (!x || !n) return;
  var e = x.querySelector(".pi-name");
  if (e) e.textContent = n;
}
function __pcToolSetDesc(h) {
  var x = __pc.toolOpen;
  if (!x || !h) return;
  var e = x.querySelector(".pi-desc");
  if (e) e.textContent = String(h).slice(0, 90);
}
function __pcToolAppend(d) {
  var x = __pc.toolOpen;
  if (!x || !d) return;
  var b = x.querySelector(".pi-body");
  if (b) {
    b.appendChild(document.createTextNode(d));
    b.scrollTop = b.scrollHeight;
  }
  var s = b ? (b.textContent || "").slice(-240) : "",
    nm = /"name"\s*:\s*"([^"]+)"/.exec(s);
  if (nm) __pcToolSetName(nm[1]);
  var h = /"(?:command|path|code|filename)"\s*:\s*"([^"]{1,80})"/.exec(s);
  if (h) __pcToolSetDesc(h[1]);
  __pcScroll();
}
function __pcToolFromJson(s) {
  try {
    var o = JSON.parse(s),
      a = Array.isArray(o) ? o[0] : o;
    if (!a) return;
    __pcToolSetName(a.name);
    var g = a.arguments || {};
    __pcToolSetDesc(g.path || g.name || g.command || g.code || g.filename);
  } catch (e) {}
}
function __pcCloseTool(meta) {
  if (!__pc.toolOpen) return;
  var x = __pc.toolOpen;
  __pcFold(x, meta || "已结束", "pi-trace pi-tool-trace pi-trace-done");
  __pc.toolOpen = null;
}
function __pcText(d) {
  // [优化 2·内存] 标签探测缓冲只保留尾部，异常长输出不会把字符串撑爆
  if (__pc.toolBuf.length > __PC_MAX_BUF) __pc.toolBuf = __pc.toolBuf.slice(-__PC_MAX_BUF);
  if (__pc.buf.length > __PC_MAX_BUF) __pc.buf = __pc.buf.slice(-__PC_MAX_BUF);
  if (__pc.inTool) {
    __pc.toolBuf += d;
    var q = __pc.toolBuf.indexOf(__PC_END);
    if (q >= 0) {
      var js = __pc.toolBuf.slice(0, q);
      __pc.toolBuf = "";
      __pc.inTool = false;
      __pcToolFromJson(js.trim());
      __pcCloseTool("调用完成");
    } else __pcToolAppend(d);
    return;
  }
  __pc.buf += d;
  var i = __pc.buf.indexOf(__PC_TAG);
  if (i < 0) {
    var k = 0,
      mx = Math.min(__pc.buf.length, __PC_TAG.length - 1);
    for (var n = mx; n > 0; n--) {
      if (__PC_TAG.indexOf(__pc.buf.slice(-n)) === 0) {
        k = n;
        break;
      }
    }
    if (k < __pc.buf.length) {
      var out = __pc.buf.slice(0, __pc.buf.length - k);
      __pc.buf = k ? __pc.buf.slice(-k) : "";
      __tyPush(out);
    }
    return;
  }
  var before = __pc.buf.slice(0, i);
  if (before) __tyPush(before);
  __pc.toolBuf = __pc.buf.slice(i + __PC_TAG.length);
  __pc.buf = "";
  __pc.inTool = true;
  __pcOpenTool(null, "解析调用参数");
  var q2 = __pc.toolBuf.indexOf(__PC_END);
  if (q2 >= 0) {
    var js2 = __pc.toolBuf.slice(0, q2);
    __pc.toolBuf = "";
    __pc.inTool = false;
    __pcToolFromJson(js2.trim());
    __pcCloseTool("调用完成");
  } else __pcToolAppend(__pc.toolBuf);
}
function __pcFlushText() {
  if (__pc.buf) {
    __tyPush(__pc.buf);
    __pc.buf = "";
  }
  if (__pc.inTool) {
    __pc.inTool = false;
    __pc.toolBuf = "";
    __pcCloseTool("已结束");
  }
  if (__pc.reasonOpen) __pcCloseReason();
}
// [优化 1·实时渲染] 去掉逐字限速打字机队列
// 原实现把每个 delta 拆成字符入队，再按 __tyTarget=20 帧限速吐字；模型输出
// 一快，队列就积压成「一大坨」，用户要等整段接收完才看得到文字，且队列数组
// 会长期持有上万个字符元素。现在改为字符串缓冲 + 单次 rAF 合并：delta 到达后
// 至多一帧即逐行上屏，既不排队等待，也不做长尾动画。
var __tyBuf = "",
  __tyRaf = 0,
  __tyMaxBuf = 12000;
function __tyReset() {
  __tyRaf && cancelAnimationFrame(__tyRaf), (__tyRaf = 0), (__tyBuf = "");
}
function __tyDrain() {
  __tyRaf = 0;
  if (!__tyBuf) return;
  var v = __tyBuf;
  __tyBuf = "";
  var p =
    window.__streamEl && window.__streamEl.isConnected
      ? window.__streamEl.querySelector(".prose")
      : null;
  if (p) __pcAppend(v, p);
}
function __tyFlush() {
  __tyRaf && cancelAnimationFrame(__tyRaf), (__tyRaf = 0);
  __pcFlushText();
  __tyDrain();
  __tyBuf = "";
}
function __tyPush(s) {
  if (!s) return;
  // 缓冲上限：隐藏标签页 / DOM 未就绪时防止字符串无限增长
  __tyBuf = (__tyBuf + s).slice(-__tyMaxBuf);
  __tyRaf || (__tyRaf = requestAnimationFrame(__tyDrain));
}
// 自检探针（无副作用）：供测试/线上验证「DSML 信封不再被判成 stop、工具调用能续跑」。
// minify 后顶层函数不会挂到 window，故由此显式导出一个只读的解析结果。
window.__piProbe = function (text, tools) {
  const events = [];
  const p = ni({ tools: tools || "prompt", format: "openai", model: "probe" }, {
    push: (e) => events.push(e),
  });
  p.emit.text(text);
  p.emit.finish("stop");
  const done = events.find((e) => e.type === "done");
  return {
    stopReason: done.message.stopReason,
    content: done.message.content,
    healed: __dsmlHeal(text),
  };
};
window.__piLive = function (ev) {
  if (!ev || !ev.type) return;
  if (ev.type === "start") {
    __pcReset();
    return;
  }
  if (ev.type === "text_delta" && typeof ev.delta === "string" && ev.delta) {
    window.__streamLive = !0;
    var el = __ensureStream();
    if (!el) return;
    if (window.__piConsoleEnabled === false) {
      __tyPush(ev.delta);
      return;
    }
    var r = ev.partial && ev.partial.reasoning,
      rl = typeof r === "string" ? r.length : 0;
    var isR = rl > __pc.reasonLen && r.slice(-ev.delta.length) === ev.delta;
    if (isR) {
      __pc.reasonLen = rl;
      __pcReasonPush(ev.delta);
      return;
    }
    if (__pc.reasonOpen) __pcCloseReason();
    __pcText(ev.delta);
    return;
  }
  if (window.__piConsoleEnabled === false) return;
  if (ev.type === "toolcall_start") {
    window.__streamLive = !0;
    __ensureStream();
    __pcOpenTool(null, "接收调用参数");
  } else if (ev.type === "toolcall_delta") {
    __pcToolAppend(ev.delta || "");
  } else if (ev.type === "toolcall_end") {
    var c = ev.toolCall;
    if (c) {
      __pcToolSetName(c.name);
      var g = c.arguments || {};
      __pcToolSetDesc(g.path || g.name || g.command || g.code || g.filename);
    }
    __pcCloseTool("调用完成");
  } else if (ev.type === "done" || ev.type === "error") {
    if (__pc.reasonOpen) __pcCloseReason();
    if (__pc.toolOpen) __pcCloseTool("已结束");
  }
};
function __ensureStream() {
  const t = E("#conversation"),
    list = t.querySelector(".message-list");
  if (!list) return null;
  let el = document.getElementById("__stream-slot");
  if (!el) {
    (el = document.createElement("div")),
      (el.id = "__stream-slot"),
      list.appendChild(el),
      __tyReset(),
      __pcReset();
  }
  if (!el.querySelector(".prose")) {
    (el.className = "message assistant-message no-anim"),
      (el.innerHTML =
        '<div class="assistant-label"><img class="agent-mini" src="/favicon.1e6bda1f.ico" alt="one agent" aria-hidden="true">助手 <span>正在生成</span></div><div class="pi-traces"></div><div class="pi-cards"></div><div class="pi-console is-empty"><div class="pi-lines"><div class="prose"></div></div></div>'),
      (window.__streamText = "");
  }
  const th = list.querySelector(".thinking");
  th && th.remove(), (window.__streamEl = el), (window.__streamKey = $().id);
  return el;
}
function __doPatch() {
  if (!Me || window.__streamLive) return;
  const el = __ensureStream();
  if (!el) {
    le();
    return;
  }
  const prose = el.querySelector(".prose");
  if (!prose) {
    (el.innerHTML = ya(Me)),
      el.classList.add("no-anim"),
      (window.__streamText = (Me.content || [])
        .filter((x) => x.type === "text")
        .map((x) => x.text)
        .join("\n"));
    return;
  }
  const txt = (Me.content || [])
      .filter((x) => x.type === "text")
      .map((x) => x.text)
      .join("\n"),
    prev = window.__streamText || "",
    hasTool = (Me.content || []).some((x) => x.type === "toolCall");
  if (hasTool || window.__streamStruct) {
    (window.__streamStruct = !0),
      (el.innerHTML = ya(Me)),
      el.classList.add("no-anim"),
      (window.__streamText = txt);
  } else if (txt.startsWith(prev)) {
    const d = txt.slice(prev.length);
    d && prose.appendChild(document.createTextNode(d)), (window.__streamText = txt);
  } else (prose.textContent = txt), (window.__streamText = txt);
  nt(), tt();
  const t = E("#conversation");
  t.scrollHeight - t.scrollTop - t.clientHeight < 180 && (t.scrollTop = t.scrollHeight);
}
function __patchStream() {
  const n = Date.now(),
    f = n - (window.__patchLast || 0) > 400;
  window.__patchLast = n;
  if (f) {
    window.__patchRaf && (cancelAnimationFrame(window.__patchRaf), (window.__patchRaf = 0)),
      __doPatch();
    return;
  }
  if (window.__patchRaf) return;
  window.__patchRaf = requestAnimationFrame(() => {
    (window.__patchRaf = 0), __doPatch();
  });
}
function cr() {
  Yi ||
    (Yi = setTimeout(() => {
      (Yi = void 0), le();
    }, 80));
}
function ga(t, e) {
  const n = (s, i, r) =>
    `<button class="msg-action" data-action="${s}" data-id="${I(t)}" title="${r}" aria-label="${r}">${S(i)}</button>`;
  return e === "user"
    ? `<div class="message-actions">${n("copy-msg", "copy", "复制")}${n("edit-msg", "pencil", "重新编辑输入")}${n("delete-msg", "trash-2", "删除")}</div>`
    : `<div class="message-actions">${n("roll-msg", "rotate-ccw", "重试本回合")}${n("copy-msg", "copy", "复制")}${n("branch", "git-branch", "从此处分支继续")}${n("delete-msg", "trash-2", "删除")}</div>`;
}
function Dr(t) {
  return typeof t.content == "string"
    ? t.content
    : (t.content || []).filter((e) => e.type === "text").map((e) => e.text).join(`
`);
}
function ya(t, e) {
  if (t.role === "system") return "";
  if (t.role === "user") {
    const n =
      typeof t.content == "string"
        ? t.content
        : t.content?.filter((s) => s.type === "text").map((s) => s.text).join(`
`);
    return `<div class="message user-message"><div class="user-bubble">${I(n)}${Array.isArray(t.content) && t.content.some((s) => s.type === "image") ? '<span class="image-note">附带图像</span>' : ""}</div>${e ? ga(e, "user") : ""}</div>`;
  }
  if (t.role === "toolResult") {
    const n =
        t.content?.filter((r) => r.type === "text").map((r) => r.text).join(`
`) || "",
      s =
        t.toolName === "edit" &&
        typeof t.details?.oldText == "string" &&
        typeof t.details?.newText == "string"
          ? ay(t.details.oldText, t.details.newText)
          : null,
      i = s
        ? `<pre class="diff-block">${s.map(
            (r) =>
              `<span class="diff-${r.kind}">${r.kind === "add" ? "+" : r.kind === "del" ? "-" : " "}${I(r.text)}</span>`,
          ).join(`
`)}</pre>`
        : `<pre>${I(n.slice(0, 16e3))}</pre>`;
    return `<div class="tool-result ${t.isError ? "error" : ""}"><details><summary>${S(t.isError ? "circle-help" : "check")}<span>${I(t.toolName)}</span><span class="tool-result-label">${I(
      n
        .split(
          `
`,
        )[0]
        .slice(0, 120),
    )}</span></summary>${i}</details>${t.details?.path ? `<button data-action="open-file" data-path="${I(t.details.path)}" class="tool-file">${S("file-text")}${I(t.details.path.split("/").pop())}${S("arrow-right")}</button>` : ""}</div>`;
  }
  if (t.role === "assistant") {
    let n =
      t.content?.filter((i) => i.type === "text").map((i) => i.text).join(`
`) || "";
    const s = t.content?.filter((i) => i.type === "toolCall") || [],
      __rs = typeof t.reasoning === "string" ? t.reasoning : "";
    let __rt = "";
    if (__rs && n.startsWith(__rs)) {
      (n = n.slice(__rs.length).replace(/^\n+/, "")),
        (__rt = `<details class="pi-reason-trace pi-trace"><summary><span class="pi-ico"></span><span class="pi-name">Deep thinking</span><span class="pi-desc">已完成推理</span><span class="pi-status done" aria-label="已完成" title="已完成"></span><span class="pi-chev">›</span></summary><div class="pi-body">${(__rs.slice(0, 8000).match(/[^。！？.!?\n]+[。！？.!?\n]?/g) || []).filter((v) => v.trim()).slice(-40).map((v, i) => `<div class="pi-step"><span class="pi-step-num">${String(i + 1).padStart(2, "0")}</span>${I(v.trim())}</div>`).join("")}</div></details>`);
    }
    return `<div class="message assistant-message"><div class="assistant-label"><img class="agent-mini" src="/favicon.1e6bda1f.ico" alt="one agent" aria-hidden="true">助手 <span>${t === Me ? "正在生成" : ""}</span></div>${__rt}${n ? `<div class="prose">${cc(n)}</div>` : ""}${s.map((i) => `<details class="tool-call pi-trace"><summary>${S("terminal")}<span>${I(i.name)}</span><code>${I(i.arguments?.path || i.arguments?.name || "").slice(0, 180)}</code><span class="pi-status done" aria-label="已完成" title="已完成"></span><span class="pi-chev">›</span></summary><pre>${I(JSON.stringify(i.arguments || {}, null, 2).slice(0, 4e3))}</pre></details>`).join("")}${t.stopReason === "error" ? `<div class="error-wrap" role="button" tabindex="0" data-action="show-error" data-id="${e}" title="点击查看完整报错"><div class="error-message">${I(t.errorMessage || "模型请求失败")}</div><span class="error-hint">${S("circle-help")}点击查看完整报错</span></div>` : ""}${t.stopReason === "aborted" ? '<div class="muted">生成已停止。未完成的工具调用不会执行。</div>' : ""}${t.stopReason === "length" ? '<div class="error-message">达到输出上限：此轮工具未执行，请提高输出上限或分段生成。</div>' : ""}${e ? ga(e, "assistant") : ""}</div>`;
  }
  return "";
}
function le(keep) {
  const t = E("#conversation"),
    e = t.scrollHeight - t.scrollTop - t.clientHeight < 180,
    n = mt($()),
    s = n.filter((i) => i.message?.role && i.message.role !== "system"),
    __sid0 = $().id;
  if (
    (Me || window.__streamLive) &&
    window.__streamEl &&
    window.__streamEl.isConnected &&
    window.__streamKey === __sid0
  )
    return;
  (window.__streamLive = !1),
    (window.__streamEl = null),
    (window.__streamText = ""),
    (window.__streamStruct = !1),
    __tyReset();
  __sid0 !== window.__msgSess && ((window.__msgSess = __sid0), (__msgLimit = 30));
  const __total = n.length,
    __hidden = Math.max(0, __total - __msgLimit),
    __shown = __hidden > 0 ? n.slice(__total - __msgLimit) : n,
    __sent =
      __hidden > 0
        ? `<div id="msg-sentinel" class="msg-sentinel">上方还有 ${__hidden} 条消息 · 滚动加载</div>`
        : "";
  !s.length && !Me
    ? (t.innerHTML = `<div class="welcome"><div class="welcome-eyebrow"><span class="dot"></span>一个极简、可扩展的智能体</div>${__av("welcome-mark")}<h1>想法，变成作品。</h1><p>从一行想法开始。智能体会使用工具、编写文件，<br>直到你拥有可以打开的成果。</p><div class="suggestions"><button data-action="suggest" data-text="帮我做一页 STUDIO NORTH 的作品集首页，一家独立设计工作室：冷灰底、超大衬线标题、三张用 CSS 渐变做的项目封面，滚动时给一点克制的动效。做完直接打开预览，我想看看它在手机上是什么样。">${S("code")}<span>做一个漂亮的落地页<small>说完就能看到预览</small></span>${S("arrow-right")}</button><button data-action="suggest" data-text="写一篇叫《深夜邮局》的短篇：一间只在 23:00 到 04:00 营业的邮局，专门收寄那些没能说出口的话。让一位值夜店员和一封被退回的信带出一个完整的故事，结尾留点没说破的余味。写完存成 markdown 给我。">${S("book-open")}<span>写一个值得读的故事<small>写完直接存成文件</small></span>${S("arrow-right")}</button><button data-action="suggest" data-text="用 Python 帮我看看这家小店上周的营业额：周一到周日是 1280、1650、1420、2100、1890、3200、2760 元。算算日均、哪天最好、周末比工作日高多少，再把结论和一张柱状图做成一页能打开的报告。">${S("play")}<span>算一组数据，出张图<small>跑完 Python，直接看结果</small></span>${S("arrow-right")}</button></div><div class="welcome-bottom">${S("shield")}你的文件和会话，留在你的浏览器里。</div></div>`)
    : (t.innerHTML = `<div class="message-list">${__sent}${__shown.map((i) => (i.type === "compaction" ? `<div class="compaction-marker">${S("layers")}上下文已压缩 · 原始消息保留<details><summary>查看摘要</summary><p>${I(i.summary)}</p></details></div>` : i.message ? ya(i.message, i.id) : "")).join("")}${Me ? '<div id="__stream-slot"></div>' : ""}${ve && !Me ? '<div class="thinking"><span></span><span></span><span></span><label>正在思考或执行工具</label></div>' : ""}${ve || Me || window.__streamLive ? "" : Ry()}</div>`),
    __obsSentinel(t),
    nt(),
    tt(),
    s.length && !keep && (ve || e) && (t.scrollTop = t.scrollHeight);
}
function cy() {
  E("#queue-bar").classList.toggle("hidden", !St.steering.length && !St.followUp.length),
    (E("#queue-bar").innerHTML =
      `<span>引导 ${St.steering.length} · 跟进 ${St.followUp.length}</span><span>${I([...St.steering, ...St.followUp].join(" · ").slice(0, 100))}</span><button data-action="clear-queue">返回输入框</button>`);
}
async function dc() {
  const t = E("#prompt");
  let e = t.value.trim();
  if (!e && !nn.length && !Be.length) return;
  // v49: /tree /fork /clone（纯会话操作，不依赖模型请求）
  const __v49cmd = __piV49Cmd(e);
  if (__v49cmd) {
    (t.value = ""), (t.style.height = ""), await __piV49RunCmd(__v49cmd);
    return;
  }
  if (ve) {
    // v27: 多会话下 ve 表示"活动会话在发送"；把 steer/followUp 发给该会话的 runner 而非单例 U
    const __v27Act = window.__piMultiUIV27 && window.__piMulti &&
      window.__piMulti.registry.get(w.activeSessionId);
    if (__v27Act && __v27Act.runner) {
      const __v27Mode = E("#queue-kind").value === "follow" ? "followUp" : "steer";
      __v27Act.runner[__v27Mode](e), (t.value = "");
    } else {
      E("#queue-kind").value === "follow" ? U.followUp(e) : U.steer(e), (t.value = "");
    }
    return;
  }
  if (!Mr() || !w.config.model) {
    Te("api"), C("请先配置 API 并选择模型");
    return;
  }
  if (e === "/compact") {
    (t.value = ""), await U.compactNow(), le();
    return;
  }
  const n = e.match(/^\/template:([\w-]+)\s*([\s\S]*)$/);
  if (n) {
    const r = w.templates?.find((o) => o.name === n[1]);
    if (!r) {
      C("模板不存在");
      return;
    }
    e = r.content.replace(/\{\{input\}\}/g, n[2]);
  }
  const s = Be;
  if (((Be = []), s.length)) {
    const r = [...new Set(s.map((o) => Py(o.detected_type)))].join("、");
    e += `${
      e
        ? `

`
        : ""
    }[附件文件任务]
${s.map(
  (o) =>
    `<file file_id="${o.file_id}" path="${o.path}" original_name="${o.original_name}" size="${o.size}" detected_type="${o.detected_type}" status="${o.status}" />`,
).join(`
`)}
（请先按需用 skill 工具加载 ${r} 技能了解处理方式，再用 extract 工具按 path 提取附件内容，然后处理用户请求。）`;
  }
  const i = [...nn];
  (nn = []),
    (E("#attachments").innerHTML = ""),
    (t.value = ""),
    (t.style.height = ""),
    $().title === "新会话" && ($().title = Ym(e)),
    (tn = await Vn($().workspace, $().id)),
    U.refresh(),
    sn(),
    (ve = !0),
    tt(),
    le();
  try {
    await (window.__piMultiUIV27 && window.__piMulti && window.__piMulti.sendFg
      ? window.__piMulti.sendFg(e, i)
      : U.send(e, i));
  } finally {
    (ve = !1), (Me = null), le(), tt(), await fe(), await bc();
  }
}
function dy(t) {
  const e = $().entries.find((n) => n.id === t);
  e?.message &&
    navigator.clipboard.writeText(Dr(e.message)).then(
      () => C("已复制到剪贴板"),
      () => C("复制失败"),
    );
}
function uy(t) {
  const n = $().entries.find((s) => s.id === t)?.message?.errorMessage || "模型请求失败";
  Se(
    "完整报错",
    "模型请求失败详情",
    `<pre id="error-detail-pre" class="error-detail">${I(n)}</pre><div class="error-detail-actions"><button class="secondary-button" data-action="copy-error">${S("copy")}复制报错</button></div>`,
    "error-detail",
    !0,
  );
}
async function py(t) {
  if (!j()) return;
  const e = $(),
    n = e.entries.find((i) => i.id === t);
  if (!n || n.message?.role !== "user") return;
  if (!n.parentId || !$r(e, n.parentId)) {
    C("无法编辑该消息");
    return;
  }
  U.restore();
  const s = E("#prompt");
  (s.value = Dr(n.message)), s.focus(), await un(), le(), C("已回到发送前，编辑后重新发送");
}
async function hy(t) {
  if (!j()) return;
  if (!Mr() || !w.config.model) {
    Te("api"), C("请先配置 API 并选择模型");
    return;
  }
  const e = $(),
    n = mt(e),
    s = n.findIndex((a) => a.id === t);
  if (s < 0) return;
  let i = n[s].message?.role === "user" ? s : -1;
  if (i < 0) {
    for (let a = s; a >= 0; a--)
      if (n[a].message?.role === "user") {
        i = a;
        break;
      }
  }
  if (i < 0) {
    C("未找到本回合的用户消息");
    return;
  }
  const r = n[i].message,
    o = Dr(r),
    l = (Array.isArray(r.content) ? r.content : [])
      .filter((a) => a.type === "image" && typeof a.data == "string")
      .map((a) => ({ type: "image", data: a.data, mimeType: a.mimeType || "image/png" }));
  if (!o && !l.length) {
    C("该回合无可重发的内容");
    return;
  }
  if (!n[i].parentId || !$r(e, n[i].parentId)) {
    C("无法重试该消息");
    return;
  }
  U.restore(), await un(), (ve = !0), (Me = null), tt(), le();
  try {
    await (window.__piMultiUIV27 && window.__piMulti && window.__piMulti.sendFg
      ? window.__piMulti.sendFg(o, l)
      : U.send(o, l));
  } finally {
    (ve = !1), (Me = null), le(), tt(), await fe(), await bc();
  }
}
async function fy(t) {
  if (!j()) return;
  const e = $();
  if (!e.entries.some((r) => r.id === t)) return;
  const n = mt(e),
    s = n.findIndex((r) => r.id === t),
    i =
      s >= 0
        ? n.slice(s + 1).filter((r) => r.type === "message" && r.message?.role !== "system").length
        : 0;
  if (confirm(i ? `删除这条消息及其后的 ${i} 条消息？` : "删除这条消息？")) {
    if (!qm(e, t)) {
      C("无法删除");
      return;
    }
    U.restore(), await un(), le(), C("消息已删除");
  }
}
async function Jn(t, __p1Reason, __p1Parent) {
  const __p1why = __p1Reason || "resume";
  const __p1sw = await __piP1Decide("session_before_switch", { reason: __p1why, targetId: t,
    targetSessionFile: t, previousSessionFile: w && w.activeSessionId, sessionId: w && w.activeSessionId });
  if (__p1sw.cancelled) return;
  // v27: 若存在后台运行任务，允许切会话（注册表 runner 的 getSession 恒自身，不受切换影响）
  const __v27BgBusy = !!(window.__piMultiUIV27 && window.__piMulti &&
    window.__piMulti.status().active.some((x) => x.busy));
  (__v27BgBusy || j()) &&
    ((w.activeSessionId = t),
    // v27: 切会话后把 ve 同步为"新活动会话是否有 busy runner"，避免陈旧 ve 卡住新会话
    (ve = window.__piMultiUIV27 && window.__piMulti
      ? window.__piMulti.status().active.some((x) => x.busy && x.sessionId === t)
      : ve),
    (ue = ""),
    (Be = []),
    (tn = await Vn($().workspace, $().id)),
    U.restore(),
    await fe(),
    wc(),
    le(),
    Qn(),
    await pe());
  await __piP1Emit("session_start", { reason: __p1why, sessionId: t,
    previousSessionFile: __p1Parent || (w && w.activeSessionId) || "" });
}
async function uc() {
  if (!j()) return;
  const t = Dt();
  w.sessions.unshift(t),
    await pt(t),
    await ne(t.id, {
      path: "/workspace/README.md",
      content: Ka,
      mime: "text/markdown",
      updated: Date.now(),
    }),
    await Jn(t.id, "new"),
    E("#prompt").focus();
}
function Qn() {
  E("#sidebar").classList.remove("open"), E("#scrim").classList.remove("visible");
}
function Re() {
  __piP1Emit("ui_prompt_end", { id: Xe, sessionId: "" });
  Dn && (URL.revokeObjectURL(Dn), (Dn = "")), (E("#modal-root").innerHTML = ""), (Xe = ""), Os++;
}
function __fg(h) {
  const s = String(h || "").replace("#", "");
  if (!/^[0-9a-f]{6}$/i.test(s)) return "#fff";
  const r = parseInt(s.slice(0, 2), 16),
    g = parseInt(s.slice(2, 4), 16),
    b = parseInt(s.slice(4, 6), 16);
  return (r * 299 + g * 587 + b * 114) / 1e3 > 150 ? "#111" : "#fff";
}
function __avA() {
  const a = (w && w.prefs && w.prefs.avatar) || { letter: "P", bg: "#111111" };
  return {
    letter: String(a.letter || "P")
      .slice(0, 1)
      .toUpperCase(),
    bg: /^#[0-9a-f]{6}$/i.test(a.bg || "") ? a.bg : "#111111",
  };
}
function __av(cls, act) {
  return `<img class="${cls} __ava __ava-img" src="/favicon.1e6bda1f.ico" alt="one agent">`;
}
function __avsync() {}
function __avp() {
  const a = __avA(),
    LZ = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""),
    COLS = [
      "#111111",
      "#1f2937",
      "#ffffff",
      "#dc2626",
      "#ea580c",
      "#ca8a04",
      "#16a34a",
      "#0891b2",
      "#2563eb",
      "#7c3aed",
      "#db2777",
    ];
  Se(
    "头像",
    "字母与底色用于侧边栏、首页的品牌标记，随时可改。",
    `<div class="field-label">字母</div><div class="__avgrid">${LZ.map((c) => `<button type="button" class="__avcell${c === a.letter ? " on" : ""}" data-action="avatar-letter" data-letter="${c}">${c}</button>`).join("")}</div><div class="field-label" style="margin-top:16px">底色</div><div class="__avgrid">${COLS.map((c) => `<button type="button" class="__avcell __avcol${c === a.bg ? " on" : ""}" data-action="avatar-color" data-color="${c}" aria-label="底色 ${c}"><i style="background:${c}"></i></button>`).join("")}<input type="color" value="${a.bg}" aria-label="自定义底色" class="__avpick" id="__avpick"></div><p class="field-help">默认黑底 P。选中的字母与底色会同步到侧边栏顶部、首页大标记和左下角头像。</p>`,
    "settings",
  );
  const pk = document.getElementById("__avpick");
  pk && (pk.onchange = () => __avset("bg", pk.value));
}
async function __avset(k, v) {
  const a = __avA();
  if (k === "letter") {
    if (!/^[A-Z]$/.test(String(v || ""))) return;
    w.prefs.avatar = { ...a, letter: v };
  } else {
    if (!/^#[0-9a-f]{6}$/i.test(String(v || ""))) return;
    w.prefs.avatar = { ...a, bg: v };
  }
  __avsync();
  await pe();
  document.querySelectorAll(".__avcell.on").forEach((el) => el.classList.remove("on"));
  const sel = k === "letter" ? `[data-letter="${v}"]` : `[data-color="${v}"]`,
    hit = document.querySelector(".modal " + sel);
  hit && hit.classList.add("on");
}
window.__avset = __avset;
function Se(t, e, n, s, i, r, o) {
  __piP1Emit("ui_prompt_start", { title: t, id: r, sessionId: "" });
  (Xe = s),
    (E("#modal-root").innerHTML =
      `<div class="modal-scrim" data-action="close-modal"></div><section class="modal ${i ? "wide" : ""}" role="dialog" aria-modal="true" aria-label="${I(t)}"><header class="modal-header"><div><h2>${I(t)}</h2>${e ? `<p>${I(e)}</p>` : ""}</div><button class="icon-button" data-action="close-modal" aria-label="关闭">${S("x")}</button></header><div class="modal-content">${n}</div></section>`),
    nt();
  __piBindAutoSave();
  // v16b：运行偏好默认收起。用户本次手动展开后做标记，避免重复渲染时又被收起。
  try {
    const __pf = document.getElementById("prefs-fold");
    if (__pf && __pf.tagName === "DETAILS") {
      if (__pf.dataset.piUserToggled !== "1") __pf.open = !1;
      __pf.addEventListener("toggle", function () {
        if (__pf.open) __pf.dataset.piUserToggled = "1";
      });
    }
  } catch (e0) {}
}
function Te(t = "api") {
  Se(
    "设置",
    "模型在云端回答。智能体、文件与记忆在此设备。",
    `<div class="tabs"><button class="${t === "api" ? "active" : ""}" data-action="settings-api">供应商</button><button class="${t === "general" ? "active" : ""}" data-action="settings-general">偏好与数据</button></div>${
      t === "api"
        ? my()
        : `
  <div class="settings-group"><h3>外观</h3><button class="settings-row" data-action="theme">${S("sun")}<span>浅色模式</span><span class="toggle ${w.theme === "light" ? "on" : ""}"></span></button></div>
  <div class="settings-group"><h3>会话与文件</h3><button class="settings-row" data-action="export-session">${S("download")}<span>导出当前会话 JSONL</span>${S("arrow-right")}</button><button class="settings-row" data-action="export-pi-session">${S("download")}<span>导出 Pi 兼容 JSONL</span>${S("arrow-right")}</button><button class="settings-row" data-action="export-logs">${S("download")}<span>导出日志</span>${S("arrow-right")}</button><button class="settings-row" data-action="import-session">${S("upload")}<span>导入会话 JSONL（自动识别格式）</span>${S("arrow-right")}</button><button class="settings-row" data-action="backup">${S("download")}<span>备份全部本地数据（不含密钥）</span>${S("arrow-right")}</button><button class="settings-row" data-action="restore-backup">${S("upload")}<span>恢复数据备份（重新配置密钥）</span>${S("arrow-right")}</button><button class="settings-row" data-action="persist-storage">${S("shield")}<span>请求持久化浏览器存储</span>${S("arrow-right")}</button><button class="settings-row" data-action="compact">${S("layers")}<span>现在压缩上下文</span>${S("arrow-right")}</button><button class="settings-row danger" data-action="delete-session">${S("trash-2")}<span>删除当前会话</span></button></div>
  <div class="notice">文件、会话、技能、模式、供应商配置均按浏览器和域名隔离，不会跨设备同步。清除网站数据会删除它们，请定期备份。产物预览在不允许同源访问的沙箱中运行。</div>`
    }`,
    "settings",
  );
}
function my() {
  const t = ae(w);
  return `<div class="settings-group"><h3>供应商</h3>${w.providers
    .map(
      (n) => `<div class="provider-row">
    <button class="settings-row" data-action="use-provider" data-id="${I(n.id)}">${S("server")}<span><b>${I(n.name)}</b><small>${I(Nr[za(n.format)] || n.format.kind)} · ${I(oy(n.baseUrl) || "未配置地址")} · ${n.models.length} 模型${n.id === w.activeProviderId ? " · 使用中" : ""}</small></span>${n.id === w.activeProviderId ? S("check") : S("arrow-right")}</button>
    <button class="icon-button" data-action="edit-provider" data-id="${I(n.id)}" aria-label="编辑 ${I(n.name)}" title="编辑">${S("pencil")}</button>
    <button class="icon-button" data-action="delete-provider" data-id="${I(n.id)}" aria-label="删除 ${I(n.name)}" title="删除">${S("trash-2")}</button>
  </div>`,
    )
    .join(
      "",
    )}<button class="settings-row" data-action="add-provider">${S("plus")}<span>添加供应商</span></button></div>
  <div class="settings-group"><h3>当前连接 · ${I(t?.name || "")}</h3><button class="settings-row" data-action="models">${S("sparkles")}<span>模型</span><small class="mono">${I(w.config.model || "未选择模型")}</small>${S("arrow-right")}</button><p class="field-help">模型目录拉取失败时，点开「模型」面板可直接手动输入模型 ID 添加并使用（设置 models）。</p></div>
  <details class="settings-fold" id="prefs-fold"><summary><h3>运行偏好（全局）</h3><span class="pi-fold-hint">点击展开</span><span class="pi-chev">›</span></summary><form id="prefs-form">
    <div class="field-grid"><div><label class="field-label">TOOLS</label><select name="toolPreference" aria-label="工具调用模式"><option value="auto" ${w.prefs.toolPreference === "auto" ? "selected" : ""}>自动：按模型检测</option><option value="native" ${w.prefs.toolPreference === "native" ? "selected" : ""}>原生 tools</option><option value="prompt" ${w.prefs.toolPreference === "prompt" ? "selected" : ""}>提示词注入适配</option></select></div><div><label class="field-label">STREAM</label><select name="streamMode" aria-label="流模式"><option value="auto" ${w.prefs.streamMode === "auto" ? "selected" : ""}>AUTO 模式</option><option value="native" ${w.prefs.streamMode === "native" ? "selected" : ""}>流式</option><option value="batch" ${w.prefs.streamMode === "batch" ? "selected" : ""}>非流式</option></select></div></div>
    <div class="field-grid"><div><label class="field-label">TEMPERATURE</label><input name="temperature" type="number" min="0" max="2" step="0.1" value="${w.prefs.temperature}" aria-label="温度"></div><div><label class="field-label">全局 RPM（可选）</label><input name="globalRpm" type="number" min="1" placeholder="不限" value="${w.prefs.globalRpm ?? ""}" aria-label="全局每分钟请求上限"><p class="field-help">有效速率 = min(全局, 供应商, 模型)</p></div></div>
    <div class="field-grid"><div><label class="field-label">会话 TOKEN 预算</label><input name="budgetTokens" type="number" min="0" step="1000" placeholder="0 / 不限" value="${w.prefs.budgetTokens || ""}" aria-label="会话 token 预算"><p class="field-help">按计费 token 累计；达到后下一次请求在本地拦截。</p></div><div><label class="field-label">会话费用预算 USD</label><input name="budgetUsd" type="number" min="0" step="0.01" placeholder="0 / 不限" value="${w.prefs.budgetUsd || ""}" aria-label="会话费用预算"><p class="field-help">需配置 window.__piPricing 单价；未定价时只统计已定价部分。</p></div></div>
    <div class="prefs-save-row"><button type="button" class="primary-button" data-action="save-prefs">立即保存</button><span id="prefs-autosave" class="autosave-hint">选项改动后自动保存</span></div></form></details>
  <div class="notice">${S("shield")}密钥仅存本设备 IndexedDB 的 secrets 表（明文、不加密）——只防肩窥，不构成安全边界；不要在不可信设备上记住密钥。调用经 Worker 转发到你配置的提供商，Worker 不保存密钥。</div>`;
}
function __pp(p) {
  const f = E("#provider-form");
  if (!f) return;
  const m = {
    deepseek: { name: "DeepSeek", kind: "openai", baseUrl: "https://api.deepseek.com/v1" },
  }[p];
  if (!m) return;
  (f.querySelector("[name=name]").value = m.name),
    (f.querySelector("[name=kind]").value = m.kind),
    (f.querySelector("[name=baseUrl]").value = m.baseUrl),
    f.querySelector("[name=apiKey]").focus(),
    C("已填入预设，请补上 API Key 后保存");
}
function wa(t) {
  const e = t ? w.providers.find((r) => r.id === t) : void 0,
    n = e?.format || { kind: "openai" };
  Se(
    e ? "编辑供应商" : "添加供应商",
    "连接层：一个端点 + 一种认证方式。密钥写入本机 keyring（secrets 表），不进备份。",
    `
  <form id="provider-form" data-id="${I(e?.id || "")}"><div class="field-label">快捷预设</div><div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px"><button type="button" class="secondary-button" data-action="preset-provider" data-preset="deepseek">DeepSeek</button></div>
    <label class="field-label">名称</label><input name="name" value="${I(e?.name || "")}" placeholder="如 OpenRouter / 本地 Ollama" aria-label="供应商名称">
    <label class="field-label">格式</label><select name="kind" aria-label="API 格式">${Object.entries(
      Nr,
    )
      .map(([r, o]) => `<option value="${r}" ${n.kind === r ? "selected" : ""}>${o}</option>`)
      .join("")}</select>
    <label class="field-label">BASE URL</label><input name="baseUrl" value="${I(e?.baseUrl || "")}" placeholder="https://your-api.example.com" aria-label="API 地址"><p class="field-help">支持省略 https:// 与 /v1；不要填写完整 chat/completions 路径。</p>
    <label class="field-label">API KEY</label><div class="secret-field"><input name="apiKey" type="password" autocomplete="off" placeholder="${e && mp(e.keyRef) ? "已保存（留空保持不变）" : "仅保存在你的浏览器"}" aria-label="API 密钥"><button type="button" data-action="reveal-key">显示</button></div>
    <label class="field-label">供应商 RPM（可选）</label><input name="rpm" type="number" min="1" placeholder="每分钟请求上限" value="${e?.limits.rpm ?? ""}" aria-label="供应商 RPM">
    <div class="fmt-field" data-kinds="azure"><label class="field-label">AZURE API VERSION</label><input name="azureVersion" value="${I(n.kind === "azure" ? n.azureVersion : "2024-10-21")}" aria-label="Azure API 版本"></div>
    <div class="fmt-field" data-kinds="anthropic"><label class="field-label">ANTHROPIC VERSION</label><input name="anthropicVersion" value="${I(n.kind === "anthropic" ? n.version : "2023-06-01")}" aria-label="Anthropic 版本头"></div>
    <label class="checkbox-row"><input name="rememberKey" type="checkbox" ${w.prefs.rememberKey ? "checked" : ""}><span>记住密钥（此浏览器 IndexedDB；不勾选则仅本次会话有效）</span></label>
    <button type="button" class="primary-button full" data-action="save-provider">保存供应商</button>
  </form>`,
    "provider",
  );
  const s = E("#provider-form [name=kind]"),
    i = () => {
      for (const r of Array.from(document.querySelectorAll(".fmt-field")))
        r.style.display = r.dataset.kinds.split(",").includes(s.value) ? "" : "none";
    };
  s.addEventListener("change", i), i();
}
async function gy() {
  if (!j()) return;
  const t = E("#provider-form");
  if (!t) return;
  const e = new FormData(t),
    n = t.dataset.id || "",
    s = n ? w.providers.find((u) => u.id === n) : void 0,
    i = s || Xs(),
    r = String(e.get("kind")),
    o = String(e.get("baseUrl")).trim();
  if (!o && r !== "ollama") {
    C("请填写 BASE URL");
    return;
  }
  const l = String(e.get("apiKey") || "").trim(),
    a = e.has("rememberKey"),
    c = s?.baseUrl;
  (i.name = String(e.get("name")).trim().slice(0, 60) || s?.name || Nr[r]),
    (i.baseUrl = o),
    (i.format =
      r === "azure"
        ? { kind: r, azureVersion: String(e.get("azureVersion")).trim() || "2024-10-21" }
        : r === "anthropic"
          ? { kind: r, version: String(e.get("anthropicVersion")).trim() || "2023-06-01" }
          : { kind: r });
  const d = Number(e.get("rpm"));
  if (
    ((i.limits = { rpm: Number.isFinite(d) && d >= 1 ? Math.floor(d) : void 0 }),
    (w.prefs.rememberKey = a),
    l && (await Va(i.keyRef, l, a)),
    s)
  ) {
    if (c !== i.baseUrl)
      for (const u of i.models)
        await kr(i.id, u.id), (u.limits.source = "manual"), (u.limits.confidence = 0);
  } else {
    w.providers.push(i);
    const u = ae(w);
    (!w.activeProviderId || (u && !u.baseUrl)) && (w.activeProviderId = i.id);
  }
  await De(i), await He(), Te("api"), C("供应商已保存到此浏览器");
}
async function yy(t) {
  if (!j()) return;
  if (w.providers.length <= 1) {
    C("至少保留一个供应商");
    return;
  }
  const e = w.providers.find((n) => n.id === t);
  if (e && confirm(`删除供应商「${e.name}」？其模型与容量数据一并删除，本机密钥也会移除。`)) {
    w.providers = w.providers.filter((n) => n.id !== t);
    for (const n of e.models) await kr(e.id, n.id);
    await wp(e.id),
      await gp(e.keyRef),
      w.activeProviderId === t &&
        ((w.activeProviderId = w.providers[0].id),
        (w.activeModelId = w.providers[0].models[0]?.id || "")),
      await He(),
      Te("api"),
      C(`已删除 ${e.name}`);
  }
}
async function wy(t) {
  if (!j()) return;
  const e = w.providers.find((n) => n.id === t);
  if (!e || t === w.activeProviderId) {
    Te("api");
    return;
  }
  (w.activeProviderId = t),
    e.models.some((n) => n.id === w.activeModelId) || (w.activeModelId = e.models[0]?.id || ""),
    await He(),
    Te("api"),
    C(`已切换到 ${e.name}${w.config.model ? ` · ${w.config.model}` : "（未选择模型）"}`);
}
// [优化 5·设置] 选项改动后自动保存：防抖 500ms，就地持久化，不重建 modal
// （重建会丢焦点/光标，也不适合边改边存）。手动「立即保存」复用同一条路径。
function __prefsCollect() {
  const t = E("#prefs-form");
  if (!t) return !1;
  const e = new FormData(t);
  (w.prefs.toolPreference = String(e.get("toolPreference"))),
    (w.prefs.streamMode = String(e.get("streamMode")));
  const n = Number(e.get("temperature"));
  Number.isFinite(n) && (w.prefs.temperature = Math.max(0, Math.min(2, n)));
  const s = Number(e.get("globalRpm"));
  w.prefs.globalRpm = Number.isFinite(s) && s >= 1 ? Math.floor(s) : void 0;
  const bt = Number(e.get("budgetTokens"));
  w.prefs.budgetTokens = Number.isFinite(bt) && bt > 0 ? Math.floor(bt) : 0;
  const bu = Number(e.get("budgetUsd"));
  w.prefs.budgetUsd = Number.isFinite(bu) && bu > 0 ? Math.round(bu * 1e6) / 1e6 : 0;
  try { globalThis.__piBudgetCfg = { tokens: w.prefs.budgetTokens, usd: w.prefs.budgetUsd }; } catch (_) {}
  return !0;
}
var __prefsTimer = 0,
  __prefsSaving = !1;
function __prefsState(text, tone) {
  const el = document.getElementById("prefs-autosave");
  if (!el) return;
  el.textContent = text;
  el.dataset.tone = tone || "";
}
async function __prefsSave(auto) {
  if (!j() || __prefsSaving || !__prefsCollect()) return;
  __prefsSaving = !0;
  __prefsState(auto ? "正在自动保存…" : "正在保存…", "busy");
  try {
    await He();
    __prefsState(auto ? "✓ 已自动保存" : "✓ 已保存", "ok");
  } catch (e) {
    __prefsState("保存失败，请点「立即保存」重试", "err");
  } finally {
    __prefsSaving = !1;
  }
}
function __piBindAutoSave() {
  const f = document.getElementById("prefs-form");
  if (!f || f.dataset.autosaveBound) return;
  f.dataset.autosaveBound = "1";
  const onEdit = () => {
    __prefsState("改动待保存…", "busy");
    clearTimeout(__prefsTimer);
    __prefsTimer = setTimeout(() => __prefsSave(!0), 500);
  };
  f.addEventListener("input", onEdit);
  f.addEventListener("change", onEdit);
}
async function by() {
  if (!j()) return;
  clearTimeout(__prefsTimer);
  await __prefsSave(!1);
  C("偏好已保存");
}
async function __emptyProvHint() {
  const st = E("#models-status");
  if (!st) return;
  const empty = w.providers.filter((p) => p.enabled && p.baseUrl && !p.models.length);
  empty.length &&
    (st.innerHTML +=
      (st.innerHTML ? " " : "") +
      empty
        .map(
          (p) =>
            `<button class="pull-link" data-action="pull-prov" data-provider="${p.id}">拉取「${I(p.name)}」的模型</button>`,
        )
        .join(" "));
}
// ── v3：折叠控制 + 模型删除黑名单 ───────────────────────────────────────
function __piShowManualBox(show) {
  const box = E("#manual-model-box"),
    s = E("#model-search");
  if (!box) return;
  box.classList.toggle("is-collapsed", !show);
  s && s.setAttribute("aria-expanded", show ? "true" : "false");
}
function __piRemovedList() {
  if (!Array.isArray(w.removedModels)) w.removedModels = [];
  return w.removedModels;
}
function __piIsRemoved(pid, id) {
  const l = Array.isArray(w.removedModels) ? w.removedModels : [];
  return l.some((x) => x && x.pid === pid && x.id === id);
}
function __piRenderRemovedBar() {
  const bar = E("#removed-models-bar");
  if (!bar) return;
  const l = Array.isArray(w.removedModels) ? w.removedModels : [],
    open = bar.dataset.open === "1";
  bar.innerHTML = l.length
    ? `<span>已移除 ${l.length} 个模型 · <button class="pull-link" data-action="toggle-removed-models">${open ? "收起" : "查看 / 恢复"}</button></span>` +
      (open
        ? l
            .map(
              (x) =>
                `<div class="removed-model-row"><span class="mono">${I(x.id)} <small>（${I(x.prov || x.pid)}）</small></span><button class="secondary-button" data-action="restore-model" data-model="${I(x.id)}" data-provider="${I(x.pid)}">恢复</button></div>`,
            )
            .join("")
        : "")
    : "";
}
async function __piRestoreModel(pid, id) {
  if (!j() || !id) return;
  const l = __piRemovedList(),
    k = l.findIndex((x) => x.pid === pid && x.id === id);
  if (k < 0) return;
  const rec = l[k],
    p = w.providers.find((x) => x.id === pid) || ae(w);
  p.models.some((m) => m.id === id) || p.models.push(structuredClone(rec.model || Js(id)));
  l.splice(k, 1);
  await De(p), await He(), ft();
  C(`已恢复 ${id}`);
}
// ── /v3 helpers ─────────────────────────────────────────────────────────
async function pc() {
  if (!j()) return;
  const t = ae(w),
    providers = w.providers || [],
    multi = providers.length > 1;
  Se(
    "模型",
    "",
    `<div class="search-field">${S("search")}<input id="model-search" placeholder="搜索模型，或添加模型" aria-label="搜索模型" aria-expanded="false" aria-controls="manual-model-box"><button class="icon-button" data-action="toggle-manual-box" aria-label="添加模型" title="添加模型">${S("plus")}</button><button class="icon-button" data-action="reload-models" aria-label="重新拉取模型">${S("refresh-cw")}</button></div><div class="manual-model-box is-collapsed" id="manual-model-box"><div class="manual-model-title"><span class="dot"></span>手动输入模型（拉取模型目录失败时可用，无需 /models 端点）</div><div class="manual-model-row"><input id="manual-model-input" placeholder="模型 ID，例如 gpt-4o / deepseek-chat / claude-3-5-sonnet-20241022" aria-label="手动输入模型 ID" autocomplete="off" spellcheck="false">${multi ? `<select id="manual-model-provider" aria-label="添加到供应商">${providers.map((p) => `<option value="${I(p.id)}" ${p.id === w.activeProviderId ? "selected" : ""}>${I(p.name)}</option>`).join("")}</select>` : ""}<button class="primary-button" data-action="add-manual-model">${S("plus")}添加并使用</button></div><div id="manual-model-help" class="field-help">${Mr() ? "手动输入的模型会保存到所选供应商并立即设为当前模型，刷新后仍保留；容量可用行尾图标手动编辑。" : "当前尚未配置供应商地址 / API 密钥：模型会先保存，请到「设置 → 供应商」补全后即可使用。"}</div></div><div id="models-status" class="field-help"></div><div id="removed-models-bar" class="removed-models-bar"></div><div id="models-list" class="models-list"><div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div></div><div class="model-bottom"><button class="secondary-button" data-action="ping">${S("activity")}连通性测试</button><button class="secondary-button" data-action="use-model">使用此模型</button></div><div id="probe-result" class="notice">连通性测试一次完成：端点 · 密钥 · 模型 · 工具支持 · 容量，结果写回模型台账。</div>`,
    "models",
  ),
    E("#model-search").addEventListener("input", ft),
    E("#model-search").addEventListener("focus", () => __piShowManualBox(!0)),
    E("#model-search").addEventListener("click", () => __piShowManualBox(!0)),
    E("#model-search").addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") return __piShowManualBox(!1);
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      const v = E("#model-search").value.trim();
      if (!v) return;
      const hit = w.providers.find((p) => p.models.some((m) => m.id.toLowerCase() === v.toLowerCase()));
      if (hit) return void fc(v, hit.id);
      // 未命中：展开添加面板并预填，不直接添加，避免把搜索词误当成模型 ID
      __piShowManualBox(!0);
      const inp = E("#manual-model-input");
      inp && (inp.value = v);
      const help = E("#manual-model-help");
      help && (help.textContent = `已填入「${v}」。点「添加并使用」或在下方输入框按回车即可添加；继续搜索请修改上方关键字。`);
      inp && inp.focus();
    }),
    E("#manual-model-input").addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      __addManualModel(E("#manual-model-input").value, E("#manual-model-provider")?.value || "");
    }),
    t.models.length
      ? ((E("#models-status").innerHTML =
          `${w.providers.length} 个供应商 · 共 ${w.providers.reduce((a, p) => a + p.models.length, 0)} 个模型（绿色为当前供应商与当前模型；点击行尾图标探测容量 / 手动编辑 / 移除）`),
        ft())
      : await hc(),
    __emptyProvHint();
}
function ft() {
  if (Xe !== "models") return;
  const raw = E("#model-search").value.trim(),
    t = raw.toLowerCase(),
    rows = [];
  for (const p of w.providers) {
    const curP = p.id === w.activeProviderId;
    for (const s of p.models) {
      if (
        t &&
        !s.id.toLowerCase().includes(t) &&
        !(s.label || "").toLowerCase().includes(t) &&
        !p.name.toLowerCase().includes(t)
      )
        continue;
      rows.push({ p, s, curP });
    }
  }
  rows.sort((a, b) => (b.curP ? 1 : 0) - (a.curP ? 1 : 0));
  (E("#models-list").innerHTML = rows.length
    ? rows
        .map(({ p, s, curP }) => {
          const i = curP && s.id === w.activeModelId,
            r = s.limits,
            o =
              s.caps.tools === "native"
                ? "原生 Tools"
                : s.caps.tools === "prompt"
                  ? "提示词工具适配"
                  : "工具能力未验证",
            acts = curP
              ? `<button class="icon-button" data-action="probe-capacity" data-model="${I(s.id)}" aria-label="探测容量" title="探测容量（最少请求）">${S("gauge")}</button>
      <button class="icon-button" data-action="edit-model" data-model="${I(s.id)}" aria-label="手动编辑容量" title="手动编辑容量">${S("sliders-horizontal")}</button>
      <button class="icon-button" data-action="remove-model" data-model="${I(s.id)}" data-provider="${I(p.id)}" aria-label="移除模型" title="移除（可恢复）">${S("trash-2")}</button>`
              : `<button class="icon-button" data-action="remove-model" data-model="${I(s.id)}" data-provider="${I(p.id)}" aria-label="移除模型" title="移除（可恢复）">${S("trash-2")}</button>`;
          return `<div class="model-row ${i ? "selected" : ""}${curP ? " cur-prov" : ""}">
      <button class="model-main" data-action="choose-model" data-model="${I(s.id)}" data-provider="${p.id}"><span class="model-logo">${S("sparkles")}</span><span>${I(s.id)} <small class="prov-tag${curP ? " cur" : ""}">（${I(p.name)}）</small>${s.label ? ` <small>${I(s.label)}</small>` : ""}<small>${o} · ctx ${We(r.contextWindow)} · out ${We(r.maxOutput)}<span class="badge-src src-${r.source}" title="容量来源">${Ys[r.source]} · ${qa[r.confidence]}</span></small></span>${S(i ? "check" : "arrow-right")}</button>
      ${acts}
    </div>`;
        })
        .join("")
      : '<p class="empty-note">模型列表为空：点开上方搜索框可添加模型，或点击右上角刷新重新拉取。</p>'),
    nt(),
    __piRenderRemovedBar();
}
function Xn(t, e) {
  const n = sy(t.id);
  return n
    ? (t.caps.tools === "unknown" &&
        n.tools !== void 0 &&
        (t.caps.tools = n.tools ? "native" : "prompt"),
      n.vision && (t.caps.vision = !0),
      !t.label && n.label && (t.label = n.label),
      t.limits.confidence === 1 && t.limits.maxOutput > 128e3 && (t.limits.maxOutput = 128e3),
      !e &&
        t.limits.confidence === 0 &&
        (n.ctx || n.out) &&
        (n.ctx && (t.limits.contextWindow = n.ctx),
        n.out && (t.limits.maxOutput = n.out),
        (t.limits.source = "declared"),
        (t.limits.confidence = 1)),
      !0)
    : !1;
}
async function __pullProv(pid) {
  const p = w.providers.find((x) => x.id === pid);
  if (!p) return;
  const t = ++Os,
    st = E("#models-status");
  st && (st.textContent = `正在拉取「${p.name}」的模型…`), await oc();
  try {
    const e = await nc(
      {
        ...w.config,
        format: za(p.format),
        baseUrl: p.baseUrl || "",
        apiKey: fp(p.keyRef),
        providerId: p.id,
      },
      AbortSignal.timeout(6e4),
    );
    if (t !== Os || Xe !== "models") return;
    let n = 0,
      i = 0,
      r = 0;
    for (const o of e) {
      const l = p.models.find((a) => a.id === o.id);
      if (l)
        o.declared &&
          (l.limits.source === "declared" || l.limits.confidence === 0) &&
          ((l.limits.contextWindow = o.declared.contextWindow || l.limits.contextWindow),
          (l.limits.maxOutput = o.declared.maxOutput || l.limits.maxOutput),
          (l.limits.source = "declared"),
          (l.limits.confidence = 2),
          i++),
          Xn(l, o.declared) && r++;
      else {
        if (__piIsRemoved(p.id, o.id)) continue;
        const a = Js(o.id, o.declared);
        Xn(a, o.declared) && r++, p.models.push(a), n++;
      }
    }
    (n || i) && (await De(p), await He()),
      st &&
        (st.textContent = `「${p.name}」发现 ${e.length} 个模型（新增 ${n}，声明容量更新 ${i}，models.dev 目录匹配 ${r}）`),
      ft();
  } catch (e) {
    if (t !== Os || Xe !== "models") return;
    st &&
      (st.innerHTML = `拉取「${I(p.name)}」失败：${I(e.message)} <button class="pull-link" data-action="focus-manual-model">改用手动输入模型</button>（手动输入无需 /models 目录，保存即可使用）`),
    ft();
  }
}
async function hc() {
  const t = ++Os;
  if (Xe === "models") {
    (E("#models-status").textContent = "正在通过 Worker 拉取模型（含声明容量）…"), await oc();
    try {
      const e = await nc({ ...w.config }, AbortSignal.timeout(6e4));
      if (t !== Os || Xe !== "models") return;
      const n = ae(w);
      let s = 0,
        i = 0,
        r = 0;
      for (const o of e) {
        const l = n.models.find((a) => a.id === o.id);
        if (l)
          o.declared &&
            (l.limits.source === "declared" || l.limits.confidence === 0) &&
            ((l.limits.contextWindow = o.declared.contextWindow || l.limits.contextWindow),
            (l.limits.maxOutput = o.declared.maxOutput || l.limits.maxOutput),
            (l.limits.source = "declared"),
            (l.limits.confidence = 2),
            i++),
            Xn(l, o.declared) && r++;
        else {
          if (__piIsRemoved(n.id, o.id)) continue;
          const a = Js(o.id, o.declared);
          Xn(a, o.declared) && r++, n.models.push(a), s++;
        }
      }
      (s || i) && (await De(n), await He()),
        (E("#models-status").textContent =
          `${n.name} · 发现 ${e.length} 个模型（新增 ${s}，声明容量更新 ${i}，models.dev 目录匹配 ${r}）`),
        ft();
    } catch (e) {
      if (t !== Os || Xe !== "models") return;
      (E("#models-status").innerHTML =
        `拉取失败：${I(e.message)} <button class="pull-link" data-action="focus-manual-model">改用手动输入模型</button>（手动输入的模型无需 /models 目录，保存后即可直接使用）`),
      ft();
    }
  }
}
async function fc(t, pid) {
  if (!j() || !t) return;
  if (pid && pid !== w.activeProviderId && w.providers.some((p) => p.id === pid)) {
    w.activeProviderId = pid;
    w.activeModelId = "";
  }
  const e = ae(w);
  if (!e.models.some((s) => s.id === t)) {
    const s = Js(t);
    Xn(s), e.models.push(s);
  }
  (w.activeModelId = t), await De(e), await He(), ft();
  // v49: 模型切换写入 session entry（append-only；与 leaf 绑定的下一批消息成为它的子节点）
  try {
    __piV49RecordModelChange($(), pid || w.activeProviderId, t);
  } catch (__v49e) {}
  const n = await Ya(e.id, t);
  document.querySelector("#probe-result") &&
    (E("#probe-result").textContent =
      n?.detail ||
      `已选择 ${t}。当前容量 ctx ${We(w.config.contextWindow)} / out ${We(w.config.maxTokens)}（目录或声明预填，可点击仪表图标探测校准）。`),
    C(`已选择 ${t}`);
}
// 手动输入模型 ID：不依赖供应商 /models 目录，直接写入供应商台账并选用。
function __normModelId(t) {
  return String(t ?? "").trim().replace(/^models\//, "").trim();
}
async function __addManualModel(raw, pid, btn) {
  if (!j()) return;
  const id = __normModelId(raw),
    help = E("#manual-model-help");
  if (!id) {
    help && (help.textContent = "请先填写模型 ID，例如 gpt-4o、deepseek-chat。");
    E("#manual-model-input")?.focus();
    return;
  }
  if (id.length > 200 || /["'`\x00-\x1f]/.test(id)) {
    help && (help.textContent = "模型 ID 不合法：不能包含引号、反引号或控制字符，且不超过 200 个字符。");
    return;
  }
  const target = pid && w.providers.some((p) => p.id === pid) ? pid : w.activeProviderId,
    prov = w.providers.find((p) => p.id === target) || ae(w),
    exists = prov.models.some((m) => m.id === id);
  btn && (btn.disabled = !0);
  btn && (btn.disabled = !0);
  try {
    await fc(id, prov.id);
    // 用户主动重新添加曾被移除的模型：清掉黑名单，否则下次拉取仍会跳过
    if (Array.isArray(w.removedModels)) {
      const ri = w.removedModels.findIndex((x) => x.pid === prov.id && x.id === id);
      ri >= 0 && (w.removedModels.splice(ri, 1), await He());
    }
    const s = E("#model-search"),
      inp = E("#manual-model-input");
    ft();
    const st = E("#models-status");
    st &&
      (st.innerHTML = `<span class="ok-text">${exists ? "已选用" : "已手动添加并使用"}「${I(id)}」</span> · 保存到「${I(prov.name)}」，无需拉取模型目录，刷新页面后仍保留。可在行尾图标手动编辑上下文 / 输出上限。`);
    help && (help.textContent = `已添加：${id}。可继续输入其它模型 ID，或关闭面板。`);
    C(exists ? `已选用 ${id}` : `已手动添加 ${id}`);
  } finally {
    btn && (btn.disabled = !1);
  }
}
function __pb(i) {
  const el = document.querySelector("#probe-result");
  if (!el) return;
  __pb.s = __pb.s || [0, 0, 0];
  __pb.s[i] = 1;
  const n = ["连通性", "工具支持", "容量探测"];
  el.textContent =
    __pb.s
      .map((v, j) => (v ? "\u2713 " + n[j] + "已通过" : "\u2026 " + n[j] + "探测中"))
      .join(" \u00b7 ") + "（可能需几十秒）";
}
async function mc(t = {}) {
  if (!w.config.model) return C("先选择一个模型"), !1;
  const e =
    t.button === null
      ? null
      : (t.button ?? document.querySelector('.modal button[data-action="ping"]'));
  if (e?.disabled) return !1;
  e && ((e.disabled = !0), e.classList.add("is-loading"));
  const n = { ...w.config },
    s = n.model,
    r = w.providers.find((l) => l.id === n.providerId)?.models.find((l) => l.id === n.model);
  document.querySelector("#probe-result") &&
    ((E("#probe-result").textContent =
      `正在测试 ${s}：连通性 · 工具支持 · 容量探测——每完成一项会在下方逐条提示`),
    (__pb.s = null));
  let o = !1;
  try {
    const l =
        r && r.limits.source === "declared"
          ? { contextWindow: r.limits.contextWindow, maxOutput: r.limits.maxOutput }
          : {},
      [a, c, d] = await Promise.allSettled([
        Pg(n, AbortSignal.timeout(6e4)).then((v) => (__pb(0), v)),
        Mg(n, AbortSignal.timeout(9e4)).then((v) => (__pb(1), v)),
        rc(
          {
            ...n,
            maxTokens: r?.limits.maxOutput ?? n.maxTokens,
            contextWindow: r?.limits.contextWindow ?? n.contextWindow,
          },
          l,
          void 0,
          AbortSignal.timeout(12e4),
        ).then((v) => (__pb(2), v)),
      ]),
      u = w.providers.find((f) => f.id === n.providerId),
      h = u?.models.find((f) => f.id === n.model),
      g = a.status === "fulfilled" ? Date.now() : void 0,
      b = [];
    if (((o = a.status === "fulfilled"), a.status === "fulfilled")) {
      const f = a.value;
      b.push(
        `✓ 连通正常 · ${s} · ${f.ms}ms · ${f.text ? `回复片段："${f.text.slice(0, 80)}"` : f.finish === "length" ? "回复为空（推理模型把 token 用在了思考上，连通性不受影响）" : "回复为空"}`,
      );
    } else b.push(`✗ 连通失败 · ${s} · ${a.reason?.message || "未知错误"}`);
    const y = [];
    if (c.status === "fulfilled") {
      const f = c.value;
      u && h && (h.caps.tools = f.support),
        y.push(`tools: ${f.support} · ${f.detail}`),
        sn(),
        U.isBusy || U.refresh(),
        b.push(
          `工具：${f.support === "native" ? "原生 Tools 可用" : f.support === "prompt" ? "未检测到原生 Tools，已启用提示词适配" : "未确定"}（${f.detail}）`,
        );
    } else
      y.push(`连通性${o ? "已验证" : "失败"} · 工具探测失败：${c.reason?.message || "请求出错"}`),
        b.push(`工具：未确定（${c.reason?.message || "探测请求失败"}）`);
    if (d.status === "fulfilled") {
      const f = d.value;
      u &&
        h &&
        (f.maxOutput && (h.limits.maxOutput = f.maxOutput),
        f.contextWindow && (h.limits.contextWindow = f.contextWindow),
        (h.limits.source = f.outputSource || f.contextSource || "probed"),
        (h.limits.confidence = f.confidence),
        (h.limits.probedAt = Date.now()),
        (h.limits.probeVersion = ut),
        await De(u),
        n.model === w.activeModelId && (await He())),
        y.push(
          `ctx: ${We(f.contextWindow || h?.limits.contextWindow || 0)} · out: ${We(f.maxOutput || h?.limits.maxOutput || 0)}`,
        ),
        b.push(
          `容量：ctx ${We(f.contextWindow || h?.limits.contextWindow || 0)} / out ${We(f.maxOutput || h?.limits.maxOutput || 0)}（${Ys[f.outputSource || f.contextSource || "probed"]}，${f.requestsUsed} 次请求）`,
        ),
        ft();
    } else b.push(`容量：探测失败（${d.reason?.message || "请求出错"}）`);
    c.status === "fulfilled" || d.status === "fulfilled"
      ? await Lt({
          providerId: n.providerId || "",
          modelId: n.model,
          contextWindow: d.status === "fulfilled" ? d.value.contextWindow : void 0,
          maxOutput: d.status === "fulfilled" ? d.value.maxOutput : void 0,
          source:
            (d.status === "fulfilled" && (d.value.outputSource || d.value.contextSource)) ||
            "probed",
          confidence: d.status === "fulfilled" ? d.value.confidence : 1,
          detail: y.join(" · "),
          probedAt: Date.now(),
          probeVersion: ut,
          verifiedAt: g,
          baseUrlFingerprint: u?.baseUrl,
        })
      : await Lt({
          providerId: n.providerId || "",
          modelId: n.model,
          source: "probed",
          confidence: 1,
          detail: y.join(" · "),
          probedAt: Date.now(),
          probeVersion: ut,
          verifiedAt: g,
          baseUrlFingerprint: u?.baseUrl,
        }),
      document.querySelector("#probe-result") &&
        (E("#probe-result").textContent = b.join(`
`)),
      C(
        o
          ? "连通性测试通过"
          : `连通性测试失败：${a.status === "rejected" ? a.reason?.message || "未知错误" : ""}`,
      );
  } finally {
    e && ((e.disabled = !1), e.classList.remove("is-loading"));
  }
  return o;
}
async function ky() {
  if (!j()) return;
  const __sel = document.querySelector('.model-row.selected [data-action="choose-model"]');
  const t = __sel ? __sel.getAttribute("data-model") : w.activeModelId || "",
    __pv = __sel ? __sel.getAttribute("data-provider") : "";
  if (
    (__pv &&
      __pv !== w.activeProviderId &&
      w.providers.some((p) => p.id === __pv) &&
      (w.activeProviderId = __pv),
    t && w.activeModelId !== t && (w.activeModelId = t),
    !t)
  ) {
    C("请先在列表中点击选择模型（搜索框仅用于查找过滤）");
    return;
  }
  const e = document.querySelector('.modal button[data-action="use-model"]');
  if (!e?.disabled) {
    e && ((e.disabled = !0), e.classList.add("is-loading"));
    try {
      const n = ae(w),
        s = await Ya(n.id, t);
      if (
        !(
          !!s?.verifiedAt &&
          Date.now() - s.verifiedAt < ic &&
          !!s?.detail?.startsWith("tools:") &&
          !!s?.detail?.includes("ctx:")
        ) &&
        !(await mc({}))
      ) {
        C("连通性测试未通过，请检查后重试");
        return;
      }
      Te("api"), C(`当前模型已确认：${t}`);
    } finally {
      e && ((e.disabled = !1), e.classList.remove("is-loading"));
    }
  }
}
async function xy(t) {
  if (!j()) return;
  const e = ae(w),
    n = e.models.find((r) => r.id === t);
  if (!n) return;
  const s =
      n.limits.source === "declared"
        ? { contextWindow: n.limits.contextWindow, maxOutput: n.limits.maxOutput }
        : {},
    i = {
      ...w.config,
      model: t,
      maxTokens: n.limits.maxOutput,
      contextWindow: n.limits.contextWindow,
    };
  document.querySelector("#probe-result") &&
    (E("#probe-result").textContent =
      `正在探测 ${t} 的容量…（探测请求走独立小桶，不影响正常对话额度）`);
  try {
    const r = await rc(i, s, void 0, AbortSignal.timeout(12e4)),
      o = Date.now();
    r.maxOutput && (n.limits.maxOutput = r.maxOutput),
      r.contextWindow && (n.limits.contextWindow = r.contextWindow),
      (n.limits.source = r.outputSource || r.contextSource || "probed"),
      (n.limits.confidence = r.confidence),
      (n.limits.probedAt = o),
      (n.limits.probeVersion = ut),
      await De(e),
      await Lt({
        providerId: e.id,
        modelId: t,
        contextWindow: r.contextWindow,
        maxOutput: r.maxOutput,
        source: n.limits.source,
        confidence: r.confidence,
        probedAt: o,
        probeVersion: ut,
        baseUrlFingerprint: e.baseUrl,
        detail: r.detail,
      }),
      t === w.activeModelId && (await He()),
      document.querySelector("#probe-result") &&
        (E("#probe-result").textContent = `${r.detail}（${r.requestsUsed} 次请求）`),
      ft(),
      C(
        `容量探测完成：ctx ${We(n.limits.contextWindow)} · out ${We(n.limits.maxOutput)} · ${Ys[n.limits.source]}`,
      );
  } catch (r) {
    C(`探测失败：${r.message}`),
      document.querySelector("#probe-result") &&
        (E("#probe-result").textContent = `探测失败：${r.message}`);
  }
}
function vy(t) {
  const n = ae(w).models.find((i) => i.id === t);
  if (!n) return;
  const s =
    n.limits.probedAt && Date.now() - n.limits.probedAt > ic ? "（数据已超 30 天，建议重测）" : "";
  Se(
    `编辑容量 · ${n.id}`,
    `手动输入优先于声明值；当前来源：${Ys[n.limits.source]} · 置信 ${qa[n.limits.confidence]}${n.limits.probedAt ? ` · 探测于 ${new Date(n.limits.probedAt).toLocaleString()}${s}` : ""}。`,
    `
  <form id="model-form">
    <div class="field-grid"><div><label class="field-label">CONTEXT WINDOW</label><input name="contextWindow" type="number" min="4096" max="2000000" value="${n.limits.contextWindow}" aria-label="上下文窗口"></div><div><label class="field-label">MAX OUTPUT</label><input name="maxOutput" type="number" min="256" max="128000" value="${n.limits.maxOutput}" aria-label="最大输出"></div></div>
    <div class="field-grid"><div><label class="field-label">模型级 RPM（可选）</label><input name="rpm" type="number" min="1" value="${n.rpm ?? ""}" placeholder="继承供应商" aria-label="模型级 RPM"></div><div><label class="field-label">VISION</label><select name="vision" aria-label="视觉能力"><option value="no" ${n.caps.vision ? "" : "selected"}>不支持图像</option><option value="yes" ${n.caps.vision ? "selected" : ""}>支持图像输入</option></select></div></div>
    <p class="field-help">探测出的 maxOutput 常是“服务端静默截断后的观测值”，不是真上限；手动值同样只是配置，不代表服务端事实。</p>
    <button type="button" class="primary-button full" data-action="save-model" data-model="${I(t)}">保存容量</button>
  </form>`,
    "model",
  );
}
async function Ty(t) {
  if (!j()) return;
  const e = E("#model-form");
  if (!e) return;
  const n = new FormData(e),
    s = ae(w),
    i = s.models.find((a) => a.id === t);
  if (!i) return;
  const r = Number(n.get("contextWindow")),
    o = Number(n.get("maxOutput"));
  if (!(r >= 4096 && r <= 2e6) || !(o >= 256 && o <= 128e3) || o > r) {
    C("请检查上下文窗口与输出上限");
    return;
  }
  (i.limits.contextWindow = Math.floor(r)),
    (i.limits.maxOutput = Math.floor(o)),
    (i.limits.source = "manual"),
    (i.limits.confidence = 2);
  const l = Number(n.get("rpm"));
  (i.rpm = Number.isFinite(l) && l >= 1 ? Math.floor(l) : void 0),
    (i.caps.vision = String(n.get("vision")) === "yes"),
    await De(s),
    await Lt({
      providerId: s.id,
      modelId: t,
      contextWindow: i.limits.contextWindow,
      maxOutput: i.limits.maxOutput,
      source: "manual",
      confidence: 2,
      probedAt: Date.now(),
      baseUrlFingerprint: s.baseUrl,
      detail: "手动输入",
    }),
    t === w.activeModelId && (await He()),
    pc(),
    C("模型容量已保存（手动 · 高置信）");
}
async function Sy(t, pid) {
  if (!j() || !t) return;
  const p = (pid && w.providers.find((x) => x.id === pid)) || ae(w),
    m = p.models.find((n) => n.id === t);
  if (!m) return;
  if (
    !confirm(
      `从「${p.name}」移除模型 ${t}？重新拉取模型目录不会再把它加回来，可在本面板「已移除」中恢复。`,
    )
  )
    return;
  const l = __piRemovedList();
  l.some((x) => x.pid === p.id && x.id === t) ||
    l.push({ pid: p.id, prov: p.name, id: t, model: structuredClone(m), at: Date.now() });
  p.models = p.models.filter((n) => n.id !== t);
  await kr(p.id, t), await De(p);
  p.id === w.activeProviderId && w.activeModelId === t && (w.activeModelId = p.models[0]?.id || "");
  await He(), ft();
  C(`已移除 ${t} · 可在「已移除」中恢复`);
}
function ba() {
  Se(
    "选择工作模式",
    "模式同时调整引导提示与可用工具，而不只是一个标签。",
    w.modes
      .map(
        (t) =>
          `<button class="mode-row" data-action="choose-mode" data-id="${I(t.id)}">${S(t.id === "plan" ? "git-branch" : t.id === "writer" ? "book-open" : "terminal")}<span>${I(t.name)}<small>${I(t.prompt)}</small><small class="mono">TOOLS: ${I(t.allowedTools.join(" · ") || "无")}</small></span>${t.id === $().mode ? S("check") : S("arrow-right")}</button>`,
      )
      .join("") +
      '<h3 class="section-title">自定义模式</h3><input id="custom-mode-name" placeholder="模式名称" aria-label="自定义模式名称"><label class="field-label">SYSTEM INSTRUCTIONS</label><textarea id="custom-mode-prompt" rows="3" placeholder="该模式的专属指令" aria-label="模式指令"></textarea><label class="field-label">ALLOWED TOOLS</label><input id="custom-mode-tools" value="read,list,skill" aria-label="模式工具权限"><p class="field-help">逗号分隔：read,write,edit,list,delete,preview,skill,shell,grep,find。留空即无工具。</p><button class="primary-button full" data-action="add-mode">保存模式</button>',
    "modes",
  );
}
function Ze() {
  const t = w.skills.filter((i) => i.enabled).length,
    e = dn,
    n = `
  <div class="github-import">
    <div class="section-toolbar"><span>${t} 项启用 · 共 ${w.skills.length} 项</span><button class="secondary-button" data-action="import-skill">${S("upload")}导入 SKILL.md</button></div>
    <label class="field-label">FROM GITHUB</label>
    <div class="inline-fields">
      <input id="github-repo" placeholder="owner/repo 或 GitHub tree/blob URL" aria-label="GitHub 仓库地址" value="${I(Ls)}">
      <button class="secondary-button" data-action="pull-github-skills">${S("download")}拉取</button>
    </div>
    <div class="github-token-row"><input id="github-token" type="password" autocomplete="off" placeholder="GitHub Token（可选：私有仓库 / 提高 API 限额）" aria-label="GitHub Token" value="${I(Gs)}"></div>
    <p class="field-help">支持 owner/repo、@分支、子目录及 tree/blob/raw URL，也支持 skillkit.io 等技能市场链接（自动映射到 anthropics/skills 官方仓库）；自动发现 SKILL.md 与 *.skill.md。公开仓库无需 Token；读取经同源只读代理，API 限额时自动切换 raw / jsDelivr 免限额通道；技能保存在此浏览器，Token 不会写入备份。</p>
    ${Rt ? `<div class="github-status">${I(Rt)}</div>` : ""}
    ${
      e.length
        ? `<div class="remote-list">
      <div class="section-toolbar"><span>发现 ${e.length} 项 · 已选 <b id="github-selected-count">${_e.size}</b> 项</span><button class="text-button" data-action="clear-github-results">清空结果</button></div>
      ${e.map((i) => `<button class="remote-row ${_e.has(i.source) ? "selected" : ""}" data-action="toggle-remote-skill" data-source="${I(i.source)}" aria-label="选择 ${I(i.name)}"><span class="remote-check">${S("check")}</span><span class="remote-info"><strong>${I(i.name)}</strong><small>${I(i.description)}</small><code>${I(i.source)}</code></span></button>`).join("")}
      <button class="primary-button full" data-action="install-github-skills">安装选中技能</button>
    </div>`
        : ""
    }
  </div>`,
    s = w.skills
      .map(
        (i) =>
          `<div class="skill-card"><div class="skill-card-top">${S("sparkles")}<button class="toggle ${i.enabled ? "on" : ""}" data-action="toggle-skill" data-id="${I(i.id)}" aria-label="启用 ${I(i.name)}"></button></div><h3>${I(i.name)}</h3><p>${I(i.description)}</p><div class="skill-card-footer"><span class="mono">${i.remote ? "GITHUB" : "SKILL.md"}</span><button data-action="use-skill" data-name="${I(i.name)}">使用 ${S("arrow-right")}</button></div><div class="skill-card-actions"><button class="text-button" data-action="view-skill" data-id="${I(i.id)}">查看指令</button>${i.remote ? `<button class="text-button" data-action="update-skill" data-id="${I(i.id)}">${S("refresh-cw")}更新</button><button class="text-button danger" data-action="remove-skill" data-id="${I(i.id)}">移除</button><a class="text-button" href="${I(i.remote.url)}" target="_blank" rel="noopener noreferrer">来源</a>` : ""}</div></div>`,
      )
      .join("");
  Se(
    "Find Skill",
    "技能仅把摘要加入上下文，完整指令按需读取；可直接从 GitHub 仓库安装。",
    `${n}<div class="skill-grid">${s}</div><div class="notice">支持 frontmatter 的 name、description、disable-model-invocation。也可输入 /skill:name 显式使用，或 /template:landing 产品名称 调用模板。</div>`,
    "skills",
    !0,
  );
}
async function Ay() {
  if (((Ls = E("#github-repo").value.trim()), (Gs = E("#github-token").value.trim()), !Ls)) {
    C("请输入 GitHub 仓库地址");
    return;
  }
  (Rt = "正在拉取仓库…"), (dn = []), _e.clear(), Xe === "skills" && Ze();
  try {
    const e = Gg(Ls),
      n = await Jg(e, Gs || void 0);
    (dn = n),
      (_e = new Set(n.map((s) => s.source))),
      (Rt = n.length
        ? `从 ${e.label} 发现 ${n.length} 项技能`
        : e.market
          ? `未在 anthropics/skills 官方仓库找到「${e.market}」对应的技能，请改贴该技能的 GitHub 仓库地址（owner/repo 或 tree/blob/raw URL），或直接用「导入 SKILL.md」`
          : `在 ${e.label} 中未发现 SKILL.md，请确认路径或改用 blob/raw URL`);
  } catch (e) {
    Rt = `拉取失败：${e.message || e}`;
  }
  Xe === "skills" && Ze();
}
async function Iy() {
  if (!j()) return;
  const t = dn.filter((n) => _e.has(n.source));
  if (!t.length) {
    C("请先勾选要安装的技能");
    return;
  }
  const e = [];
  for (const n of t) {
    const s = w.skills.find((i) => i.name === n.name);
    s && (n.skill.id = s.id),
      (w.skills = w.skills.filter((i) => i.name !== n.name)),
      w.skills.push(n.skill),
      await ne(H, {
        path: n.skill.path,
        content: n.content,
        mime: "text/markdown",
        updated: Date.now(),
      }),
      e.push(n.name);
  }
  await pe(),
    U.refresh(),
    await fe(),
    (Rt = `已安装 ${e.length} 项：${e.join("、")}`),
    (dn = []),
    _e.clear(),
    Ze(),
    C(`已安装 ${e.length} 项 GitHub 技能`);
}
async function _y(t) {
  if (!j()) return;
  const e = w.skills.find((s) => s.id === t);
  if (!e?.remote) return;
  const n = E("#github-token")?.value.trim() || Gs;
  try {
    const s = await Yg(e.remote, n || void 0);
    (s.skill.id = e.id),
      (w.skills = w.skills.filter((i) => i.id !== t)),
      w.skills.push(s.skill),
      await ne(H, {
        path: s.skill.path,
        content: s.content,
        mime: "text/markdown",
        updated: Date.now(),
      }),
      e.path && e.path !== s.skill.path && (await Mt(H, e.path)),
      await pe(),
      U.refresh(),
      await fe(),
      Ze(),
      C(`已更新 ${s.name}`);
  } catch (s) {
    C(`更新失败：${s.message || s}`);
  }
}
async function Ey(t) {
  if (!j()) return;
  const e = w.skills.find((n) => n.id === t);
  e?.remote &&
    confirm(`移除技能「${e.name}」？将从本地列表删除，文件也会一并移除。`) &&
    ((w.skills = w.skills.filter((n) => n.id !== t)),
    e.path && (await Mt(H, e.path)),
    await pe(),
    U.refresh(),
    await fe(),
    Ze(),
    C(`已移除 ${e.name}`));
}
function Ms() {
  Se(
    "扩展与模板",
    "浏览器扩展是声明式钩子；不会执行任意 Node / TypeScript 模块。",
    `<div class="section-toolbar"><h3 class="section-title">扩展</h3><button class="secondary-button" data-action="import-extension">${S("upload")}导入声明式 JSON</button></div>${w.extensions.map((t) => `<div class="extension-row"><div>${S("layers")}<span>${I(t.name)}<small>${I(t.kind || "prompt")} · ${t.trusted ? "已信任" : "等待显式信任"}</small></span></div><button class="toggle ${t.enabled ? "on" : ""}" data-action="toggle-extension" data-id="${I(t.id)}" aria-label="启用 ${I(t.name)}"></button></div>`).join("")}<div class="extension-row"><div>${S("layers")}<span>自动压缩上下文<small>compact · ${w.autoCompact ? "已开启" : "已关闭"}</small></span></div><button class="toggle ${w.autoCompact ? "on" : ""}" data-action="auto-compact-ext" aria-label="自动压缩上下文"></button></div><p class="field-help">删除保护从工具声明中移除 delete；精简上下文只变换请求投影，不改原始会话；上下文压缩（compact）默认开启，负责自动压缩长对话，关闭后仍可手动压缩；长程任务启用清单 + 步骤闸门 + 证据化自检（与精简上下文同属上下文预算组，互斥，优先级高者优先）。</p>${(() => { const sup = __piSuppressedExts(); return sup.length ? `<p class="field-help" style="color:#e08b5a">冲突已消解（同时启用时仅高优先级生效）：${sup.map((x) => I(x.name) + " → " + I(x.reason)).join("；")}</p>` : ""; })()}<h3 class="section-title">提示词模板</h3>${w.templates?.map((t) => `<div class="template-row"><code>/template:${I(t.name)}</code><p>${I(t.content)}</p></div>`).join("")}<div class="field-grid"><input id="template-name" placeholder="模板名称，如 review" aria-label="模板名称"><button class="secondary-button" data-action="add-template">保存模板</button></div><textarea id="template-content" rows="3" placeholder="模板正文，{{input}} 代表调用参数" aria-label="模板正文"></textarea><div class="notice">浏览器无法原样加载桌面版的 Jiti/Node 扩展、npm 包或终端 UI。这里保留 trust → prompt/context/before-tool 的安全适配；系统命令需另接执行宿主，本版本不提供。</div>`,
    "extensions",
  );
}
function Cy() {
  const t = $(),
    e = new Set(mt(t).map((n) => n.id));
  Se(
    "会话树",
    "回到早先节点继续，会创建新分支；原始路径不会删除。",
    (() => {
      // v17.1 fix: 历史数据里可能已存在多条重复的 system_checkpoint 节点（旧版本 refresh
      // 反复 append 造成）。这里仅做展示层去重：同一祖先路径只保留最后一个 checkpoint，
      // 不改动会话树数据本身，安全兼容旧数据。
      const __cps = new Set();
      const __chain = mt(t);
      for (const __n of __chain)
        if (__n.type === "system_checkpoint" && __n.meta && __n.meta.checkpoint === !0) __cps.add(__n.id);
      let __keep = null;
      if (__cps.size > 0) { for (const __n of __chain) if (__cps.has(__n.id)) __keep = __n.id; }
      const __shown = t.entries.filter((n) => !(n.type === "system_checkpoint" && n.meta && n.meta.checkpoint === !0) || n.id === __keep);
      const __labels = __piV49Labels(t);
      return `<div class="section-toolbar"><span>${__shown.length} 个节点</span><button class="secondary-button" data-action="fork">${S("git-branch")}派生新会话</button></div><div class="tree-list">${__shown.map((n) => `<button class="tree-node ${e.has(n.id) ? "active" : ""}" data-action="branch" data-id="${I(n.id)}"><span class="tree-dot"></span><code>${I(n.message?.role || n.type)}</code><span>${I(__piV49TreeText(n)).slice(0, 110)}</span>${__labels.get(n.id) ? `<small class="tree-label">${I(__labels.get(n.id))}</small>` : ""}${n.id === t.leafId ? "<small>当前</small>" : ""}</button>`).join("")}</div>`;
    })(),
    "tree",
    !0,
  );
}
async function fe() {
  (Ee = await te($().id)),
    (Yn = await te(H)),
    (is = await Qs($().id)),
    mn(),
    E("#workspace-panel").classList.contains("hidden") || Zt();
}
async function Ji(t = "") {
  if (t && !(await re(ry(), t))) {
    C("文件不存在");
    return;
  }
  (Ee = await te($().id)), (Yn = await te(H));
  const e = Lr();
  (ue =
    t ||
    e.find((n) => n.path.startsWith("/workspace/") && /\.html?$/.test(n.path))?.path ||
    e.find((n) => n.path.startsWith("/workspace/"))?.path ||
    ""),
    (Ct = /\.html?$/.test(ue) ? "preview" : "code"),
    E("#workspace-panel").classList.remove("hidden"),
    Zt(),
    Qn();
}
const gc = { uploaded: "已上传", processing: "处理中", processed: "已提取", failed: "失败" },
  yc = (t) => (t === "image" ? "image" : t === "html" ? "code" : "file-text"),
  Py = (t) => (["docx", "xlsx", "pptx", "image"].includes(t) ? `file-${t}` : "file-text");
function wc() {
  const t = Ee.find((e) => e.path === Hs);
  Pt =
    t && !t.blob
      ? t.content
          .split(
            `
`,
          )
          .map((e) => e.trim())
          .filter(Boolean)
      : [];
}
async function ka(t) {
  Pt.includes(t) ||
    (Pt.push(t),
    await ne($().id, {
      path: Hs,
      content:
        Pt.join(`
`) +
        `
`,
      mime: "text/markdown",
      updated: Date.now(),
    }),
    (Ee = await te($().id)),
    mn()),
    cr();
}
async function bc() {
  const t = Ee.find((n) => n.path === Hs),
    e =
      t && !t.blob
        ? t.content
            .split(
              `
`,
            )
            .map((n) => n.trim())
            .filter(Boolean)
        : [];
  Pt.some((n) => !e.includes(n)) &&
    (await ne($().id, {
      path: Hs,
      content:
        Pt.join(`
`) +
        `
`,
      mime: "text/markdown",
      updated: Date.now(),
    }),
    (Ee = await te($().id)),
    mn());
}
function Ry() {
  const t = Pt.map((e) => Ee.find((n) => n.path === e)).filter(Boolean);
  return t.length
    ? `<div class="resource-strip"><div class="resource-strip-label">${S("layers")}<span>生成的资源 · ${t.length}</span><small>artifacts.md</small></div><div class="resource-cards">${t
        .map((e) => {
          const n = es(e.path, e.mime),
            s = e.blob?.size || new Blob([e.content]).size;
          return `<div class="resource-card" data-action="view-resource" data-path="${I(e.path)}" role="button" tabindex="0" title="查看 ${I(e.path)}">${S(yc(n))}<div class="resource-card-main"><strong>${I(e.path.split("/").pop() || "")}</strong><small>${I(n.toUpperCase())} · ${(s / 1024).toFixed(1)}k</small></div><button class="icon-button small" data-action="download-resource" data-path="${I(e.path)}" aria-label="下载" title="下载">${S("download")}</button></div>`;
        })
        .join("")}</div></div>`
    : "";
}
function Zt() {
  const t = Lr(),
    e = Et === "global",
    n = t.find((a) => a.path === ue),
    s = !!n && /\.html?$/.test(n.path),
    i = e ? "共享资源" : $().title,
    r = e ? [] : t.filter((a) => a.path.startsWith("/artifacts/")),
    o = t.filter((a) => !a.path.startsWith("/artifacts/") || e),
    l = r
      .map((a) => {
        const c = is.find((g) => g.path === a.path),
          d = c?.detected_type || es(a.path, a.mime),
          u = c?.status || "uploaded",
          h = a.blob?.size || new Blob([a.content]).size;
        return `<div class="artifact-card"><div class="artifact-card-top">${S(yc(d))}<strong title="${I(c?.original_name || a.path)}">${I(c?.original_name || a.path.split("/").pop() || "")}</strong><span class="artifact-status ${u}">${gc[u]}</span></div><small class="artifact-card-meta">${I(d.toUpperCase())} · ${(h / 1024).toFixed(1)}k${c?.meta?.source === "library" ? " · 来自 library" : ""}</small><div class="artifact-actions"><button class="icon-button small" data-action="view-artifact" data-path="${I(a.path)}" aria-label="查看" title="查看">${S("search")}</button><button class="icon-button small" data-action="download-artifact" data-path="${I(a.path)}" aria-label="下载" title="下载">${S("download")}</button><button class="icon-button small" data-action="put-library" data-path="${I(a.path)}" aria-label="放入 library" title="放入 library（公用文件夹）">${S("layers")}</button><button class="icon-button small" data-action="delete-artifact" data-path="${I(a.path)}" aria-label="删除" title="删除">${S("trash-2")}</button></div></div>`;
      })
      .join("");
  if (
    ((E("#workspace-panel").innerHTML =
      `<div class="workspace-header"><div>${S("folder")}<span>本地文件</span></div><button class="icon-button" data-action="close-files" aria-label="关闭文件面板">${S("panel-right-close")}</button></div><div class="workspace-scope"><span class="scope-label">${I(i)} · ${t.length} 个文件</span><div class="scope-tabs"><button class="${e ? "" : "active"}" data-action="scope-session">此会话</button><button class="${e ? "active" : ""}" data-action="scope-global">共享资源</button></div></div><div class="file-list">${o.length ? o.map((a) => `<button class="file-row ${a.path === ue ? "active" : ""}" data-action="file-select" data-path="${I(a.path)}">${S(/\.html?$/.test(a.path) ? "code" : "file-text")}<span>${I(a.path)}</span><small>${((a.blob?.size || new Blob([a.content]).size) / 1024).toFixed(1)}k</small></button>`).join("") : t.length ? "" : `<div class="empty-note">${e ? "共享引导与技能文件" : "当前会话还没有文件。发送一个任务，或点击「新建」。"}</div>`}</div>${r.length ? `<div class="artifact-section"><div class="artifact-section-label">${S("layers")}<span>artifacts · ${r.length} 个文件</span><small>查看 / 下载 / 放入 library</small></div><div class="artifact-grid">${l}</div></div>` : ""}<div class="workspace-toolbar"><span class="mono">${I(n?.path.split("/").pop() || "暂无文件")}</span><div>${s ? `<button class="${Ct === "preview" ? "active" : ""}" data-action="preview-tab">预览</button>` : ""}<button class="${Ct === "code" ? "active" : ""}" data-action="code-tab">${n?.blob ? "附件" : "源码"}</button>${/\.py$/.test(n?.path || "") ? `<button class="icon-button small" data-action="run-py-file" aria-label="运行" title="运行">${S("play")}</button>` : ""}<button class="icon-button small" data-action="download-file" aria-label="下载文件">${S("download")}</button></div></div><div id="file-view" class="file-view"></div><div class="file-footer">${e ? '<span class="field-help">共享资源只读；修改时会在当前会话生成副本。library 为公用文件夹，在输入栏「+」中选取。</span>' : `<button class="secondary-button" data-action="upload-file">${S("upload")}导入文件</button><button class="secondary-button" data-action="new-file">${S("plus")}新建</button><button class="icon-button" data-action="delete-file" aria-label="删除所选文件">${S("trash-2")}</button>`}</div>`),
    n)
  )
    if (s && Ct === "preview") {
      const a = document.createElement("iframe");
      (a.id = "artifact-preview"),
        (a.title = "生成产物预览"),
        a.setAttribute("sandbox", "allow-scripts"),
        (a.dataset.piPreview = "1"),
        E("#file-view").append(a),
        window.__piPreviewMount(a, n.content);
    } else
      n.blob
        ? (E("#file-view").innerHTML =
            `<div class="empty-note">二进制文件 · ${I(n.mime)}<br>请下载查看，或让 AI 用 extract 工具提取内容。</div>`)
        : ((E("#file-view").innerHTML =
            `<textarea id="file-editor" spellcheck="false" aria-label="文件内容" ${e ? "readonly" : ""}></textarea>${e ? "" : '<button class="editor-save" data-action="save-file">保存修改</button>'}`),
          (E("#file-editor").value = n.content));
  nt();
}
function ii() {
  (E("#attachments").innerHTML = [
    ...nn.map(() => '<span class="att-chip">已附加图像</span>'),
    ...Be.map(
      (t) =>
        `<span class="att-chip artifact-chip" data-action="remove-task" data-id="${I(t.file_id)}" title="移除（文件保留在 artifacts）">${S("file-text")}<strong>${I(t.original_name)}</strong>${S("x")}</span>`,
    ),
  ].join("")),
    nt();
}
async function kc(t, e = "upload") {
  if (t.size > 20 * 1024 * 1024) {
    C(`${t.name} 超过 20MB 上限`);
    return;
  }
  const n = $().id,
    s = t.name.replace(/[/\\]/g, "_");
  let i = `/artifacts/${s}`,
    r = 1;
  for (; await re(n, i); ) {
    const c = s.lastIndexOf(".");
    (i = c > 0 ? `/artifacts/${s.slice(0, c)}-${r}${s.slice(c)}` : `/artifacts/${s}-${r}`), r++;
  }
  const o = es(t.name, t.type),
    l = ["md", "csv", "json", "html", "text"].includes(o);
  await ne(n, {
    path: i,
    content: l ? await t.text() : "",
    ...(l ? {} : { blob: t }),
    mime: t.type || "application/octet-stream",
    updated: Date.now(),
  });
  const a = {
    file_id: et("file"),
    sessionId: n,
    path: i,
    original_name: t.name,
    size: t.size,
    detected_type: o,
    status: "uploaded",
    meta: e === "library" ? { source: "library" } : {},
    blocks: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  if ((await Ss(a), Be.push(a), o === "image" && t.size < 5 * 1024 * 1024)) {
    const c = await new Promise((d) => {
      const u = new FileReader();
      (u.onload = () => d(String(u.result).split(",")[1])), u.readAsDataURL(t);
    });
    nn.push({ type: "image", data: c, mimeType: t.type || "image/png" });
  }
}
async function $y(t) {
  if (!(!t || !j())) {
    for (const e of Array.from(t)) await kc(e);
    (E("#upload").value = ""),
      ii(),
      await fe(),
      C("已作为 artifacts 附件接入：发送消息时文件任务会一并交给 AI 处理");
  }
}
function Oy() {
  Se(
    "附件",
    "上传本地文件或从 library 公用文件夹选取；接入后生成文件任务，随下一条消息交给 AI 处理。",
    `<div class="attach-menu"><button class="settings-row" data-action="upload-file">${S("upload")}<span>上传本地文件<small>docx / xlsx / pptx / pdf / 图像 / 文本，≤20MB</small></span>${S("arrow-right")}</button><button class="settings-row" data-action="pick-library">${S("layers")}<span>从 library 选取<small>公用文件夹，跨会话共享</small></span>${S("arrow-right")}</button></div>`,
    "attach",
  );
}
async function Ly() {
  const t = (await te(H)).filter((e) => e.path.startsWith("/library/"));
  Se(
    "Library",
    "公用文件夹：所有会话共用。勾选后复制到当前会话 /artifacts 并创建文件任务。",
    t.length
      ? `<div class="library-list">${t.map((e) => `<label class="library-row"><input type="checkbox" value="${I(e.path)}"><span>${S("file-text")}<code>${I(e.path)}</code><small>${((e.blob?.size || new Blob([e.content]).size) / 1024).toFixed(1)}k</small></span></label>`).join("")}</div><button class="primary-button full" data-action="attach-library">附入选中文件</button>`
      : '<div class="empty-note">library 还是空的。在会话文件面板的 artifacts 卡片上点「放入 library」即可共享文件。</div>',
    "library",
  ),
    nt();
}
async function My() {
  if (!j()) return;
  const t = Array.from(document.querySelectorAll(".library-row input:checked")).map((e) => e.value);
  if (!t.length) {
    C("请先勾选文件");
    return;
  }
  for (const e of t) {
    const n = await re(H, e);
    if (!n) continue;
    const s = e.split("/").pop() || "file",
      i = n.blob || new Blob([n.content], { type: n.mime || "text/plain" });
    await kc(new File([i], s, { type: n.mime || "application/octet-stream" }), "library");
  }
  Re(), ii(), await fe(), C(`已附入 ${t.length} 个 library 文件`);
}
async function xa(t) {
  const e = await re($().id, t);
  if (!e) {
    C("文件不存在");
    return;
  }
  const n = is.find((r) => r.path === t),
    s = n?.detected_type || es(t, e.mime);
  let i;
  if (e.blob && s === "image")
    (Dn = URL.createObjectURL(e.blob)),
      (i = `<div class="artifact-view-image"><img src="${Dn}" alt="${I(n?.original_name || t)}"></div>`);
  else if (!e.blob && s === "html")
    i = `<iframe class="artifact-view-frame" sandbox="allow-scripts" data-pi-preview="1" src="/preview"></iframe>`;
  else if (!e.blob)
    i = `<pre class="artifact-view-pre">${I(e.content.slice(0, 5e4))}${
      e.content.length > 5e4
        ? `
…(已截断)`
        : ""
    }</pre>`;
  else if (n?.blocks?.length) {
    const r = n.blocks.map((o) => o.text).join(`

`);
    i = `<pre class="artifact-view-pre">${I(r.slice(0, 5e4))}${
      r.length > 5e4
        ? `
…(已截断)`
        : ""
    }</pre>`;
  } else
    i = `<div class="empty-note">二进制文件（${I(s)}）· ${I(e.mime)} · ${(e.blob ? e.blob.size : 0) / 1024 > 1024 ? (e.blob.size / 1048576).toFixed(1) + "MB" : ((e.blob?.size || 0) / 1024).toFixed(1) + "k"}<br>${s === "pdf" ? "PDF 暂不支持自动提取，请下载查看。" : "发送消息让 AI 用 extract 工具提取内容。"}</div>`;
  Se(
    n?.original_name || t.split("/").pop() || "文件",
    `${t} · ${s} · ${n ? `状态：${gc[n.status]}` : "会话文件"}`,
    i,
    "artifact-view",
    !0,
  );
  if (!e.blob && s === "html") {
    const f = E(".artifact-view-frame[data-pi-preview]");
    f && window.__piPreviewMount(f, e.content);
  }
}
async function Ny(t) {
  const e = await re($().id, t);
  if (!e) {
    C("文件不存在");
    return;
  }
  const n = t.split("/").pop();
  let s = `/library/${n}`,
    i = 1;
  for (; await re(H, s); ) {
    const r = n.lastIndexOf(".");
    (s = r > 0 ? `/library/${n.slice(0, r)}-${i}${n.slice(r)}` : `/library/${n}-${i}`), i++;
  }
  await ne(H, { ...e, path: s, updated: Date.now() }),
    await fe(),
    C(`已放入 library（公用文件夹）：${s}`);
}
// p 脚本运行：复用 Pyodide 沙箱执行器，输出就地显示，只有一个图标、没有长文案
async function __piRunCode(kind, btn) {
  var code = "";
  if (kind === "run-py") {
    var pre = btn.closest("pre"),
      c = pre && pre.querySelector("code");
    code = c ? c.textContent : "";
  } else {
    // 文件视图：直接读正在编辑的源码（含未保存修改），不依赖模块内部状态
    var ed = document.querySelector("#file-editor");
    code = ed ? ed.value : "";
    if (!code) {
      var f = Lr().find(function (s) {
        return s.path === ue;
      });
      code = f && !f.blob ? f.content : "";
    }
  }
  if (!code.trim()) return C("没有可运行的代码");
  if (btn.disabled) return;
  btn.disabled = true;
  btn.classList.add("running", "is-loading");
  __piRunPending(btn, kind);
  try {
    // ry() 返回当前文件作用域的 store key（会话 id 或 __global__）。
    // 原来写的 n() 是 ig(t) 闭包内的局部变量、t() 是其参数，顶层补丁里都没有绑定，
    // 一点击就抛 "n is not defined"。这里改用顶层可用的 ry()，并做降级兜底。
    var key;
    try {
      key = ry();
    } catch (e0) {
      key = "__global__";
    }
    var files = [];
    try {
      files = await og(key);
    } catch (e1) {}
    var res = await ng({ language: "python", code: code, timeoutMs: 90000, files: files });
    var txt = (res.logs || []).map(String).slice(-60).join("\n");
    if (res.error) txt += (txt ? "\n" : "") + "错误：" + res.error;
    for (var i = 0; i < (res.files || []).length; i++) {
      var f2 = res.files[i],
        pth = f2.path.startsWith("/") ? f2.path : Bo("/workspace", f2.path);
      try {
        await ne(key, { path: pth, content: f2.content, updated: Date.now(), mime: "text/plain" });
        // fe() 刷新会话文件列表与文件面板，等价于原来 t().onFileChange()
        try {
          await fe();
        } catch (e3) {}
      } catch (e2) {}
    }
    __piRunOutput(btn, kind, txt || "完成（无输出）");
  } catch (err) {
    __piRunOutput(btn, kind, "运行失败：" + String((err && err.message) || err));
  } finally {
    btn.disabled = false;
    btn.classList.remove("running", "is-loading");
  }
}
// v15：Pyodide 首次加载（WASM 回源 + 编译）可能耗时较久，运行期间先显示加载圈，
// 避免用户以为页面卡住；结果返回后再由 __piRunOutput 清掉占位。
function __piRunPending(btn, kind) {
  var host = kind === "run-py" ? btn.closest("pre") : document.querySelector("#file-view");
  if (!host) return;
  var out = host.nextElementSibling;
  if (!out || !out.classList.contains("pi-run-output")) {
    out = document.createElement("pre");
    out.className = "pi-run-output";
    host.insertAdjacentElement("afterend", out);
  }
  out.classList.add("is-loading");
  out.innerHTML = '<span class="pi-run-spinner" aria-hidden="true"></span><span>正在加载 Python 运行时并执行…</span>';
}
function __piRunOutput(btn, kind, text) {
  var host = kind === "run-py" ? btn.closest("pre") : document.querySelector("#file-view");
  if (!host) return C(String(text).slice(0, 200));
  var out = host.nextElementSibling;
  if (!out || !out.classList.contains("pi-run-output")) {
    out = document.createElement("pre");
    out.className = "pi-run-output";
    host.insertAdjacentElement("afterend", out);
  }
  out.classList.remove("is-loading");
  out.textContent = text;
}
async function Dy(t, e) {
  try {
    if (t === "toggle-manual-box") {
      const box = E("#manual-model-box");
      return __piShowManualBox(!!box && box.classList.contains("is-collapsed"));
    }
    if (t === "toggle-removed-models") {
      const bar = E("#removed-models-bar");
      return bar && ((bar.dataset.open = bar.dataset.open === "1" ? "0" : "1"), __piRenderRemovedBar());
    }
    if (t === "restore-model") return await __piRestoreModel(e.dataset.provider, e.dataset.model);
    if (t === "focus-manual-model" || t === "add-manual-model") __piShowManualBox(!0);
    if (t === "run-py" || t === "run-py-file") return await __piRunCode(t, e);
    if (t === "send") return await dc();
    if (t === "avatar") return __avp();
    if (t === "avatar-letter" || t === "avatar-color")
      return __avset(
        t === "avatar-letter" ? "letter" : "color",
        t === "avatar-letter" ? e.dataset.letter : e.dataset.color,
      );
    if (
      (t === "drawer" &&
        (E("#sidebar").classList.add("open"), E("#scrim").classList.add("visible")),
      t === "close-drawer" && Qn(),
      t === "home" && Qn(),
      t === "close-modal" && Re(),
      t === "new")
    )
      return await uc();
    if (t === "session") return await Jn(e.dataset.id);
    if (t === "run-bg") {
      if (!window.__piMulti) return C("并发运行器未就绪");
      const sid = e.dataset.id || w.activeSessionId;
      const res = await window.__piMulti.run(sid, E("#prompt") ? E("#prompt").value : "");
      if (res.ok) { if (E("#prompt")) E("#prompt").value = ""; C("已在后台启动会话任务"); }
      else C("后台启动失败：" + res.reason + (res.error ? " · " + res.error : ""));
      return res;
    }
    if (t === "stop-bg") {
      const sid = e.dataset.id || w.activeSessionId;
      return C(window.__piMulti && window.__piMulti.stop(sid) ? "已请求停止后台任务" : "该会话无后台任务");
    }
    if (
      (t === "theme" &&
        ((w.theme = w.theme === "dark" ? "light" : "dark"),
        (document.documentElement.dataset.theme = w.theme),
        await pe(),
        Xe === "settings" && !document.querySelector("#api-form") && Te("general")),
      t === "suggest" && ((E("#prompt").value = e.dataset.text), E("#prompt").focus()),
      (t === "settings" || t === "settings-api") && Te("api"),
      t === "settings-general" && Te("general"),
      t === "save-prefs" && (await by()),
      t === "add-provider" && wa(),
      t === "preset-provider" && __pp(e.dataset.preset),
      t === "edit-provider" && wa(e.dataset.id),
      t === "save-provider" && (await gy()),
      t === "delete-provider" && (await yy(e.dataset.id)),
      t === "use-provider" && (await wy(e.dataset.id)),
      t === "reveal-key")
    ) {
      const n = E('[name="apiKey"]');
      (n.type = n.type === "password" ? "text" : "password"),
        (e.textContent = n.type === "password" ? "显示" : "隐藏");
    }
    if (
      (t === "more-sessions" && ((__sessLimit += 20), mn()),
      t === "models" && (await pc()),
      t === "reload-models" && (await hc()),
      t === "choose-model" && (await fc(e.dataset.model, e.dataset.provider)),
      t === "add-manual-model" &&
        (await __addManualModel(
          e.dataset.model || E("#manual-model-input")?.value || "",
          E("#manual-model-provider")?.value || "",
          e,
        )),
      t === "focus-manual-model" &&
        (E("#manual-model-input")?.focus(),
        E("#manual-model-input")?.scrollIntoView({ block: "nearest" }),
        C("已定位到手动输入框")),
      t === "pull-prov" && (await __pullProv(e.dataset.provider)),
      t === "use-model" && (await ky()),
      t === "ping" && (await mc()),
      t === "probe-capacity" && (await xy(e.dataset.model)),
      t === "edit-model" && vy(e.dataset.model),
      t === "save-model" && (await Ty(e.dataset.model)),
      t === "remove-model" && (await Sy(e.dataset.model, e.dataset.provider)),
      t === "modes" && ba(),
      t === "add-mode" && j())
    ) {
      const n = E("#custom-mode-name").value.trim(),
        s = E("#custom-mode-prompt").value.trim(),
        i = E("#custom-mode-tools")
          .value.split(",")
          .map((r) => r.trim())
          .filter((r) =>
            [
              "read",
              "write",
              "edit",
              "list",
              "delete",
              "preview",
              "skill",
              "shell",
              "grep",
              "find",
              "extract",
              "crawl",
              "deploy",
              "extension",
            ].includes(r),
          );
      if (!n || !s) {
        C("请输入模式名称和指令");
        return;
      }
      w.modes.push({ id: et("mode"), name: n.slice(0, 50), prompt: s, allowedTools: i }),
        await pe(),
        ba();
    }
    if (
      (t === "choose-mode" && j() && (($().mode = e.dataset.id), U.refresh(), await un(), Re()),
      t === "skills" && Ze(),
      t === "pull-github-skills")
    )
      return await Ay();
    if (t === "toggle-remote-skill") {
      const n = e.dataset.source;
      _e.has(n) ? _e.delete(n) : _e.add(n), e.classList.toggle("selected", _e.has(n));
      const s = E("#github-selected-count");
      s && (s.textContent = String(_e.size));
      return;
    }
    if (t === "install-github-skills") return await Iy();
    if (t === "clear-github-results") {
      (dn = []), _e.clear(), (Rt = ""), Ze();
      return;
    }
    if (t === "update-skill") return await _y(e.dataset.id);
    if (t === "remove-skill") return await Ey(e.dataset.id);
    if (t === "toggle-skill" && j()) {
      const n = w.skills.find((s) => s.id === e.dataset.id);
      (n.enabled = !n.enabled), U.refresh(), await pe(), Ze();
    }
    if (
      (t === "use-skill" &&
        ((E("#prompt").value = `/skill:${e.dataset.name} `), Re(), E("#prompt").focus()),
      t === "view-skill")
    ) {
      const n = w.skills.find((s) => s.id === e.dataset.id);
      Se(n.name, n.description, `<div class="prose">${cc(n.content)}</div>`, "skill-detail");
    }
    if (
      (t === "import-skill" && j() && E("#skill-upload").click(),
      t === "extensions" && Ms(),
      t === "import-extension" && j() && E("#extension-upload").click(),
      t === "restore-backup" && j() && E("#backup-upload").click(),
      t === "toggle-extension" && j())
    ) {
      const n = w.extensions.find((s) => s.id === e.dataset.id);
      if (!n.trusted && !confirm(`信任「${n.name}」？它可以改变模型提示或请求上下文。`)) return;
      (n.trusted = !0), (n.enabled = !n.enabled), __piSyncLongTask(n), U.refresh(), await pe(), Ms();
    }
    if (t === "add-template" && j()) {
      const n = E("#template-name").value.trim(),
        s = E("#template-content").value;
      if (!/^[a-z0-9_-]+$/.test(n) || !s) {
        C("请输入有效名称和模板正文");
        return;
      }
      (w.templates = w.templates.filter((i) => i.name !== n)),
        w.templates.push({ id: et("tpl"), name: n, content: s }),
        await pe(),
        Ms();
    }
    if (t === "stop") {
      const __v27ActiveBg = window.__piMultiUIV27 && window.__piMulti &&
        window.__piMulti.status().active.find((x) => x.busy && x.sessionId === w.activeSessionId);
      const n = __v27ActiveBg
        ? (window.__piMulti.stop(w.activeSessionId), { steering: [], followUp: [] })
        : U.abort(),
        s = [...n.steering, ...n.followUp];
      s.length &&
        (U.clearQueues(),
        (E("#prompt").value = s.join(`
`))),
        C("正在停止；未消费的队列已返回输入框。");
    }
    if (t === "clear-queue") {
      const n = U.clearQueues();
      E("#prompt").value = [...n.steering, ...n.followUp].join(`
`);
    }
    if (
      (t === "auto-compact" && j() && ((w.autoCompact = !w.autoCompact), await pe(), Te("general")),
      t === "auto-compact-ext" && j() && ((w.autoCompact = !w.autoCompact), await pe(), Ms()),
      t === "compact" && j() && (Re(), await U.compactNow(), le()),
      t === "tree" && Cy(),
      t === "branch" && j())
    ) {
      const n = $().entries.find((i) => i.id === e.dataset.id),
        __v49u = n && (n.message?.role === "user" || n.type === "custom_message"),
        s = __v49u ? n.parentId : n && n.id,
        __v49ok =
          n &&
          (s === null
            ? ((($()).leafId = null), ($()).updated = Date.now(), !0)
            : $r($(), s));
      __v49ok &&
        (U.restore(),
        __v49u && (E("#prompt").value = __piV49UserText(n)),
        await un(),
        Re(),
        le());
    }
    if (
      (t === "copy-msg" && dy(e.dataset.id),
      t === "show-error" && uy(e.dataset.id),
      t === "copy-error")
    ) {
      const n = document.querySelector("#error-detail-pre")?.textContent || "";
      navigator.clipboard.writeText(n).then(
        () => C("已复制到剪贴板"),
        () => C("复制失败"),
      );
    }
    if (t === "edit-msg") return await py(e.dataset.id);
    if (t === "roll-msg") return await hy(e.dataset.id);
    if (t === "delete-msg") return await fy(e.dataset.id);
    if (t === "fork-msg" && j())
      return await __piV49ForkById(String(e.dataset.id || ""));
    if (t === "fork" && j()) {
      const n = $().id,
        s = Wm($());
      w.sessions.unshift(s), await pt(s);
      const i = await Ep(n, s.id);
      await Jn(s.id), Re(), C(`已派生新会话，复制 ${i} 个文件`);
    }
    if (
      (t === "export-session" && Vt($().title + ".jsonl", Hm($()), "application/x-ndjson"),
      t === "export-pi-session" && Vt($().title + ".pi.jsonl", Gm($()), "application/x-ndjson"),
      t === "export-logs" &&
        (function () {
          const l = self.__piLog && self.__piLog.exportLogs ? self.__piLog.exportLogs() : "";
          Vt("one-agent-logs.jsonl", l || "# 暂无本地日志事件\n", "application/x-ndjson");
          C("已导出本地日志");
        })(),
      t === "import-session" && j() && E("#session-upload").click(),
      t === "delete-session" &&
        j() &&
        confirm("删除当前会话？该会话的文件也会一并删除，共享资源保留。") &&
        (await lc($().id), Re(), C("会话及其文件已删除")),
      t === "backup")
    ) {
      const n = await Ip(),
        s = structuredClone(w);
      s.config.apiKey = "";
      const i = await Promise.all(
        n.map(async (r) => ({
          ...r,
          blob: void 0,
          ...(r.blob ? { binary: Array.from(new Uint8Array(await r.blob.arrayBuffer())) } : {}),
        })),
      );
      Vt(
        "workspace-backup.json",
        JSON.stringify({ version: 2, data: s, files: i }, null, 2),
        "application/json",
      ),
        C("已导出数据备份（含会话文件归属），密钥已排除");
    }
    if (t === "persist-storage") {
      const n = await navigator.storage?.persist?.(),
        s = await navigator.storage?.estimate?.();
      C(
        `${n ? "已授予" : "浏览器未授予"}持久存储；使用 ${(Number(s?.usage || 0) / 1048576).toFixed(1)}MB / ${(Number(s?.quota || 0) / 1073741824).toFixed(1)}GB`,
      );
    }
    if (
      (t === "files" && (await Ji()),
      t === "open-file" && (await Ji(e.dataset.path)),
      t === "close-files" && E("#workspace-panel").classList.add("hidden"),
      (t === "scope-session" || t === "scope-global") &&
        ((Et = t === "scope-session" ? "session" : "global"), (ue = ""), Zt()),
      t === "file-select" &&
        ((ue = e.dataset.path), (Ct = /\.html?$/.test(ue) ? "preview" : "code"), Zt()),
      t === "preview-tab" && ((Ct = "preview"), Zt()),
      t === "code-tab" && ((Ct = "code"), Zt()),
      t === "download-file")
    ) {
      const n = Lr().find((s) => s.path === ue);
      n && Vt(n.path.split("/").pop(), n.blob || n.content, n.mime);
    }
    if (t === "save-file" && j()) {
      if (Et === "global") {
        C("共享资源只读");
        return;
      }
      const n = Ee.find((s) => s.path === ue);
      await ne($().id, { ...n, content: E("#file-editor").value, updated: Date.now() }),
        await fe(),
        (tn = await Vn($().workspace, $().id)),
        U.refresh(),
        C("文件已保存");
    }
    if (
      (t === "attach" && j() && Oy(),
      t === "upload-file" && j() && (Re(), E("#upload").click()),
      t === "pick-library")
    )
      return await Ly();
    if (t === "attach-library") return await My();
    if (
      (t === "remove-task" && ((Be = Be.filter((n) => n.file_id !== e.dataset.id)), ii()),
      t === "view-artifact")
    )
      return await xa(e.dataset.path);
    if (t === "view-resource") return await xa(e.dataset.path);
    if (t === "download-resource") {
      const n = await re($().id, e.dataset.path);
      n && Vt(n.path.split("/").pop(), n.blob || n.content, n.mime);
    }
    if (t === "download-artifact") {
      const n = await re($().id, e.dataset.path);
      n && Vt(n.path.split("/").pop(), n.blob || n.content, n.mime);
    }
    if (t === "put-library") return await Ny(e.dataset.path);
    if (t === "delete-artifact") {
      const n = e.dataset.path;
      if (confirm(`删除 ${n}？`)) {
        await Mt($().id, n);
        const s = is.find((i) => i.path === n);
        s && (await Ja(s.file_id)), (Be = Be.filter((i) => i.path !== n)), await fe();
      }
    }
    if (t === "new-file" && j()) {
      const n = prompt("输入相对当前会话工作区的文件名", "notes.md");
      if (n && !n.includes("..") && !n.startsWith("/")) {
        const s = $().workspace + "/" + n;
        if (await re($().id, s)) {
          C("文件已存在");
          return;
        }
        await ne($().id, { path: s, content: "", mime: "text/plain", updated: Date.now() }),
          await fe(),
          await Ji(s);
      }
    }
    t === "delete-file" &&
      j() &&
      Et === "session" &&
      confirm("删除 " + ue + "？") &&
      (await Mt($().id, ue), (ue = ""), await fe());
  } catch (n) {
    C(n.message || String(n));
  }
}
Promise.race([
  ly(),
  new Promise((_, r) =>
    setTimeout(
      () => r(new Error("启动超时：本地数据读取超过 20 秒，可能是存储被其他标签页占用")),
      2e4,
    ),
  ),
]).catch((t) => {
  try {
    document.getElementById("boot")?.remove();
  } catch (e) {}
  const a = document.querySelector("#app");
  a.innerHTML = "";
  const d = document.createElement("div");
  d.style.cssText =
    "max-width:520px;margin:18vh auto;padding:24px;font:14px/1.7 system-ui,-apple-system,'PingFang SC',sans-serif;color:#ddd;background:#141414;border:1px solid #2b2b2b;border-radius:12px";
  const h = document.createElement("div");
  h.style.cssText = "font-size:15px;font-weight:600;margin-bottom:8px;color:#ff8a8a";
  h.textContent = "启动失败";
  const m = document.createElement("div");
  m.style.cssText = "color:#9a9a9a;margin-bottom:14px;word-break:break-word";
  m.textContent = String((t && t.message) || t);
  const b1 = document.createElement("button");
  b1.textContent = "重试";
  b1.style.cssText =
    "margin-right:8px;padding:8px 14px;border-radius:8px;border:1px solid #333;background:#1e1e1e;color:#eee;cursor:pointer";
  b1.onclick = () => location.reload();
  const b2 = document.createElement("button");
  b2.textContent = "清除本地数据并重试";
  b2.style.cssText =
    "padding:8px 14px;border-radius:8px;border:1px solid #4a2a2a;background:#2a1717;color:#ffb3b3;cursor:pointer";
  b2.onclick = () => {
    indexedDB.deleteDatabase("pi-browser-agent"), location.reload();
  };
  d.append(h, m, b1, b2), a.append(d);
});

setInterval(() => {
  try {
    const el = document.querySelector(".thinking label");
    if (!el) return;
    const b = window.__piRx || 0;
    const z =
      b > 0
        ? b >= 1048576
          ? `${(b / 1048576).toFixed(1)} MB`
          : `${Math.max(1, Math.round(b / 1024))} KB`
        : "";
    el.textContent = "正在思考或执行工具" + (z ? ` \u00b7 已接收 ${z}` : "");
  } catch (e) {}
}, 500);

// ===== v27 前台多会话 UI 标记（pi-multisession-ui）=====
;(function(){ try { window.__piMultiUIV27 = !0; } catch(e){} })();

// ===== v23 多会话并发运行器注册表（pi-multisession · 顶层）=====
;(function () {
  "use strict";
  const MAX = 8;
  // __piRunnerRegistry: sessionId -> { runner, host, busy }
  const REG = new Map();
  const sessionById = (id) => w.sessions.find((s) => s.id === id);
  // 可注入的 runner 构造器：生产默认为 qg；回测可替换为轻量 fake 以隔离测试编排逻辑。
  let RunnerCtor = (typeof qg !== "undefined") ? qg : null;

  function makeBgHost(session) {
    return {
      getConfig: () => w.config,
      getSession: () => session,
      getMode: ac,
      getSkills: () => w.skills,
      getExtensions: () => w.extensions,
      getAgentsMd: () => tn,
      isAutoCompact: () => w.autoCompact && __piCompactExtEnabled(),
      onSave: () => pt(session),
      onError: (m) => C("[后台 " + (session.title || session.id) + "] " + m),
      onPreview: () => {},
      onFileChange: () => {},
      onCompact: () => {},
      onQueuesChange: () => {},
      onCompactionState: () => {},
      onEvent: (e) => {
        const sid = session.id;
        const badge = E('.session-run-badge[data-id="' + sid + '"]');
        const setBadge = (txt, cls) => {
          if (badge) { badge.textContent = txt; badge.dataset.state = cls || ""; }
        };
        if (e.type === "message_update") setBadge("●", "running");
        if (e.type === "tool_execution_start") setBadge("◐", "running");
        if (e.type === "agent_end" || e.type === "message_end") {
          const last = session.entries[session.entries.length - 1];
          setBadge(last && last.message && last.message.errorMessage ? "!" : "✓", "done");
          if (sid === w.activeSessionId && typeof le === "function") le();
        }
        // v27: 活动会话的流式事件同步写入前台单槽（与前台宿主 onEvent 同款）
        if (sid === w.activeSessionId) {
          try {
            if (e.type === "message_update") { Me = e.message; __patchStream(); }
            else if (e.type === "message_end" || e.type === "agent_end") {
              __tyFlush(); window.__streamLive = !1; Me = null;
              if (typeof le === "function") le();
            } else if (e.type === "tool_execution_start" || e.type === "tool_execution_end") {
              if (typeof cr === "function") cr();
            }
          } catch (__v27e) { try { console.warn && console.warn("[v27 渲染路由]", __v27e); } catch (_) {} }
        }
      },
    };
  }

  function getRunner(session) {
    let ent = REG.get(session.id);
    if (!ent) {
      const host = makeBgHost(session);
      const Ctor = RunnerCtor;
      if (!Ctor) throw new Error("runner 构造器不可用");
      const runner = new Ctor(host);
      ent = { runner, host, busy: false };
      REG.set(session.id, ent);
    }
    return ent;
  }

  async function run(sessionId, text, images) {
    const session = sessionById(sessionId);
    if (!session) return { ok: false, reason: "no-session", sessionId };
    if (!REG.has(sessionId) && REG.size >= MAX) return { ok: false, reason: "limit", sessionId };
    let ent;
    try { ent = getRunner(session); }
    catch (err) { return { ok: false, reason: "init-error", sessionId, error: String(err && err.message || err) }; }
    if (ent.busy || ent.runner.isBusy) return { ok: false, reason: "busy", sessionId };
    ent.busy = true;
    const badge = E('.session-run-badge[data-id="' + sessionId + '"]');
    if (badge) { badge.textContent = "◐"; badge.dataset.state = "running"; }
    try {
      await ent.runner.send(String(text == null ? "" : text), images);
      return { ok: true, sessionId };
    } catch (err) {
      return { ok: false, reason: String(err && err.name === "AbortError" ? "aborted" : "error"),
               sessionId, error: String(err && err.message || err) };
    } finally {
      ent.busy = false;
      if (badge && badge.dataset.state === "running") { badge.textContent = "✓"; badge.dataset.state = "done"; }
    }
  }

  function stop(sessionId) {
    const ent = REG.get(sessionId);
    if (!ent) return false;
    ent.runner.abort();
    ent.busy = false;
    return true;
  }

  function status() {
    return { max: MAX, active: Array.from(REG.entries()).map(function (kv) {
      const e = kv[1];
      return { sessionId: kv[0], busy: !!(e.busy || e.runner.isBusy) };
    }) };
  }

  async function orchestrate(steps) {
    const list = Array.isArray(steps) ? steps : [];
    return Promise.all(list.map(function (s) { return run(s.sessionId, s.text, s.images); }));
  }

  const sharedLimiter = typeof Ne !== "undefined" ? Ne : null;

  window.__piMulti = {
    run: run,
    stop: stop,
    status: status,
    which: (id) => REG.has(id),
    orchestrate: orchestrate,
    registry: REG,
    max: MAX,
    sharedLimiter: sharedLimiter,
    _makeBgHost: makeBgHost,
    _getRunner: getRunner,
    _setRunnerCtor: (c) => { RunnerCtor = c; },
    // v27: 前台发送入口——按当前活动会话分派到注册表 runner
    sendFg: async function (text, images) {
      const sid = w.activeSessionId;
      return await run(sid, text, images);
    },
    __v27: !0,
  };
})();

// ===== v26 subagent 任务注册表（pi-subagent · 顶层）=====
;(function () {
  "use strict";
  const MAX = 4;
  // __piSubTaskRegistry: id -> task entry
  const REG = new Map();
  const SCOPE = new Set(); // 深度令牌栈：仅子代理自身调用链内为非空
  let seq = 0;
  const W = (typeof window !== "undefined") ? window : {};
  const now = () => Date.now();

  // 可注入执行器：生产默认 v6 __piSubRun；回测可替换为轻量 fake 隔离测试编排逻辑。
  const defaultExecutor = (W.__piSubRuntime && W.__piSubRuntime.run) || null;
  let Executor = defaultExecutor;

  const nextId = () => "sub-" + (++seq);

  const activeCount = () => {
    let n = 0;
    REG.forEach((e) => { if (e.status === "running") n += 1; });
    return n;
  };

  function brief(e) {
    return {
      id: e.id,
      task: String(e.task || "").slice(0, 120),
      status: e.status,
      elapsedMs: e.endedAt ? e.endedAt - e.startedAt : now() - e.startedAt,
      aborted: !!(e.controller && e.controller.signal && e.controller.signal.aborted),
      updates: e.updates.length,
    };
  }

  // 深度令牌：进入子任务前把全局 depth 清零给执行器一个干净视图，
  // 避免 v6 的全局 __piSubDepth 在并行时被彼此误判为递归（P1 竞态修复）。
  function pushScope(token) {
    SCOPE.add(token);
    W.__piSubDepth = 0;
  }
  function popScope(token) {
    SCOPE.delete(token);
    W.__piSubDepth = SCOPE.size ? 1 : 0;
  }

  async function run(args, opts) {
    const o = opts || {};
    const task = String((args && (args.task != null ? args.task : args.text)) || "");
    if (!task.trim()) return { ok: false, reason: "empty_task", status: "rejected" };
    if (activeCount() >= MAX) return { ok: false, reason: "limit", status: "rejected", max: MAX };

    const id = o.id || nextId();
    const controller = (o.signal && o.signal.addEventListener)
      ? null
      : (typeof AbortController !== "undefined" ? new AbortController() : { signal: { aborted: false }, abort() {} });
    const signal = (o.signal && o.signal.addEventListener) ? o.signal : controller.signal;
    const ent = {
      id, task, status: "running", startedAt: now(), endedAt: 0,
      result: null, error: "", controller, signal, updates: [], token: id + ":" + seq,
    };
    REG.set(id, ent);

    const onUpdate = (u) => {
      if (ent.updates.length < 50) {
        try { ent.updates.push({ at: now() - ent.startedAt, text: String((u && u.content && u.content[0] && u.content[0].text) || (u && u.text) || "").slice(0, 200) }); }
        catch (e) {}
      }
      if (typeof o.onUpdate === "function") { try { o.onUpdate(u); } catch (e) {} }
    };

    pushScope(ent.token);
    try {
      if (!Executor) throw new Error("执行器不可用");
      const host = o.host || (W.__piSubHost && W.__piSubHost.host) || null;
      const toolCtx = o.toolCtx || (W.__piSubHost && W.__piSubHost.toolCtx) || null;
      const result = await Executor(Object.assign({}, args, { task }), host, toolCtx, signal, onUpdate);
      ent.result = result;
      ent.status = (signal && signal.aborted) ? "aborted" : "done";
      return { ok: true, id, status: ent.status, result, elapsedMs: now() - ent.startedAt };
    } catch (err) {
      ent.error = String((err && err.message) || err);
      ent.status = (signal && signal.aborted) ? "aborted" : "error";
      return {
        ok: false, id, status: ent.status, reason: ent.status, error: ent.error,
        result: (err && err.result) || null, elapsedMs: now() - ent.startedAt,
      };
    } finally {
      ent.endedAt = now();
      popScope(ent.token);
    }
  }

  async function runMany(tasks, opts) {
    const list = Array.isArray(tasks) ? tasks : [];
    return Promise.all(list.map((t) => run(t, opts)));
  }

  function status() {
    const arr = [];
    REG.forEach((e) => arr.push(brief(e)));
    return { max: MAX, activeCount: activeCount(), tasks: arr };
  }

  function get(id) {
    const e = REG.get(id);
    if (!e) return null;
    const b = brief(e);
    b.result = e.result;
    b.error = e.error;
    b.updates = e.updates.slice();
    return b;
  }

  function cancel(id) {
    const e = REG.get(id);
    if (!e || e.status !== "running") return false;
    if (e.controller && typeof e.controller.abort === "function") e.controller.abort();
    e.status = "aborted";
    e.endedAt = now();
    return true;
  }

  function clear() {
    REG.clear();
    SCOPE.clear();
    W.__piSubDepth = 0;
    seq = 0;
  }

  window.__piSub = {
    run: run,
    runMany: runMany,
    status: status,
    get: get,
    cancel: cancel,
    clear: clear,
    registry: REG,
    max: MAX,
    executor: () => Executor,
    defaultExecutor: defaultExecutor,
    _setExecutor: (fn) => { Executor = fn; },
  };
})();

/* __piStreamIdleV32: stream body idle watchdog (ha emitError + Eg re-arm) */

// MARK __piSessionAccountingV42

// MARK __piCompactionV43


// ===== v45 · 工具输出预算（头尾保真投影） =====
// 四处工具结果投影原本都是 head-only（slice(0, max)），而失败/报错几乎都在尾部。
// 统一成「开头 60% + 可数省略标记 + 结尾 40%」，总长仍 ≤ 预算，未超限时逐字节不变。
function __piToolBudgetV45HeadBoundary(s, i) {
  if (i <= 0) return 0;
  if (i >= s.length) return s.length;
  const c = s.charCodeAt(i - 1);
  return c >= 0xd800 && c <= 0xdbff ? i - 1 : i; // 不把代理对劈成两半
}
function __piToolBudgetV45TailBoundary(s, i) {
  if (i <= 0) return 0;
  if (i >= s.length) return s.length;
  const c = s.charCodeAt(i);
  return c >= 0xdc00 && c <= 0xdfff ? i + 1 : i;
}
// 头部切点：优先落在换行之后（±200 字符内），避免把一行日志/一行代码劈成两半。
function __piToolBudgetV45HeadCut(s, n) {
  const at = __piToolBudgetV45HeadBoundary(s, n);
  const nl = s.lastIndexOf("\n", Math.max(0, at - 1));
  return nl >= 0 && at - nl <= 200 ? nl + 1 : at;
}
// 尾部切点：优先从整行开始（其后 200 字符内找换行）。
function __piToolBudgetV45TailCut(s, n) {
  const at = __piToolBudgetV45TailBoundary(s, Math.max(0, s.length - n));
  const nl = s.indexOf("\n", at);
  return nl >= 0 && nl - at <= 200 ? nl + 1 : at;
}
function __piToolBudgetV45Lines(s) {
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}
function __piToolBudgetV45(text, limit, tag) {
  const s = String(text == null ? "" : text);
  const max = Math.floor(Number(limit) || 0);
  if (!(max > 0) || s.length <= max) return s;
  const stat = (globalThis.__piToolBudgetV45Stat = globalThis.__piToolBudgetV45Stat || {
    calls: 0, charsIn: 0, charsKept: 0, dropped: 0, lastLimit: 0, lastIn: 0, lastOmitted: 0,
  });
  stat.calls += 1;
  stat.charsIn += s.length;
  stat.lastLimit = max;
  stat.lastIn = s.length;
  const finish = (out, omitted) => {
    stat.charsKept += out.length;
    stat.dropped += Math.max(0, s.length - out.length);
    stat.lastOmitted = Math.max(0, Math.floor(omitted));
    return out;
  };
  if (max < 400) {
    // 预算放不下省略标记：退回纯头部，但仍保证不劈代理对。
    const h0 = __piToolBudgetV45HeadBoundary(s, max - 40);
    return finish(s.slice(0, h0) + "\n[" + (tag || "工具输出已截断") + "]", s.length - h0);
  }
  const reserve = Math.min(260, Math.max(120, Math.floor(max * 0.12)));
  const body = Math.max(0, max - reserve);
  let head = Math.floor(body * 0.6);
  let tail = body - head;
  let out = "", omitted = 0;
  for (let k = 0; k < 4; k++) {
    const h = __piToolBudgetV45HeadCut(s, head);
    const t = __piToolBudgetV45TailCut(s, tail);
    if (t <= h) break;
    omitted = t - h;
    const marker =
      "\n…【工具输出预算 v45：原文 " + s.length + " 字符 / 约 " + __piToolBudgetV45Lines(s) +
      " 行；保留开头 " + h + " + 结尾 " + (s.length - t) + " 字符，中间省略 " + omitted +
      " 字符 / 约 " + __piToolBudgetV45Lines(s.slice(h, t)) +
      " 行。错误与失败通常在结尾；中段请用 grep/read 定位或缩小输出后重跑】\n" +
      (tag ? "[" + tag + "]" : "");
    out = s.slice(0, h) + marker + s.slice(t);
    if (out.length <= max) break;
    // 标记比预留长：先收尾部再收头部，保证总长回到预算内。
    const over = out.length - max;
    if (tail > over + 80) tail -= over + 40;
    else if (head > over + 80) head -= over + 40;
    else break;
  }
  if (!out) {
    const h0 = __piToolBudgetV45HeadBoundary(s, max - 40);
    out = s.slice(0, h0) + "\n[" + (tag || "工具输出已截断") + "]";
    omitted = s.length - h0;
  }
  return finish(out, omitted);
}
// v45 标记
const __piToolBudgetV45Mark = true;


// ── v46 · 出站工具消息配对修复 ────────────────────────────────────────────────
// 上游（OpenAI 兼容）硬约束：assistant.tool_calls 里的每个 id 必须**恰好**有一条
// 紧随其后的 role=tool 响应。三类真实历史会破坏该约束，端点直接 400 且不可恢复：
//   ① 缺结果（停止/中止在批次中间）② 零结果（流式在 toolCall 之后 error/aborted）
//   ③ 孤立/重复 toolResult（压缩切头、会话导入、分支切换）
// 本函数只在**出站**修，不改 `agent.state.messages`：幂等、可回滚、不污染会话树。
function __piToolPairV46(msgs) {
  if (!Array.isArray(msgs) || msgs.length === 0) return msgs;
  var st = typeof globalThis !== "undefined" ? globalThis.__piToolPairV46Stat : null;
  if (!st || typeof st !== "object") {
    st = { runs: 0, synthesized: 0, orphaned: 0, duplicated: 0 };
    try { globalThis.__piToolPairV46Stat = st; } catch (e) { st = null; }
  }
  if (st) st.runs++;
  var out = [],
    openIds = null,
    openNames = null,
    answered = null,
    changed = false;
  function synth() {
    if (!openIds) return;
    for (var i = 0; i < openIds.length; i++) {
      var id = openIds[i];
      if (answered[id]) continue;
      answered[id] = 1;
      changed = true;
      if (st) st.synthesized++;
      out.push({
        role: "toolResult",
        toolCallId: id,
        toolName: openNames[id] || "unknown",
        content: [{ type: "text", text: "[v46] `" + (openNames[id] || "unknown") + "` 未执行：该工具调用在本轮返回结果前被中止或中断（用户停止 / 网络中断 / 响应被截断），因此没有输出。如需结果请重新发起调用。" }],
        isError: true,
        timestamp: Date.now(),
      });
    }
    openIds = null; openNames = null; answered = null;
  }
  function demote(m, why) {
    if (st) st[why]++;
    changed = true;
    out.push({
      role: "user",
      content:
        "[v46] 孤立工具结果（" + why + "）· 工具 " + (m.toolName || "?") + " · 调用 " + (m.toolCallId || "?") +
        "\n" + (typeof Pe === "function" ? Pe(m.content) : String(m.content == null ? "" : m.content)),
      timestamp: m.timestamp || Date.now(),
    });
  }
  for (var idx = 0; idx < msgs.length; idx++) {
    var m = msgs[idx];
    if (!m || typeof m !== "object") { changed = true; continue; }
    var role = m.role;
    if (role === "toolResult") {
      var tid = m.toolCallId;
      if (openIds && tid && openIds.indexOf(tid) >= 0 && !answered[tid]) {
        answered[tid] = 1;
        out.push(m);
      } else if (openIds && tid && openIds.indexOf(tid) >= 0) demote(m, "duplicated");
      else demote(m, "orphaned");
      continue;
    }
    synth();
    out.push(m);
    if (role === "assistant") {
      var content = Array.isArray(m.content) ? m.content : [];
      var calls = content.filter(function (c) { return c && c.type === "toolCall"; });
      if (calls.length) {
        openIds = []; openNames = {}; answered = {};
        for (var k = 0; k < calls.length; k++) {
          var cid = calls[k].id;
          if (!cid) { cid = "call_v46_" + (k + 1) + "_" + Math.random().toString(36).slice(2, 8); calls[k].id = cid; changed = true; }
          openIds.push(cid);
          openNames[cid] = calls[k].name;
        }
      }
    }
  }
  synth();
  return changed ? out : msgs;
}


// ── v47 · 工具工厂出口：写类工具按路径串行化 ────────────────────────────────
// `igBase(t)` 是原工厂；`ig(t)` 保持原签名，只是给返回的工具表加上同路径互斥。
// 必须是顶层函数声明（提升），才会被 `ig` 的调用点看见（v45 踩过作用域坑）。
function ig(t) {
  return __piFsLockV47WrapTools(igBase(t), t);
}


// ── v47 · 同路径写工具串行化 ─────────────────────────────────────────────────
// 主对话默认并行执行同一批 toolCall（`Lm()` = Promise.all）；`edit` 是读-改-写，
// 两个同路径 edit 并发会互相覆盖，且双方都报成功（静默丢改动）。这里按
// 「会话 id + 归一化路径」加进程内 FIFO 锁：同路径串行，其余保持并行。
// 只包工具工厂出口，不改工具实现、不改调度器、不改消息形状。
function __piFsLockV47WrapTools(list, t) {
  if (!Array.isArray(list)) return list;
  var self = __piFsLockV47;
  var names = self.names;
  try {
    if (typeof globalThis !== "undefined" && globalThis.__piFsLockV47Names) names = globalThis.__piFsLockV47Names;
  } catch (e) {}
  for (var i = 0; i < list.length; i++) {
    var tool = list[i];
    if (!tool || typeof tool.execute !== "function" || typeof tool.name !== "string") continue;
    if (names.indexOf(tool.name) < 0) continue;
    if (tool.__piFsLockV47 === true) continue;
    tool.__piFsLockV47 = true;
    tool.execute = __piFsLockV47Bind(tool.execute, t);
    self.stat.wraps++;
  }
  return list;
}
function __piFsLockV47Bind(orig, t) {
  return function (id, args, signal, onUpdate) {
    var p = args && typeof args === "object" ? (args.path != null ? args.path : args.file_path) : null;
    if (p == null) return orig(id, args, signal, onUpdate);
    var key = __piFsLockV47Key(p, t);
    if (!key) return orig(id, args, signal, onUpdate);
    return __piFsLockV47Run(key, function () { return orig(id, args, signal, onUpdate); });
  };
}
function __piFsLockV47Key(p, t) {
  var ctx = null;
  try { ctx = typeof t === "function" ? t() : t; } catch (e) { ctx = null; }
  var ws = (ctx && ctx.workspace) || "/workspace";
  var sid = (ctx && ctx.sessionId) || "";
  var raw = String(p == null ? "" : p);
  if (!raw) return "";
  var abs;
  try {
    abs = typeof Bo === "function" ? Bo(ws, raw) : (raw.charAt(0) === "/" ? raw : ws.replace(/\/$/, "") + "/" + raw);
  } catch (e) {
    abs = raw.charAt(0) === "/" ? raw : ws.replace(/\/$/, "") + "/" + raw;
  }
  return sid + "\u0000" + abs;
}
function __piFsLockV47Run(key, fn) {
  var self = __piFsLockV47, st = self.stat, chains = self.chains;
  var prev = chains[key] || null;
  var settled = false, timer = null, queued = false;
  var p = new Promise(function (resolve, reject) {
    var go = function () {
      if (settled) return;
      settled = true;
      if (queued) { queued = false; st.queue -= 1; }
      if (timer) { try { clearTimeout(timer); } catch (e) {} timer = null; }
      try { resolve(fn()); } catch (e) { reject(e); }
    };
    if (prev) {
      st.waited++;
      st.queue += 1;
      queued = true;
      if (st.queue > st.maxQueue) st.maxQueue = st.queue;
      Promise.resolve(prev).then(go, go);
      if (self.waitMs > 0 && typeof setTimeout === "function")
        timer = setTimeout(function () { if (settled) return; st.timeouts++; go(); }, self.waitMs);
    } else {
      go();
    }
  });
  // tail 永不 reject：一个调用失败不能把同路径后续调用连锁挂死
  var tail = p.then(function (v) { return v; }, function () { return null; });
  chains[key] = tail;
  tail.then(function () { if (chains[key] === tail) delete chains[key]; });
  st.locked++;
  if (st.locked > st.maxLocked) st.maxLocked = st.locked;
  p.then(function () { st.locked--; }, function () { st.locked--; });
  return p;
}
function __piFsLockV47() {}
__piFsLockV47.names = ["edit", "write"];
__piFsLockV47.wrap = __piFsLockV47WrapTools;
__piFsLockV47.waitMs = 30000;
__piFsLockV47.chains = Object.create(null);
__piFsLockV47.stat = { wraps: 0, locked: 0, maxLocked: 0, waited: 0, queue: 0, maxQueue: 0, timeouts: 0 };
try {
  if (typeof globalThis !== "undefined" && !globalThis.__piFsLockV47) globalThis.__piFsLockV47 = __piFsLockV47;
  if (typeof globalThis !== "undefined" && !globalThis.__piFsLockV47Stat) globalThis.__piFsLockV47Stat = __piFsLockV47.stat;
} catch (e) {}


// ═══════════════════════════════════════════════════════════════════════════
// v49 · session entry 类型 + 分支摘要 + /tree /fork /clone
// 全部是函数声明（提升），确保上面的既有代码在模块初始化阶段即可安全调用。
// ═══════════════════════════════════════════════════════════════════════════

// ── entry 基础 ──────────────────────────────────────────────────────────────
function __piV49Text(c) {
  if (typeof c == "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .filter((x) => x && x.type === "text")
    .map((x) => String(x.text || ""))
    .join("\n");
}

function __piV49UserText(entry) {
  if (!entry) return "";
  if (entry.type === "custom_message") return __piV49Text(entry.content);
  if (entry.type === "message") return __piV49Text(entry.message && entry.message.content);
  return "";
}

function __piV49BranchText(summary) {
  return (
    "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n" +
    String(summary || "") +
    "</summary>"
  );
}

function __piV49ApplyEdit(msg, edit) {
  if (!edit) return msg;
  // 只有显式 null 表示「从上下文省略」；缺字段（损坏导入）视为无操作。
  if (edit.replacement === null) return null;
  if (edit.replacement === void 0) return msg;
  let content = edit.replacement.content;
  if (content === void 0) return msg;
  if ((msg.role === "assistant" || msg.role === "toolResult") && typeof content == "string")
    content = [{ type: "text", text: content }];
  return { ...msg, content };
}

function __piV49ProjectEntry(entry, edit) {
  if (!entry) return null;
  let msg = null;
  if (entry.type === "message") {
    if (!entry.message || entry.message.role === "system") return null;
    msg = entry.message;
  } else if (entry.type === "custom_message") {
    const content =
      typeof entry.content == "string"
        ? entry.content
        : Array.isArray(entry.content)
          ? entry.content
          : [];
    msg = { role: "user", content, timestamp: entry.time };
  } else if (entry.type === "branch_summary" && entry.summary) {
    msg = { role: "user", content: __piV49BranchText(entry.summary), timestamp: entry.time };
  } else return null;
  return __piV49ApplyEdit(msg, edit);
}

function __piV49Labels(t) {
  const m = new Map();
  for (const e of (t && t.entries) || [])
    if (e && e.type === "label" && typeof e.targetId == "string") {
      if (e.label) m.set(e.targetId, e.label);
      else m.delete(e.targetId);
    }
  return m;
}

function __piV49LabelOf(t, id) {
  return __piV49Labels(t).get(id);
}

function __piV49TreeText(n) {
  if (!n) return "";
  if (n.type === "message") {
    const txt =
      typeof n.message?.content == "string"
        ? n.message.content
        : n.message?.content?.find && n.message.content.find((s) => s && s.type === "text")?.text;
    return txt || n.message?.errorMessage || "(空消息)";
  }
  if (n.type === "branch_summary")
    return "分支摘要 " + (n.fromId || "root") + " · " + String(n.summary || "");
  if (n.type === "model_change") return "模型 " + (n.provider || "") + " / " + (n.modelId || "");
  if (n.type === "thinking_level_change") return "思考级别 " + (n.thinkingLevel || "off");
  if (n.type === "usage") return "用量 " + (n.kind || "") + " · " + (n.model || "");
  if (n.type === "custom") return "扩展状态 " + (n.customType || "");
  if (n.type === "custom_message")
    return "扩展消息 " + (n.customType || "") + " · " + __piV49Text(n.content);
  if (n.type === "context_edit")
    return "上下文编辑 → " + (n.targetId || "") + (n.replacement === null ? "（省略）" : "");
  if (n.type === "label") return "标签 " + (n.label || "（清除）");
  if (n.type === "session_info") return "会话名 " + (n.name || "");
  if (n.type === "compaction") return "压缩摘要";
  if (n.type === "context_omission") return "上下文省略 · " + (n.meta?.reason || "");
  return n.summary || n.meta?.reason || "系统配置检查点";
}

// ── Pi JSONL 导出（单个 entry） ─────────────────────────────────────────────
function __piV49ToPiEntry(s, base) {
  const i = { ...base };
  switch (s.type) {
    case "message":
    case "system_checkpoint":
      return { ...i, type: "message", message: s.message };
    case "compaction": {
      const o = {
        ...i,
        type: "compaction",
        summary: s.summary || "",
        firstKeptEntryId: s.firstKeptId,
        tokensBefore: s.tokensBefore != null ? s.tokensBefore : s.meta?.chars || 0,
      };
      s.details !== void 0 && (o.details = s.details);
      s.usage !== void 0 && (o.usage = s.usage);
      s.fromHook !== void 0 && (o.fromHook = s.fromHook);
      s.systemMessage !== void 0 && (o.systemMessage = s.systemMessage);
      return o;
    }
    case "context_omission":
      return {
        ...i,
        type: "custom",
        customType: "pi_web_context_omission",
        data: { entryIds: s.meta?.entryIds || [], reason: s.meta?.reason || "" },
      };
    case "branch_summary": {
      const o = { ...i, type: "branch_summary", fromId: s.fromId, summary: s.summary || "" };
      s.details !== void 0 && (o.details = s.details);
      s.usage !== void 0 && (o.usage = s.usage);
      s.fromHook !== void 0 && (o.fromHook = s.fromHook);
      return o;
    }
    case "model_change":
      return { ...i, type: "model_change", provider: s.provider || "", modelId: s.modelId || "" };
    case "thinking_level_change":
      return { ...i, type: "thinking_level_change", thinkingLevel: s.thinkingLevel || "off" };
    case "usage": {
      const o = { ...i, type: "usage", kind: s.kind || "", provider: s.provider || "", model: s.model || "", usage: s.usage || {} };
      s.note && (o.note = s.note);
      return o;
    }
    case "custom":
      return { ...i, type: "custom", customType: s.customType || "", data: s.data };
    case "custom_message": {
      const o = { ...i, type: "custom_message", customType: s.customType || "", content: s.content ?? "", display: s.display === true };
      s.details !== void 0 && (o.details = s.details);
      return o;
    }
    case "context_edit":
      return { ...i, type: "context_edit", targetId: s.targetId, replacement: s.replacement };
    case "label":
      return { ...i, type: "label", targetId: s.targetId, label: s.label };
    case "session_info":
      return { ...i, type: "session_info", ...(s.name !== void 0 ? { name: s.name } : {}) };
    default:
      if (s.meta?.piRaw) return { ...i, ...s.meta.piRaw };
      return { ...i, type: "custom", customType: `pi_web_${s.type}`, data: s.meta ?? null };
  }
}

// ── 路径 / 分支快照 ─────────────────────────────────────────────────────────
function __piV49PathTo(t, leafId) {
  const map = new Map((t.entries || []).map((e) => [e.id, e]));
  const out = [];
  const seen = new Set();
  let cur = leafId;
  while (cur) {
    const e = map.get(cur);
    if (!e || seen.has(cur)) break;
    seen.add(cur);
    out.push(e);
    cur = e.parentId;
  }
  return out.reverse();
}

// clone：沿用现有 Wm()（复制当前分支），补 Pi 的 parentSession 头。
function __piV49Clone(t) {
  const n = Wm(t);
  n.parentSession = t.id;
  if (!n.title) n.title = `${t.title} · 副本`;
  return n;
}

// fork：只保留 root→leaf 的路径（保留 entry id，与 Pi createBranchedSession 一致）。
function __piV49ForkAt(t, leafId, title) {
  const n = Dt();
  n.title = title || `${t.title} · fork`;
  n.mode = t.mode;
  n.workspace = t.workspace;
  n.parentSession = t.id;
  if (!leafId) return n;
  const path = __piV49PathTo(t, leafId);
  if (!path.length) return n;
  for (const e of path) n.entries.push(JSON.parse(JSON.stringify(e)));
  n.leafId = path[path.length - 1].id;
  return n;
}

// ── 分支摘要：收集 + 准备（复制 branch-summarization.js 语义） ──────────────
function __piV49Collect(t, oldLeafId, targetId) {
  if (!oldLeafId) return { entries: [], commonAncestorId: null };
  const oldPath = __piV49PathTo(t, oldLeafId);
  const oldIds = new Set(oldPath.map((e) => e.id));
  const targetPath = __piV49PathTo(t, targetId);
  let common = null;
  for (let i = targetPath.length - 1; i >= 0; i--)
    if (oldIds.has(targetPath[i].id)) {
      common = targetPath[i].id;
      break;
    }
  const entries = [];
  let cur = oldLeafId;
  while (cur && cur !== common) {
    const e = (t.entries || []).find((x) => x.id === cur);
    if (!e) break;
    entries.push(e);
    cur = e.parentId;
  }
  entries.reverse();
  return { entries, commonAncestorId: common };
}

function __piV49Tokens(m) {
  try {
    return typeof ht === "function" ? ht([m]) : Math.ceil(JSON.stringify(m || {}).length / 4);
  } catch (e) {
    return 0;
  }
}

function __piV49AddFileOp(name, args, ops) {
  const p = args && typeof args.path == "string" ? args.path : "";
  if (!p) return;
  if (name === "read") ops.read.add(p);
  else if (name === "write") ops.written.add(p);
  else if (name === "edit") ops.edited.add(p);
}

function __piV49FileOpsFromMessage(m, ops) {
  if (!m) return;
  if (m.role === "toolResult" && m.nestedCalls && Array.isArray(m.nestedCalls.calls)) {
    for (const c of m.nestedCalls.calls) __piV49AddFileOp(c && c.name, c && c.arguments, ops);
    return;
  }
  if (m.role !== "assistant" || !Array.isArray(m.content)) return;
  for (const b of m.content)
    if (b && b.type === "toolCall") __piV49AddFileOp(b.name, b.arguments, ops);
}

function __piV49EntryToMessage(entry, edit) {
  if (entry.type === "message") {
    if (!entry.message || entry.message.role === "system" || entry.message.role === "toolResult")
      return null;
    return __piV49ApplyEdit(entry.message, edit);
  }
  if (entry.type === "custom_message")
    return __piV49ApplyEdit(
      {
        role: "user",
        content:
          typeof entry.content == "string"
            ? entry.content
            : Array.isArray(entry.content)
              ? entry.content
              : [],
        timestamp: entry.time,
      },
      edit,
    );
  if (entry.type === "branch_summary" && entry.summary)
    return __piV49ApplyEdit(
      { role: "user", content: __piV49BranchText(entry.summary), timestamp: entry.time },
      edit,
    );
  if (entry.type === "compaction")
    return __piV49ApplyEdit(
      {
        role: "user",
        content: "[此前对话的压缩摘要]\n" + (entry.summary || ""),
        timestamp: entry.time,
      },
      edit,
    );
  return null;
}

function __piV49Prepare(entries, tokenBudget) {
  const ops = { read: new Set(), written: new Set(), edited: new Set() };
  const edits = new Map();
  for (const e of entries) {
    if (e.type === "context_edit" && typeof e.targetId == "string") edits.set(e.targetId, e);
    // 已有分支摘要的 details 累计文件（Pi 的 cumulative tracking）
    if (e.type === "branch_summary" && e.details) {
      if (Array.isArray(e.details.readFiles))
        for (const f of e.details.readFiles) ops.read.add(f);
      if (Array.isArray(e.details.modifiedFiles))
        for (const f of e.details.modifiedFiles) ops.edited.add(f);
    }
  }
  const messages = [];
  let total = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const m = __piV49EntryToMessage(e, edits.get(e.id));
    if (!m) continue;
    __piV49FileOpsFromMessage(m, ops);
    const tok = __piV49Tokens(m);
    if (tokenBudget > 0 && total + tok > tokenBudget) {
      if (e.type === "compaction" || e.type === "branch_summary") {
        if (total < tokenBudget * 0.9) {
          messages.unshift(m);
          total += tok;
        }
      }
      break;
    }
    messages.unshift(m);
    total += tok;
  }
  return { messages, fileOps: ops, totalTokens: total };
}

function __piV49FileLists(ops) {
  const modified = new Set([...ops.edited, ...ops.written]);
  const readFiles = [...ops.read].filter((f) => !modified.has(f)).sort();
  return { readFiles, modifiedFiles: [...modified].sort() };
}

function __piV49FormatFiles(lists) {
  const secs = [];
  if (lists.readFiles.length)
    secs.push("<read-files>\n" + lists.readFiles.join("\n") + "\n</read-files>");
  if (lists.modifiedFiles.length)
    secs.push("<modified-files>\n" + lists.modifiedFiles.join("\n") + "\n</modified-files>");
  return secs.length ? "\n\n" + secs.join("\n\n") : "";
}

function __piV49Clip(text, max) {
  const s = String(text == null ? "" : text);
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n\n[... ${s.length - max} more characters truncated]`;
}

function __piV49Serialize(messages) {
  const parts = [];
  for (const m of messages) {
    if (m.role === "user") {
      const t = __piV49Text(m.content);
      if (t) parts.push("[User]: " + t);
    } else if (m.role === "assistant") {
      const text = __piV49Text(m.content);
      const calls = [];
      if (Array.isArray(m.content))
        for (const b of m.content)
          if (b && b.type === "toolCall") {
            const args = Object.entries(b.arguments || {})
              .map(([k, v]) => k + "=" + JSON.stringify(v))
              .join(", ");
            calls.push(b.name + "(" + args + ")");
          }
      if (text) parts.push("[Assistant]: " + text);
      if (calls.length) parts.push("[Assistant tool calls]: " + calls.join("; "));
    } else if (m.role === "toolResult") {
      const t = __piV49Text(m.content);
      if (t) parts.push("[Tool result]: " + __piV49Clip(t, 2000));
    }
  }
  return parts.join("\n\n");
}

function __piV49BranchPrompt() {
  return `Create a structured summary of this conversation branch for context when returning later.

Use this EXACT format:

## Goal
[What was the user trying to accomplish in this branch?]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Work that was started but not finished]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [What should happen next to continue this work]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;
}

function __piV49BranchPreamble() {
  return "The user explored a different conversation branch before returning here.\nSummary of that exploration:\n\n";
}

function __piV49SummarySystemPrompt() {
  return "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.";
}

function __piV49LocalSummary(prep, lists) {
  const users = [];
  const asst = [];
  for (const m of prep.messages) {
    const t = __piV49Text(m.content).replace(/\s+/g, " ").trim();
    if (!t) continue;
    if (m.role === "user") users.push(t);
    else if (m.role === "assistant") asst.push(t);
  }
  const goal = (users[0] || users[users.length - 1] || "（未记录）").slice(0, 400);
  const done = asst
    .slice(-3)
    .map((x) => "- " + x.slice(0, 240))
    .join("\n") || "- （未记录）";
  const files = [];
  if (lists.modifiedFiles.length) files.push("- 修改：" + lists.modifiedFiles.join("、"));
  if (lists.readFiles.length) files.push("- 读取：" + lists.readFiles.join("、"));
  return [
    "（本地兜底摘要：未调用模型，仅按原文抽取）",
    "",
    "## Goal",
    goal,
    "",
    "## Constraints & Preferences",
    "- （未记录）",
    "",
    "## Progress",
    "### Done",
    done,
    "",
    "### In Progress",
    "- （未记录）",
    "",
    "### Blocked",
    "- （未记录）",
    "",
    "## Key Decisions",
    "- （未记录）",
    "",
    "## Next Steps",
    "1. 继续原任务；如需细节请重新读取相关文件。",
    files.length ? "\n文件变动：\n" + files.join("\n") : "",
  ].join("\n");
}

async function __piV49Summarize(entries, opts) {
  opts = opts || {};
  const reserve = typeof opts.reserveTokens == "number" ? opts.reserveTokens : 16384;
  const contextWindow =
    (opts.config && Number(opts.config.contextWindow)) || 128000;
  const prep = __piV49Prepare(entries, Math.max(1024, contextWindow - reserve));
  const lists = __piV49FileLists(prep.fileOps);
  const details = {
    readFiles: lists.readFiles,
    modifiedFiles: lists.modifiedFiles,
    tokensBefore: prep.totalTokens,
    messagesSummarized: prep.messages.length,
    source: "local",
  };
  if (!prep.messages.length)
    return { summary: "", details, usage: void 0 };
  let summary = "";
  if (opts.generate !== false && opts.config && opts.config.model) {
    try {
      const conversation = __piV49Serialize(prep.messages);
      const promptText = `<conversation>\n${conversation}\n</conversation>\n\n${
        opts.customInstructions
          ? __piV49BranchPrompt() + "\n\nAdditional focus: " + opts.customInstructions
          : __piV49BranchPrompt()
      }`;
      summary = await Cg(
        opts.config,
        [{ role: "user", content: promptText, timestamp: Date.now() }],
        __piV49SummarySystemPrompt(),
        opts.signal,
      );
      if (!summary) throw new Error("empty summary");
      details.source = "model";
    } catch (e) {
      summary = "";
      details.source = "local";
      details.error = String((e && e.message) || e);
    }
  }
  if (!summary) summary = __piV49LocalSummary(prep, lists);
  summary = __piV49BranchPreamble() + summary + __piV49FormatFiles(lists);
  return { summary, details, usage: void 0 };
}

function __piV49AppendBranchSummary(t, parentId, fromId, res) {
  return hn(t, {
    type: "branch_summary",
    parentId,
    fromId: fromId == null ? "root" : fromId,
    summary: res.summary,
    details: res.details,
    usage: res.usage,
    fromHook: false,
  });
}

async function __piV49Navigate(t, targetId, opts) {
  opts = opts || {};
  const target = (t.entries || []).find((e) => e.id === targetId);
  if (!target) throw new Error(`Entry ${targetId} not found`);
  const oldLeaf = t.leafId;
  if (targetId === oldLeaf) return { cancelled: false, noop: true };
  const isUserInput =
    (target.type === "message" && target.message?.role === "user") ||
    target.type === "custom_message";
  const newLeafId = isUserInput ? target.parentId : targetId;
  const editorText = isUserInput ? __piV49UserText(target) : void 0;
  let summary = null;
  if (opts.summarize) {
    const collected = __piV49Collect(t, oldLeaf, targetId);
    if (collected.entries.length)
      summary = await __piV49Summarize(collected.entries, {
        config: opts.config,
        signal: opts.signal,
        generate: opts.generate,
        customInstructions: opts.customInstructions,
        reserveTokens: opts.reserveTokens,
      });
  }
  let summaryEntry;
  if (summary && summary.summary) {
    summaryEntry = __piV49AppendBranchSummary(t, newLeafId, oldLeaf, summary);
  } else if (newLeafId === null) {
    (t.leafId = null), (t.updated = Date.now());
  } else {
    (t.leafId = newLeafId), (t.updated = Date.now());
  }
  return { cancelled: false, editorText, summaryEntry };
}

// ── 写入口（供宿主/测试调用） ───────────────────────────────────────────────
function __piV49Append(t, type, payload) {
  const allowed = [
    "message", "system_checkpoint", "compaction", "branch_summary",
    "model_change", "thinking_level_change", "usage", "custom",
    "custom_message", "context_edit", "label", "session_info",
  ];
  if (allowed.indexOf(type) < 0) throw new Error("未知的 session entry 类型：" + type);
  return hn(t, { ...(payload || {}), type });
}

function __piV49RecordModelChange(t, provider, modelId) {
  if (!t || !Array.isArray(t.entries)) return null;
  const chain = mt(t);
  const last = chain.length ? chain[chain.length - 1] : null;
  if (last && last.type === "model_change" && last.provider === provider && last.modelId === modelId)
    return last;
  const entry = hn(t, {
    type: "model_change",
    provider: String(provider || ""),
    modelId: String(modelId || ""),
  });
  try {
    pt(t).catch(() => {});
  } catch (e) {}
  return entry;
}

function __piV49ContextEdit(t, targetId, replacement) {
  if (
    replacement !== null &&
    (typeof replacement != "object" ||
      !("content" in replacement) ||
      (typeof replacement.content != "string" && !Array.isArray(replacement.content)))
  )
    throw new Error("Context edit replacement 必须是 null 或包含 string/array content");
  const target = (t.entries || []).find((e) => e.id === targetId);
  if (!target) throw new Error(`Entry ${targetId} not found`);
  if (!mt(t).some((e) => e.id === targetId))
    throw new Error(`Entry ${targetId} is not on the active branch`);
  const role = target.type === "message" ? target.message?.role : "custom";
  let content = replacement && replacement.content;
  if (
    replacement !== null &&
    (role === "assistant" || role === "toolResult") &&
    typeof content == "string"
  )
    content = [{ type: "text", text: content }];
  return hn(t, {
    type: "context_edit",
    targetId,
    replacement: replacement === null ? null : { content },
  });
}

function __piV49Label(t, targetId, label) {
  if (!(t.entries || []).some((e) => e.id === targetId))
    throw new Error(`Entry ${targetId} not found`);
  return hn(t, { type: "label", targetId, label: label || void 0 });
}

// ── slash 命令 ──────────────────────────────────────────────────────────────
function __piV49Cmd(text) {
  const m = String(text == null ? "" : text).trim().match(/^\/(tree|fork|clone)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  return { name: m[1], args: (m[2] || "").trim() };
}

function __piV49Resolve(t, arg) {
  const raw = String(arg == null ? "" : arg).trim();
  const a = raw.replace(/^#/, "").replace(/^id:/, "");
  if (!a) return null;
  const chain = mt(t);
  if (/^\d+$/.test(a)) {
    const i = parseInt(a, 10);
    return i >= 1 && i <= chain.length ? chain[i - 1] : null;
  }
  return (t.entries || []).find((e) => e.id === a) || null;
}

function __piV49UserMessages(t) {
  const out = [];
  mt(t).forEach((e, i) => {
    if (e.type === "message" && e.message?.role === "user") {
      const text = __piV49Text(e.message.content);
      if (text) out.push({ entry: e, text, index: i + 1 });
    }
  });
  return out;
}

function __piV49ForkPicker(t, users) {
  const rows = users
    .map(
      (u) =>
        `<button class="settings-row" data-action="fork-msg" data-id="${I(u.entry.id)}">${S("git-branch")}<span>#${u.index} ${I(u.text.slice(0, 140))}</span>${S("arrow-right")}</button>`,
    )
    .join("");
  Se(
    "从用户消息派生新会话",
    "选择一条用户消息：新会话只保留到它之前的历史，并把该消息放回输入框，可编辑后重新发送。",
    `<div class="settings-group">${rows}</div>`,
    "fork-picker",
    !0,
  );
}

async function __piV49ForkById(id) {
  const t = $();
  const entry = (t.entries || []).find((e) => e.id === id);
  if (!entry || entry.type !== "message" || entry.message?.role !== "user") {
    C("请选择一条用户消息");
    return;
  }
  await __piV49DoFork(t, entry);
}

async function __piV49DoFork(t, entry) {
  const __p1fork = await __piP1Decide("session_before_fork", { entryId: entry && entry.id, position: "at", sessionId: t && t.id });
  if (__p1fork.cancelled) return;
  const text = __piV49UserText(entry);
  const fork = __piV49ForkAt(t, entry.parentId, `${t.title} · fork`);
  w.sessions.unshift(fork);
  await pt(fork);
  const copied = await Ep(t.id, fork.id);
  await Jn(fork.id, "fork", t.id);
  Re();
  const input = E("#prompt");
  if (input && text) {
    input.value = text;
    input.focus();
  }
  C(`已派生新会话${copied ? `（复制 ${copied} 个文件）` : ""}`);
}

async function __piV49TreeCmd(args) {
  if (!j()) return;
  const t = $();
  let parts = String(args == null ? "" : args).trim().split(/\s+/).filter(Boolean);
  const summarize = parts.some((p) => /^(summar|summary|summarize|摘要)$/i.test(p));
  parts = parts.filter((p) => !/^(summar|summary|summarize|摘要)$/i.test(p));
  if (!parts.length) {
    if (summarize) {
      C("用法：/tree summary <序号|节点ID>");
      return;
    }
    Cy();
    return;
  }
  const target = __piV49Resolve(t, parts[0]);
  if (!target) {
    C(`未找到节点：${parts[0]}`);
    return;
  }
  if (target.id === t.leafId) {
    C("已经在该节点");
    return;
  }
  const __p1tree = await __piP1Decide("session_before_tree", { targetId: target.id, sessionId: t.id, customInstructions: null });
  if (__p1tree.cancelled) return;
  let res;
  try {
    res = await __piV49Navigate(t, target.id, { summarize, config: w.config });
  } catch (e) {
    C(`切换失败：${e && e.message ? e.message : e}`);
    return;
  }
  if (res.cancelled) return;
  await __piP1Emit("session_tree", { newLeafId: target.id, oldLeafId: t.leafId, summaryEntry: res.summaryEntry || null, sessionId: t.id });
  U.restore(), await un(), Re(), le();
  if (res.editorText) E("#prompt").value = res.editorText;
  C(res.summaryEntry ? "已切换分支并写入分支摘要" : "已切换分支");
}

async function __piV49ForkCmd(args) {
  if (!j()) return;
  const t = $();
  const users = __piV49UserMessages(t);
  if (!users.length) {
    C("当前分支还没有用户消息");
    return;
  }
  const raw = String(args == null ? "" : args).trim();
  if (!raw) {
    __piV49ForkPicker(t, users);
    return;
  }
  const target = __piV49Resolve(t, raw);
  if (!target || target.type !== "message" || target.message?.role !== "user") {
    C("请选择一条用户消息（/fork <序号|节点ID>）");
    return;
  }
  await __piV49DoFork(t, target);
}

async function __piV49CloneCmd(args) {
  if (!j()) return;
  if (String(args == null ? "" : args).trim()) {
    C("用法：/clone（复制当前节点）");
    return;
  }
  const t = $();
  if (!t.leafId) {
    C("还没有可复制的节点");
    return;
  }
  const clone = __piV49Clone(t);
  w.sessions.unshift(clone);
  await pt(clone);
  const copied = await Ep(t.id, clone.id);
  await Jn(clone.id, "new", t.id);
  Re();
  C(`已复制当前会话${copied ? `（复制 ${copied} 个文件）` : ""}`);
}

async function __piV49RunCmd(cmd) {
  if (!cmd) return;
  if (cmd.name === "tree") return __piV49TreeCmd(cmd.args);
  if (cmd.name === "fork") return __piV49ForkCmd(cmd.args);
  if (cmd.name === "clone") return __piV49CloneCmd(cmd.args);
}

// 宿主 API（控制台/测试可驱动）
try {
  if (typeof window !== "undefined") {
    window.__piSessionV49 = {
      TYPE: MARK,
      append: __piV49Append,
      modelChange: __piV49RecordModelChange,
      contextEdit: __piV49ContextEdit,
      label: __piV49Label,
      branchSummary: __piV49AppendBranchSummary,
      collect: __piV49Collect,
      prepare: __piV49Prepare,
      summarize: __piV49Summarize,
      navigate: __piV49Navigate,
      clone: __piV49Clone,
      forkAt: __piV49ForkAt,
      cmd: __piV49Cmd,
      runCmd: __piV49RunCmd,
      project: __piV49ProjectEntry,
      toPiEntry: __piV49ToPiEntry,
      treeText: __piV49TreeText,
    };
  }
  if (typeof globalThis !== "undefined") {
    globalThis.__piSessionEntriesV49 = true;
  }
} catch (e) {}
