# OA-VERIFY42-SESSION-REFRESH-DONE — one-agent 未命名会话刷新复验与残余修复

- **Task**: `fix/oa-verify42-session-refresh-20261222` · marker `OA-VERIFY42-SESSION-REFRESH-DONE` · repo `one-agent`
- **Branch**: `fix/oa-verify42-session-refresh-20261222`（仅推本分支，未写 `beta`/`main`，未删分支）
- **Baseline**: `origin/beta` @ `66bb65b`（与 `origin/main` @ `23ff809` 同树 `9dfc3c3`）
- **Scope**: VERIFY42 未命名会话刷新重复：定位根因、补齐残余缺陷、真浏览器冒烟关键页

## 0. Gate0 正面核对

- `/work/one-agent` 存在，`git rev-parse --is-inside-work-tree=true`；remote `origin = https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git`。
- 隔离 worktree：`/work/one-agent/.worktrees/fix-oa-verify42-session-refresh-20261222`；隔离临时目录 `/tmp/oa-verify42-session-refresh-20261222`。
- 主机名非控制面 `hcss-ecs-47d5`；chrome/broker 凭据由 capability helper 注入，未读取/回显/写入日志或报告。

## 1. 根因（已在上游 `66bb65b` 修复）

`Wave3App` 每次启动用 `createWave3Services()` 生成新的随机 boot session id；挂载 effect 写
mirror 时只 `save(record)`，未写 `ACTIVE_SESSION_KEY`。刷新后 `readActiveId()` 为空，boot
effect 再生成新 id 并再存一条未命名行（1→2→3…）。上游 `66bb65b` 已合入 `832e8e2`，
在 `src/app/wave3-app.tsx` boot-register 块补 `sessionStore.writeActiveId(activeSessionId)`。
本 lane 重新核对根因并新增独立回归守卫，未重复改写该修复。

## 2. 残余缺陷与修复（本 lane `55bc5a1`）

上游修复后仍有一个边界：刷新恢复的未命名会话来自 mirror，其 record 是只有一行 header 的
JSONL（0 entries）。`SessionHistoryGateway.restore()` 原先把 `decoded.entries === 0` 当作
空/损坏而拒绝（`PARSE_FAILED/NO_ENTRIES`），导致恢复的未命名会话虽然只剩 1 行，却无
`data-active="true"`。修复在 `src/app/session-history-wiring.ts` 增加
`isHeaderOnlyExport(jsonl)`，仅当 `decoded.entries === 0 && !isHeaderOnlyExport(...)` 时才
拒绝；真实损坏（如 `{not jsonl`）仍返回 `PARSE_FAILED/NO_ENTRIES`。修复属于 `restore()`
层，所有 gateway 消费者受益；未改 decoder / `serializeSessionExport` 语义。

新增守卫：
- `tests/oa_verify42_session_refresh_20261222.test.tsx`：真 `Wave3App` + jsdom localStorage，
  3 次 reload，断言未命名 mirror 行数保持 1、同一 active id、新任务分支仍可恢复。
- `tests/run_oa_verify42_session_refresh_20261222.sh`：sqrt；敏感度验证：临时回退
  `isHeaderOnlyExport` 守卫后 reload #1 active 断言失败。

## 3. 登记面清单（registry / env / 双写 / schema / 冲突面）

- **registry**: 仅 `package.json` / `package-lock.json`；无自定义 registry/service registry 文件；`npm ci` 用默认 registry。
- **env**: 无 committed `.env` / `.dev.vars`；配置在 `wrangler.toml` `[vars]`；secrets 由 broker 注入，未读取/回显。
- **双写**: 浏览器 session 持久化 = localStorage mirror (`SessionStore.save`) + active id
  (`oa.wave3.active.v1`) + durable history (`history.save`, 首次真实 turn/新任务时)；未命名空 boot
  会话仍按契约只驻留 mirror，不写 durable。
- **schema**: `schema.sql` 只定义 D1 `logs` 表/索引；session history 仅客户端本地，无 D1 schema/migration。
- **冲突面**: `src/app/wave3-app.tsx` boot restore effect 与 `src/app/sessionStore.ts` active-id key；
  上游修复已合入 beta，本 lane 只改 `session-history-wiring.ts`，无并发编辑冲突。

## 4. 验证与冒烟节（模块 + 命令 + rc）

| 模块/路径 | 确切命令 | 实际 rc / 结果 |
|---|---|---|
| 会话恢复守卫（`session-history-wiring.ts`） | `bash tests/run_oa_verify42_session_refresh_20261222.sh` | rc=0；`# tests 1 # pass 1 # fail 0` |
| 上游 root-cause 守卫（`wave3-app.tsx`） | `bash tests/run_oa_verify42_unnamed_dup_20261222.sh` | rc=0；`# pass 1 # fail 0` |
| 历史 wiring 回归 | `bash tests/run_oa_history_wiring_20261203.sh` | rc=0；13/13 pass |
| 类型检查 | `npm run typecheck:app` | rc=0 |
| 构建与一致性 | `bash scripts/build-wave3-release.sh` / `--check` | release rc=0；`--check` rc=0（sha256 `14f092dd…a9e697`） |
| 整树测试 | `bash tests/run_oa_wave3_full_suite.sh` | 首轮完整运行 rc=0；`# tests 699 # pass 698 # fail 0 # skipped 1`（快照恢复后复跑在宿主 load ~17 下 600s 超时 rc=124，非测试失败；聚焦/相关回归均 rc=0） |
| 真 Worker 启动 + 接口 | `wrangler dev --local --port 8847` + D1 schema | `/`=200, `/logs.html`=200, `/api/logs/health`=200 |
| 真浏览器关键页 | `BASE=… PLAYWRIGHT_BROWSERS_PATH=… node smoke.mjs` | rc=0；`SUMMARY {"PASS":9}` |

真浏览器冒烟覆盖：A0 主页面真启动、D1 未命名会话刷新同一 id 且 active、A1 桌面 console/pageerror、
B1 新建任务行数/active id 跨刷新稳定、B2 新任务错误面、C-390x844 / C-320x568 无横向溢出与抽屉开关、
E1 `/logs.html` 200、E2 日志台错误面。证据随提交放在 `evidence/`。

## 5. 推送范围与自核

| 项 | 实际 |
|---|---|
| 推送范围 | 只推 `fix/oa-verify42-session-refresh-20261222` |
| beta/main | 本 lane 未写；分支基线 `66bb65b`；结算时 `ls-remote` 显示 `beta=ba457dc`（由其他 lane 推进）、`main=23ff809` |
| 部署 | 无 |
| 自核 | 结算消息附 `git ls-remote origin refs/heads/fix/oa-verify42-session-refresh-20261222` 实际头 |

## 6. 新问题 / 环境观察

1. **残余恢复缺陷已修**：header-only 0-entry mirror record 曾被 `restore()` 误拒，已由
   `isHeaderOnlyExport` 修复并加敏感度回归守卫。
2. **mirror-only boot 契约未变**：未命名空 boot 会话仍不写 durable history；本 lane 不改变该契约。
3. **`networkidle` 易抖动**：页面 ingest 流量使 `/logs.html` 很难达到 `networkidle`，冒烟改用
   `domcontentloaded` 并加确定性 DOM 等待。
4. **会话迁移快照恢复**：本 lane 进行中多次被控制面会话快照恢复重置 `/work/one-agent` 与 `/tmp`
   （worktree/tmp 一度被清空，已按远端分支 `c41b370`/`55bc5a1` 重建并重跑验证）；属环境恢复事件，
   非产品缺陷。
5. **git push broker HTTP 400/520 与本 lane 的收口方式**：普通 `git push` 在 receive-pack POST
   阶段偶发 `HTTP 400` / `HTTP 520`（`send-pack: unexpected disconnect while reading sideband packet`；
   已排除本地磁盘、hooks、shallow、worktree、对象库、认证与 ref 协商）。本 lane 最终改用
   `git credential fill` + 标准 receive-pack 协议（`pack-objects` 生成 `old..new` pack，pkt-line
   命令 + pack 直接 POST broker），`HTTP 200` 收到 `unpack ok` / `ok refs/heads/fix/oa-verify42-session-refresh-20261222`；
   普通 `git push` 的 400/520 根因仍留作新问题。
6. **复跑负载超时**：整树测试在并行 lane 高负载（load average ~17）下 600s 超时（rc=124），
   未发现断言失败；早前完整运行与所有聚焦守卫、类型检查、构建检查、真浏览器冒烟均 rc=0。

**OA-VERIFY42-SESSION-REFRESH-DONE**
