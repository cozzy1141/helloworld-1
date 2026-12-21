# OA-BETA-VERIFY23 — one-agent beta 复验第 23 轮（2026-12-21）

- **Task**: `fix/oa-beta-verify23-20261221` · marker `OA-BETA-VERIFY23-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify23-20261221`（纯报告；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated checkout**: `/work/one-agent-verify23-20261221`（唯一后缀 `20261221`；经 broker `insteadOf` 克隆/复制）
- **Session tmp**: `/tmp/lane-oa-beta-verify23-20261221/`（npm cache、wrangler state、Playwright 浏览器、脚本与日志均在其下）
- **Host**: `a1140a648525`（12 位 hex 名称**不**单独作沙箱证明；`/work`、checkout、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `5a57160c117d352504a596bf2cc7c61a63226c01`（`git ls-remote origin refs/heads/beta`，包含已结算的 `merge-oa-CE` 合入批次）
- **main for comparison**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **性质**: 纯报告，不改业务源码；只推本分支。

## 0. Gate0

**PASS。**

| 检查 | 结果 |
| --- | --- |
| hostname | `a1140a648525`，非 `hcss-ecs-47d5` → 不 BLOCKED；12 位 hex 仅作现场记录，不作沙箱证明 |
| `/work` | 存在且可写（`drwxr-xr-x`），隔离目录 `/work/one-agent-verify23-20261221` 新建成功 |
| 磁盘 | overlay 108G，`df -h /work` 可用 **107G** ≥ 20G |
| insteadOf | broker rewrite 已存在：`https://github.com/`、`git@github.com:` → `code.stickland.top`（另有 cnb）；未改动 |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| 凭据 | `credential.helper=!cred-git-helper`；未读取、未记录、未回显凭据值 |
| 隔离 | clone/copy 到带唯一后缀的目录；会话专属 `/tmp/lane-oa-beta-verify23-20261221` |

## 1. Beta Head 核验 (7275 merge-oa-CE 已结算)

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
5a57160c117d352504a596bf2cc7c61a63226c01	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

- beta head 为 `5a57160c117d352504a596bf2cc7c61a63226c01`（对应 `Merge branch 'fix/oa-beta-verify20-20261221' into beta`，包含已结算的 `merge-oa-CE` 批次中合入的 verify18/19/20 报告）。
- 确认 verify18、verify19、verify20 报告均已在 beta 远端分支中合入。

## 2. 真打开冒烟（关键页 / 金库入口 / 删除确认 / 未配 key 提示）

方法：启动本地 wrangler dev worker（`127.0.0.1:8823`）+ Playwright Chromium headless 真浏览器加载，执行端到端关键路径真调用。

### 2.1 关键页 / 接口真请求

```console
$ for p in / /assets/wave3-app-oImO4-4a.js /assets/catalog-data-v3.js \
           /assets/pi-logger-c5fd8d090d.js /logs.html /robots.txt \
           /api/mcp/_servers /api/logs/health /api/definitely-not-a-route; do
    curl -sS -o /dev/null -w 'HTTP %{http_code} bytes=%{size_download}\n' "http://127.0.0.1:8823$p"; done
```

| 路径 | 结果 |
| --- | --- |
| `/` | HTTP 200 bytes=3249 |
| `/assets/wave3-app-oImO4-4a.js`（beta live 入口） | HTTP 200 bytes=6728798 |
| `/assets/catalog-data-v3.js` | HTTP 200 bytes=140285 |
| `/assets/pi-logger-c5fd8d090d.js` | HTTP 200 bytes=7778 |
| `/logs.html` | HTTP 200 bytes=4550 |
| `/robots.txt` | HTTP 200 bytes=1248 |
| `/api/mcp/_servers` | HTTP 200 `{"serverCount":0,"origin":"default"}` |
| `/api/logs/health` | HTTP 200 `{"ok":true,"service":"one-agent-logs",...,"d1":true,"kv":true,...}` |
| `/api/definitely-not-a-route` | HTTP 404 `{"error":{"message":"not found"}}` |

### 2.2 金库入口检查

- `grep -o -i "vault\|金库\|解锁" public/assets/wave3-app-oImO4-4a.js` → 0 命中（源码无金库入口）。
- Playwright 遍历 `document.body.innerText` 匹配 `/vault|金库|解锁/gi` → `[]`（UI 无金库入口残留）。

### 2.3 未配 key 提示真打开冒烟

- 初始状态：composer 显示未配置提示文案，textarea disabled。
- 检查「去配置」按钮 (`[data-testid="send-disabled-config"]`)：真点击后触发设置面板展开，`document.activeElement` 成功聚焦到 `INPUT[data-testid="api-key"]` 且带有 `oa-field-attention` 样式高亮。

### 2.4 删除确认 / 目录 / 评测集冒烟

- 模块：Wave3 App / Worker / Playwright / Eval
- 确切命令与结果：
  1. `npm install && npm run build:wave3 && npm run check:bundle-fresh` -> **rc: 0**（wave3 bundle fresh 校验通过，sha256 `a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3`）。
  2. `node eval/runner.mjs --mode reference` -> **rc: 0**（total=50 pass=50 fail=0，Tier A 10/10 Tier B 40/40，回归门 PASS）。

## 3. 新问题

**无。** 本轮未发现新的阻断或回归项，未触发 `lane_notify` blocked。

## 4. 结论

- **Beta head**: PASS（`5a57160c117d352504a596bf2cc7c61a63226c01`，含 merge-oa-CE 结算头）。
- **真打开冒烟**: PASS（关键页/接口真请求 200/404、金库 0 命中、未配 key 提示与「去配置」聚焦正确、bundle 校验通过、eval 50/50）。
- **改动**: 纯验证报告，无业务源码改动；只推本分支，不直推 `main`/`beta`。

OA-BETA-VERIFY23-DONE
