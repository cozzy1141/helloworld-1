# OA-BETA-VERIFY17 — one-agent beta 线上复验（2026-12-21）

- **Task**: `fix/oa-beta-verify17-20261221` · marker `OA-BETA-VERIFY17-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify17-20261221`（纯报告；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated checkout**: `/work/oa-verify17-0218`（唯一后缀 `0218`；经 broker `insteadOf` 克隆，非共享 checkout）
- **Session tmp**: `/tmp/lane-0218-beta-verify17/`（npm、wrangler state、Playwright 浏览器、脚本与日志均在其下）
- **Host**: `8788ec2f0987`（12 位 hex 名称**不**单独作沙箱证明；`/work`、checkout、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `a33a38c47af332f01327d6342aa203517a469617`（`git ls-remote origin refs/heads/beta`，复验前后一致）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`

## 0. Gate0

**PASS。**

| Item | Observed | Verdict |
|---|---|---|
| `/work` | exists; isolated target `/work/oa-verify17-0218` created | PASS |
| Target repo | `git rev-parse --show-toplevel` = `/work/oa-verify17-0218` | PASS |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/` / `git@github.com:` → `code.stickland.top` broker（另有 cnb rewrite） | PASS |
| Credentials | `credential.helper=!cred-git-helper`，能力经 broker；凭据值未读取、未记录、未回显 | PASS |
| Disk | `df -h /work`: overlay 108G，**105G available**（≥20G） | PASS |
| hostname | `8788ec2f0987`；仅作现场记录，不作沙箱证明 | N/A |

无阻塞门禁，未触发零写停止。

## 1. Beta head

进入 lane 时远端不存在 `fix/oa-beta-verify17-20261221`，按任务从 `origin/beta` 新建：

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
a33a38c47af332f01327d6342aa203517a469617	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

`beta@a33a38c` 已包含 7227（verify16）与 7220（narrow verify）的合并报告。本 lane 未改业务源码，报告基线即该头；推送前再次 `ls-remote`，`beta` 未前进。

## 2. 本轮选面（接 7227 verify16 结论）

verify16 已复验：金库入口移除 / 删除二次确认+取消+撤销 / 390px 窄屏布局。本轮选其未覆盖面：

1. **未配 key 提示**：三种缺失组合是否仍只有一处可见提示；「去配置」落点；真发一轮的失败路径。
2. **模型目录来源**：快照计数/哈希/来源 URL 与 UI 是否一致；运行时是否请求 models.dev；选择器的搜索/选择/收藏/最近是否可用并持久化。
3. **窄屏再下探**：320×568 与 320×480（verify16 只到 390×844），覆盖右侧 sheet、抽屉、模型菜单、长输入。

## 3. 环境与真启动

```console
$ git clone https://github.com/stickland1101/one-agent.git /work/oa-verify17-0218
$ cd /work/oa-verify17-0218 && git checkout -b fix/oa-beta-verify17-20261221 origin/beta
$ npm ci --no-audit --no-fund
(rc=0)

$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-0218-beta-verify17/wrangler-state --file schema.sql -y
(rc=0)

$ ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8795 \
    --persist-to /tmp/lane-0218-beta-verify17/wrangler-state
[wrangler:info] Ready on http://127.0.0.1:8795
$ curl -s -o /dev/null -w 'root=%{http_code}\n' http://127.0.0.1:8795/
root=200

$ cd /tmp/lane-0218-beta-verify17/browser-tools && npm i playwright@1.66.1
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-0218-beta-verify17/ms-playwright npx playwright install chromium
(rc=0; chromium-headless-shell 161.0.8219.4)
```

**模块**: `one-agent` Wave3 Web 应用（beta 已提交的 `public/` live assets）+ 真实本地 Worker + Playwright Chromium headless。

## 4. 冒烟（确切命令 + 结果原文脱敏）

```console
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/lane-0218-beta-verify17/ms-playwright \
    node /tmp/lane-0218-beta-verify17/browser-tools/explore.mjs
(rc=0)
$ ... node focused.mjs   (rc=0)
$ ... node fav2.mjs      (rc=0)
$ ... node keydom.mjs    (rc=0)
```

### 4.1 未配 key 提示

- 新会话、无本地设置时，`.oa-composer-shell` 内 `未配置…` 文本节点**恰好 1 个**：`未配置网关地址和 API key`；composer 禁用，占位符为中性 `输入任务`。
- 仅缺 key：`未配置 API key · 去配置`；仅缺网关：`未配置网关地址 · 去配置`；两者齐备：reason 行 0，composer 可用。
- 点「去配置」：右面板打开，`document.activeElement` = `INPUT[data-testid="api-key"]`，class 含 `oa-field-attention`。
- 真发一轮（网关填 `https://example.invalid/v1` + 占位 key，Enter 发送）：

```text
generation state: error
visible toast: 生成失败，请重试。 重试 ✕
retry button: 1
generation status (sr-only): 502: {"message":"upstream fetch failed: internal error; reference = <redacted>"}
key in visible body text: false
console: Failed to load resource: 502 (Bad Gateway)
```

### 4.2 窄屏（真浏览器测量）

| viewport | doc/body scrollWidth | clientWidth | 右 sheet | 抽屉 | 模型菜单 |
|---|---|---|---|---|---|
| 320×568 | 320 | 320 | `0,261.28,320×306.72`（54dvh） | `268.8×568`，backdrop 可点关闭 | `x=10,w=300,h=316.45` 在视口内；搜索后 `y=72,h=440` 仍在视口内 |
| 320×480 | 320 | 320 | `0,220.81,320×259.19` | 同上 | `x=10,w=300,h=316.45` 在视口内；搜索后 `y=10,h=414` 在视口内 |
| 390×844 | 390 | 390 | `0,388.25,390×455.75` | `320×844` | `x=10,w=360` 在视口内 |

- 右侧 sheet 内 `gateway-base` 与 `api-key` 输入框均完全落在 sheet 边界内（320×568 与 320×480）。
- 抽屉打开、sheet 打开、模型菜单打开后，横向指标仍与视口一致（无横向溢出）。
- Escape 关闭模型菜单；320 宽下模型 chip 文本按 CSS `text-overflow: ellipsis` 截断（`scrollWidth 242 / clientWidth 119`），完整值在 `aria-label`/`title` 中。
- 长多行输入后 composer 在视口内（`y=436.5, h=77.5`，320×568）。

### 4.3 模型目录来源

```console
$ node -e '(compare src/providers/models.dev.json with _meta.json)'
{
 "metaCount": 396,
 "parsedCount": 396,
 "providers": 5,
 "metaSha": "dc8ae3620a7b20571a1c0725a7dd043126d38fcf95eabd76fd56c0c3d0f6a163",
 "actualSha": "dc8ae3620a7b20571a1c0725a7dd043126d38fcf95eabd76fd56c0c3d0f6a163",
 "shaMatch": true,
 "fetchDate": "2026-12-20",
 "source": "https://models.dev/api.json"
}
```

- 开发者模式详情：`注册表：anthropic✓ · openai✓ · google✓ · openrouter✓ · deepseek✓； 目录快照模型 396 个`。
- 整轮浏览器会话请求 host 仅 `127.0.0.1:8795`（14 个请求），**0 个 models.dev 请求**；快照日期 2026-12-20 与当日一致，未见过期警告。
- 选择器操作：搜索 `claude opus` 得 8 行；收藏 `anthropic/claude-opus-4-5` 后「收藏」区出现且刷新后仍在；点选后 chip 变为 `Claude Opus 4.5 (latest)`，重开菜单出现「最近」区；无匹配搜索显示 `没有匹配的模型`（0 行）。

## 5. 新问题

1. **[低] API key 明文进入 `value` 属性 / outerHTML。** `src/app/wave3-app.tsx` 的注释称该输入框“Deliberately uncontrolled”，但实际传了 `value={settings.apiKey}`；实测 `<input data-testid="api-key" value="<KEY>">`，`document.documentElement.outerHTML` 含明文 key，刷新后依旧。仅本机同源可见，且 key 另按设计存于 localStorage `oa-wave3-settings-v1`，故定为低危；但与代码意图相反，DOM 快照/错误上报会带出明文。建议改为非受控（`defaultValue` + `onChange`）或更新注释与威胁模型。
2. **[低] 「去配置」总是聚焦 API key，即使只缺网关。** 清空网关、保留 key 时提示为 `未配置网关地址 · 去配置`，点击后 activeElement 仍是 `api-key`，而不是 `gateway-base`。建议按缺失字段决定焦点。

两条已 `lane_notify` kind=milestone（seq 1，不阻塞）。未发现 blocked 级问题。

## 6. 结论

- **Beta head**: PASS（`a33a38c47af332f01327d6342aa203517a469617`，复验前后一致）。
- **未配 key 提示**: PASS（唯一提示、三种组合、去配置落地、失败路径友好 toast）；附 1 条低危焦点问题。
- **模型目录来源**: PASS（sha256 与 396 计数一致、UI 一致、无 models.dev 运行时请求、选择/收藏/最近可用且持久化）。
- **窄屏**: PASS（320×568 / 320×480 无横向溢出，sheet/抽屉/模型菜单均在视口内）。
- **冒烟**: PASS（真实 Worker + 真浏览器关键页与关键操作，rc=0）。
- **新问题**: 2 条低危，均不阻塞。
- **改动**: 纯验证报告，无业务源码改动；不直推 `main`/`beta`，合并走 merge 批。

OA-BETA-VERIFY17-DONE
