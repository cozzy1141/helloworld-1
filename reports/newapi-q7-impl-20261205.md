# newapi Q7 实施终稿（migration/q7-impl-20261205）

依据 `reports/newapi-q7-implprep-20261205.md`（implprep `535a0b9`）实施。
本 lane 只写实施分支，不合主头、不部署。

## 0. 环境门禁（Gate0）与取仓

- hostname：`0f6f2bc68579`。
- 凭据源按序命中 `/work/credstage/.git-credentials`（mode=600，size=397），
  双落点复制到 `~/.config/git/credentials` 与 `~/.git-credentials` 并
  `chmod 600`；`git config --global credential.helper store`。
  凭据内容未输出。
- 显式远端 `https://github.com/stickland1101/newapi.git` 的
  `timeout 60 git ls-remote <远端> HEAD` 第 1 次 rc=0，
  HEAD=`5ede693ac72af1ea59cf9bb0943f86ec382e1b87`，继续实施。
- 取仓：会话独占目录
  `/work/newapi-q7impl-01a24608-27e8-73bf-8d50-f0115222a947`，
  `git clone --filter=tree:0 --sparse --no-checkout`；push 前已设
  global/local `gc.auto=0`；push 与回读单独成段。
- 基线：主头 `migration/colab-20261126 @23c94b98e98eb748a50a823519629ca744183eac`
  （全程回读不变）；implprep 文档头
  `migration/q7-implprep-20261205 @535a0b99b255aac863cb5f2f5a7246737c174ca0`
  与主头代码面一致。实施分支自 `535a0b9` 建。
- 上游对照基准（prep）：`QuantumNous/new-api @185e1e51a0110b09098f466cebbdf4633cea2855`。

## 1. 切片与提交（每片 push 后 ls-remote 回读一致）

| 切片 | commit | 内容 |
|---|---|---|
| 1 模块 | `7d5d73447dbb3b0d0ea8cafb6cf1a9a932d451fd` | 新增 `src/relay_exhaustion.js`（89 行） |
| 2-4 协议入口+失败清理 | `e2fd5f8a946800dd851f35f55ff69afc85fe5fd8` | `src/index.js`、`src/relay/pipeline.js`（三面合一 push，回读一次） |
| 5 专用测试 | `1e025c7fda46d0d5be66557a5b4a27b4ee2afe6a` | 新增 `tests/test_q7_distributor_model_not_found.mjs`（327 行） |
| 6 链位登记 | `df3c505863ea432eafe4c50b4413d25a79ab7bdf` | `package.json` 末尾追加 Q7 段 |

链位口径裁决：prep 表以 152 为基数（152=`test_responses_claude_equiv.mjs`），
但基线 `23c94b9` 实测 `test:unit` 为 153 段（152=equiv，153=`test_q5_groups_anon.mjs`），
系 Q6 中段段位在 `23c94b9` 合并时插入，晚于 prep 3373 表基数。本次按表意末尾追加、
不重排旧段：153→154 段，脚本验证旧 153 段逐字未改、仅末尾加一段。

### 语义面（implprep F1/F2）

- F1 常量：503 / `new_api_error` / `model_not_found`；Anthropic 壳
  `api_error`（无 `code` 字段）；Gemini `UNAVAILABLE`；文案
  `No available channel for model X under group Y (distributor)`。
- F2 常量：503 / `service_unavailable` / `channel:no_available_key`
  （仅附加 code，status/type/message 不变）加在 chat `noKey` 与 pipeline
  池耗尽/`channelKeyForRelay` 失败面。
- 谓词：`noChannel===true && configured===true`；
  `channelsConfigured` = `SELECT 1 FROM channels LIMIT 1`（失败 fail-open）。
- 入口门（均在既有定价/插件/baseUrl 面之后，未知模型与 echo 面之前；
  返回前先 `releaseReservation()` / `rateLease.fail()`）：chat 主入口、
  `/v1/completions`（经 pipeline `requireUpstream=false`，保留
  `requireUpstream` 的 upstream 未配置 503 原样与选中渠道无 base_url /
  零渠道的离线 echo）、Anthropic `/v1/messages`、Gemini `:generateContent`。
- 保留项：未定价未知模型仍走 GAP-035=A（chat 400 / Gemini 404）；
  零配置渠道保留离线 echo；`UPSTREAM_BASE_URL` 存在保留 direct/echo。
- 未纳入：F3 retry 终态（按 prep 登记 Q7b）；tasks 面
  （`src/tasks/*`） untouched；Anthropic/Gemini 既有池耗尽面未加 F2 code。

## 2. 专用测试与改前/改后回归

- Q7 专用套件 `tests/test_q7_distributor_model_not_found.mjs`：11/11。
  覆盖模块常量/谓词/`channelsConfigured`、chat 空渠道 echo 保持、全部禁用与
  渠道不匹配模型的 503 `model_not_found`、未知模型保持 GAP-035 400、
  Anthropic 503 无 code、Gemini 503/UNAVAILABLE、completions 经 pipeline 的 F1、
  F2 池面（pipeline+chat，仅加 code）、静态顺序断言；每面断言 fetch spy 0 调用
  且 quota/logs 快照不变。
- 改前基线：`test_gap035_type_field.mjs` 6/6、`test_gap054_relay_pipeline.mjs` 13/13；
  改后复跑同为 6/6、13/13。Q7 段在双侧 unit 链中单独 rc=0（见 §4）。

## 3. 终稿门禁 A：1004 回测双侧对称差（fresh）

配方（双侧同法）：隔离 wrangler 4.170.0（`/tmp/q7impl-<sess>-wrangler`）；
fresh `schema.sql` → 合并幂等迁移 SQL（side 内 `scripts/migrate.py` 常量导出
66 条 + `task.poll_failures` 补 ALTER，非 128 次逐列 wrangler 调用）→
`seed.py --local --reset` → `wrangler dev --local`（BASE 8891/9891，
HEAD 8892/9892）→ `backtest.py --mode local --no-reseed`。
`.dev.vars` 含 mock 上游项（`GITHUB_OAUTH_MOCK=1`、`EMAIL_MOCK=1`、
`EMAIL_VERIFY_ENABLED=true`、伪 JWT/GitHub secret、
`SSRF_ALLOW_PRIVATE_IP=true`、`SSRF_ALLOWED_PORTS=`、`COOKIE_SECURE=false`），
detached 编排 + 日志文件（`/work/q7bt-<sess>/results-1004/`）。

结果（两侧 JSON 机器对账）：

- BASE `535a0b9`：total=1004 passed=1004 failed=0 skipped=0，backtest rc=0。
- HEAD `df3c505`：total=1004 passed=1004 failed=0 skipped=0，backtest rc=0。
- 逐项状态对账：用例名集合全等（含顺序一致），`D_rc=0`、`D_fail=0`、
  `D_skip=0`；失败集 F_BASE=F_HEAD=∅。判据满足（D_rc==0 且 D_fail==0）。
- 跑后两端口均关闭。注：历史 lane 880/121/3 为 SSRF 环境级联下的计数；
  本次双侧同配方 fresh 得双 1004，判据按对称差而非历史绝对数。

## 4. 终稿门禁 B：unit 链双侧逐段对账

独立 worktree（BASE `535a0b9` / HEAD `df3c505`，均 sparse
`src tests scripts public tools reports tmp`），逐段独立执行命令文本
（每段后复原 guard 的 `tests/fixtures` 删除副作用以保持项独立；
`GAP_E2E_BASE` 未设，两个 e2e 段经 live_gate 自门控 skip rc=0 双侧一致），
detached + 逐段日志（`/work/q7unit-<sess>/results-unit/`）。

- BASE：153 段，非零 1 段（`test_q5_groups_anon.mjs` rc=1，段 153）。
- HEAD：154 段，非零 1 段（`test_q5_groups_anon.mjs` rc=1，段 153）；
  新增 Q7 段 rc=0。
- 按命令文本对齐 153 共同段：`D_rc=0`；失败用例名集双侧同为
  {`D2 wiring: dispatch sits before the auth gate; exports and chain registered`}，
  `D_fail=0`。该 q5 失败为基线既存 stale 断言双侧一致；其日志内计数明细
  BASE=153 与 HEAD=154 不同（链长本身），用例名一致（如实披露）。
- 无段超时（guard 段 BASE 141.39s / HEAD 125.19s 均 rc=0）；
  总时长 BASE 642.9s，HEAD 618.7s。

## 5. 范围与回滚

- 只推实施分支 `migration/q7-impl-20261205`；主头全程
  `23c94b98e98eb748a50a823519629ca744183eac` 未写；未合主头、未部署。
- 临时双侧 worktree 已于取数后回收；结果副本保留在
  `/work/q7bt-<sess>/results-1004/` 与 `/work/q7unit-<sess>/results-unit/`。
- 回滚：删除远端+本地分支 `migration/q7-impl-20261205`，或 revert
  `535a0b9..df3c505` 的四个实现提交（`7d5d734`、`e2fd5f8`、`1e025c7`、`df3c505`）；
  主头无需任何处置。
- 后续不在本 lane：合并/部署裁决、F3 retry 终态面（Q7b）、Q1 V5/V7 残留其余面。

NEWAPI-Q7-IMPL-DONE
