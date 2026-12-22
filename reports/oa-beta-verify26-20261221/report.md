# OA-BETA-VERIFY26 — one-agent beta 复验第 26 轮（2026-12-21）

- **Task**: `fix/oa-beta-verify26-20261221` · marker `OA-BETA-VERIFY26-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify26-20261221`（纯报告；基线为远端 `beta`，未写 `main`/`beta`）
- **Worktree**: `/work/one-agent-verify26-20261221`（自 `origin/beta` 建，唯一后缀 `verify26-20261221`）
- **Session tmp**: `/tmp/lane-oa-beta-verify26-20261221/`（npm cache、wrangler state、日志均在其下）
- **Verified beta head**: `9805abe29ee16422041de06068a23cda15596217`（`git ls-remote origin refs/heads/beta`）

## 0. Gate0

**PASS。**

| 检查 | 结果 |
| --- | --- |
| hostname | `a1140a648525`（12 位 hex，仅现场记录，**不作沙箱证明**） |
| `/work` | 正面存在；`/work/one-agent` 为 git checkout（`.git` 存在，`git status` 可用） |
| 目标仓 checkout | `/work/one-agent-verify26-20261221`，`HEAD=9805abe`，分支 `fix/oa-beta-verify26-20261221` |
| 磁盘 | overlay 108G，`df -h /work` 可用 **104G** ≥ 20G |
| insteadOf | broker rewrite 已存在：`https://github.com/`、`git@github.com:` → `code.stickland.top`（另有 cnb）；未改动 |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| 凭据 | `credential.helper=!cred-git-helper`；未读取、未记录、未回显凭据值 |
| clone 合规 | 自租约 checkout 建隔离 worktree，经 broker fetch；未匿名克隆私仓，未直连 GitHub 认证重试 |

## 1. Beta head 与 verify25 合入态

```console
$ git ls-remote origin refs/heads/beta
9805abe29ee16422041de06068a23cda15596217	refs/heads/beta
```

- 与 verify25 结算记录的 beta 头 `9805abe` **一致，无变化**。
- verify25 报告分支 `448c8e9` 的合入态：

```console
$ git merge-base --is-ancestor 448c8e9c5067c1cba0c4e20fdb747e92ba70bc38 origin/beta; echo rc=$?
rc=1
$ git cat-file -e origin/beta:reports/oa-beta-verify25-20261221/report.md; echo rc=$?
rc=128
```

结论：verify25 为**纯报告分支，已结算但未合入 beta**（与 verify22/24 同类）；其验证的产品代码状态即当前 beta 头 `9805abe`，不构成产品回归。`7299 modelsdev` 任务处于在飞状态，本 lane 未触碰其分支/工作区；核验期间 beta 头未变。

## 2. Wrangler 真启动 + 关键页冒烟

```console
$ npm install --no-audit --no-fund --cache /tmp/lane-oa-beta-verify26-20261221/npm-cache   # rc=0
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-oa-beta-verify26-20261221/wrangler-state --file schema.sql -y      # rc=0
$ setsid nohup ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8836 \
    --persist-to /tmp/lane-oa-beta-verify26-20261221/wrangler-state &
[wrangler:info] Ready on http://127.0.0.1:8836

$ for p in / /logs.html /assets/wave3-app-oImO4-4a.js /assets/pi-logger-c5fd8d090d.js \
           /assets/catalog-data-v3.js /favicon.1e6bda1f.ico /robots.txt \
           /api/mcp/_servers /api/logs/health /api/logs/query /api/definitely-not-a-route; do
    curl -sS -o /dev/null -w "$p HTTP %{http_code} bytes=%{size_download}\n" "http://127.0.0.1:8836$p"; done
```

```text
/                                        HTTP 200 bytes=3249
/logs.html                               HTTP 200 bytes=4550
/assets/wave3-app-oImO4-4a.js             HTTP 200 bytes=6728798
/assets/pi-logger-c5fd8d090d.js           HTTP 200 bytes=7778
/assets/catalog-data-v3.js               HTTP 200 bytes=140285
/favicon.1e6bda1f.ico                     HTTP 200 bytes=139538
/robots.txt                              HTTP 200 bytes=1248
/api/mcp/_servers                        HTTP 200 bytes=36
/api/logs/health                         HTTP 200 bytes=229
/api/logs/query                          HTTP 200 bytes=966
/api/definitely-not-a-route              HTTP 404 bytes=33
```

关键页/API 全部符合预期，未知路由 404；`/api/logs/query` 字节数较 verify25 的 967 差 1，为查询内容长度差异，非错误。启动实例已停止。

## 3. 评测回归

```console
$ node eval/runner.mjs --mode reference
mode=reference  total=50  pass=50  fail=0
Tier A: 10/10   Tier B: 40/40
regression gate (Tier A 10/10 + Tier B 40/40): PASS
```

## 4. 新问题

**无。** 本轮未发现新的产品阻断或回归；未触发 `lane_notify` blocked/milestone。

非新增、已记录项（不在本轮展开）：搜索模糊高亮错位、同名未命名会话不可区分、窄屏撤销 toast 遮挡、线上入口仍为 main 而 beta 未部署、线上 third-party beacon CSP 报错（verify19 已报）、verify22/24/25 纯报告分支未合入 beta（已结算，非产品缺陷）。

## 5. 结算节（附冒烟节）

| 模块 | 确切命令 | 结果原文脱敏 |
| --- | --- | --- |
| 本地 Worker 真启动 + 关键页/API | `wrangler dev --local --ip 127.0.0.1 --port 8836 --persist-to /tmp/lane-oa-beta-verify26-20261221/wrangler-state`；`curl` 关键路径 | `Ready on http://127.0.0.1:8836`；`/`、`/logs.html`、关键 assets、`/api/mcp/_servers`、`/api/logs/health`、`/api/logs/query` 均 HTTP 200；未知路由 HTTP 404 |
| 评测回归 | `node eval/runner.mjs --mode reference` | `total=50 pass=50 fail=0`，Tier A 10/10，Tier B 40/40，gate PASS |
| 新问题节 | - | **无** |

## 6. 结论

- **Gate0**: PASS（`/work`、checkout、broker rewrite、cred helper 正面核验；hostname 仅记录）。
- **Beta head**: PASS（`9805abe29ee16422041de06068a23cda15596217`，与 verify25 结算一致、无变化）。
- **verify25 合入态**: 纯报告分支 `448c8e9` 未合入 beta（rc=1，报告文件不在 beta 树），产品代码状态与 beta 头一致。
- **Wrangler 真启动/关键页**: PASS。
- **回归**: eval 50/50 PASS。
- **新问题**: 无。
- **改动**: 纯验证报告，无业务源码改动；只推本分支，不直推 `main`/`beta`。

OA-BETA-VERIFY26-DONE
