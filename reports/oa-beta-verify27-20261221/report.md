# OA-BETA-VERIFY27 — one-agent beta 复验第 27 轮（2026-12-21）

- **Task**: `fix/oa-beta-verify27-20261221` · marker `OA-BETA-VERIFY27-DONE` · repo `one-agent`
- **Report branch**: `fix/oa-beta-verify27-20261221`（纯报告；基线为远端 `beta`，不写 `main`/`beta`）
- **Isolated worktree**: `/work/one-agent-verify27-20261221`（唯一后缀；从租约 checkout `/work/one-agent` 的 `origin/beta` 建 detached worktree，非共享 checkout）
- **Session tmp**: `/tmp/lane-verify27-20261221-1797802088/`（wrangler state、日志、npm cache 等均在其下）
- **Host**: `1da10b127e75`（12 位 hex 名称**不**单独作沙箱证明；`/work`、目标仓 checkout、broker remote、insteadOf、凭据通路均已正面核对）
- **Verified beta head**: `9805abe29ee16422041de06068a23cda15596217`
- **main（对照）**: `3a8c24422b27be5cdafda9020de4a05da7d85845`
- **性质**: 纯报告，不改业务源码；只推本分支。未触碰 7299 modelsdev / 7308 narrow2 的在飞分支。

## 0. Gate0

**PASS。**

| 检查 | 结果 |
| --- | --- |
| hostname | `1da10b127e75`，非 `hcss-ecs-47d5`；12 位 hex 仅作现场记录，不作沙箱证明 |
| `/work` | 存在；`/work/one-agent` 为 git checkout（`.git` 存在，`git status` 可用） |
| 隔离 | 目标 `/work/one-agent-verify27-20261221`；会话 tmp `/tmp/lane-verify27-20261221-1797802088/` |
| 磁盘 | overlay 108G，`df -h /work /tmp` 可用 **102G** ≥ 20G |
| insteadOf | broker rewrite 已存在：`https://github.com/`、`git@github.com:` → `code.stickland.top`（另有 cnb）；未改动 |
| Remote | `origin` = `https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git` |
| 凭据 | `credential.helper=!cred-git-helper`；未读取、未记录、未回显凭据值 |
| clone 合规 | 从租约 checkout 建隔离 worktree，仅经 broker fetch `beta` ref；未匿名克隆私仓，未直连 GitHub 认证重试 |

## 1. Beta head（ls-remote）

```console
$ git ls-remote origin refs/heads/beta refs/heads/main
9805abe29ee16422041de06068a23cda15596217	refs/heads/beta
3a8c24422b27be5cdafda9020de4a05da7d85845	refs/heads/main
```

`git fetch --no-tags origin beta` 后 `origin/beta` 仍为 `9805abe29ee16422041de06068a23cda15596217`（无更新）。

## 2. verify26 基线与 beta 头变化

- 本工作区及 `/work`、`/root` 下未找到 verify26 的报告或 marker：`rg -l 'OA-BETA-VERIFY26|VERIFY26' /work /root` 输出为空。
- 可对照的最近记录是 verify25 报告：其记录的 beta head 同为 `9805abe29ee16422041de06068a23cda15596217`。
- 因此**无法列出 verify26 专属差异**；但当前 `origin/beta` 与 verify25 记录完全一致，verify25 之后没有新的 beta 合并/提交，产品状态无变化。如实记录，不臆造 verify26 结论。

## 3. 关键页真打开冒烟（wrangler 本地真启动）

安装（复用同 lockfile 的已装依赖，未改 lockfile）：

```console
$ cp -a /work/one-agent-verify25-20261221/node_modules .
$ ./node_modules/.bin/wrangler --version
4.162.0
```

D1 schema 与启动：

```console
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local \
    --persist-to /tmp/lane-verify27-20261221-1797802088/wrangler-state --file schema.sql -y
# rc=0，输出 success: true
$ setsid nohup ./node_modules/.bin/wrangler dev --local --ip 127.0.0.1 --port 8837 \
    --persist-to /tmp/lane-verify27-20261221-1797802088/wrangler-state &
[wrangler:info] Ready on http://127.0.0.1:8837
```

关键页/API 结果（原文）：

```text
/                                        HTTP 200 bytes=3249
/logs.html                               HTTP 200 bytes=4550
/assets/wave3-app-oImO4-4a.js             HTTP 200 bytes=6728798
/assets/pi-logger-c5fd8d090d.js           HTTP 200 bytes=7778
/assets/catalog-data-v3.js               HTTP 200 bytes=140285
/favicon.1e6bda1f.ico                    HTTP 200 bytes=139538
/robots.txt                              HTTP 200 bytes=1248
/api/mcp/_servers                        HTTP 200 bytes=36
/api/logs/health                         HTTP 200 bytes=229
/api/logs/query                          HTTP 200 bytes=966
/api/definitely-not-a-route              HTTP 404 bytes=33
```

wrangler 日志中 `grep -iE 'error|exception|failed'` 无匹配。验证结束后已终止 8837 端口进程（`port 8837 closed`）。

## 4. 评测与回归

```console
$ node eval/runner.mjs --mode reference
mode=reference  total=50  pass=50  fail=0
Tier A: 10/10   Tier B: 40/40
regression gate (Tier A 10/10 + Tier B 40/40): PASS          # rc=0

$ bash scripts/build-wave3-release.sh --check
wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js
wave3 bundle sha256: a1740502ed0f4d75cba522d7153c6eb34c8c341b013ce248d7a8d94301c5a4d3   # rc=0

$ npm run typecheck:app
> tsc -p tsconfig.app.json                                   # rc=0
```

## 5. 新问题

**无。** 本轮未发现新的产品阻断或回归；未触发 `lane_notify` blocked/milestone。7299 modelsdev / 7308 narrow2 的在飞分支未被读取修改或推送。

## 6. 结算节（附冒烟节）

| 模块 | 确切命令 | 结果原文脱敏 |
| --- | --- | --- |
| 本地 Worker 真启动 | `wrangler dev --local --ip 127.0.0.1 --port 8837 --persist-to /tmp/lane-verify27-20261221-1797802088/wrangler-state` | `Ready on http://127.0.0.1:8837`；关键页/API 全 200，未知路由 404 |
| D1 schema | `wrangler d1 execute one-agent-logs --local --persist-to ... --file schema.sql -y` | rc=0；`success: true` |
| 评测回归 | `node eval/runner.mjs --mode reference` | `total=50 pass=50 fail=0`，Tier A 10/10，Tier B 40/40，gate PASS |
| Bundle 新鲜度 | `bash scripts/build-wave3-release.sh --check` | rc=0；`wave3 bundle fresh: /assets/wave3-app-oImO4-4a.js`；sha256 `a1740502…a4d3` |
| 类型检查 | `npm run typecheck:app` | `tsc -p tsconfig.app.json` rc=0 |
| 新问题节 | - | **无** |

## 7. 结论

- **Gate0**: PASS。
- **Beta head**: PASS，`9805abe29ee16422041de06068a23cda15596217`。
- **verify26 后变化**: 无 verify26 记录可对照；beta head 与 verify25 相同，无后续变化。
- **wrangler 真启动关键页**: PASS（含 `/`、`/logs.html`、静态资源、MCP/日志 API、未知路由 404）。
- **eval**: 50/50 PASS；bundle fresh、typecheck 均 PASS。
- **新问题**: 无。
- **改动**: 纯验证报告，无业务源码改动；只推本分支，不直推 `main`/`beta`。

OA-BETA-VERIFY27-DONE
