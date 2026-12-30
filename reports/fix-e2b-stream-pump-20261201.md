# 修复 E2b 流式截断（openai 上游 → anthropic 客户端 SSE）

- 分支：`migration/fix-e2b-stream-pump-20261201`（自主头 `migration/colab-20261126 @ 1fd5fd3f4fe26ea3bc67529807b5320f84d71450` 切出）
- 主头未动、未合 main；未触碰 `tests/api-collection/**`、`harness/**`（只读复用，见 §1）
- 结论：**E2b 修复，全套件 8/8 PASS，无回归**（marker `NEWAPI-E2BFIX-DONE`）

## 0. 一句话

`src/protocol_convert.js` 的 `pumpConvertedSse()` 里，`pull(controller)` 每次只
`reader.read()` 一次就返回；当这次读取解析出 **0 个客户端帧** 时既不 `enqueue` 也不
`close`。workerd 连续两次空 pull 即判定 `Worker's code had hung` 并切断响应——正是
「openai `finish_reason` 帧（anthropic writer 只记 `stopReason`，不发帧）+ 紧随的
`data: [DONE]`（`makeOpenAIReader` 返回 `[]`）」这一对。补丁让 `pull()` 只在
**入队 ≥ 1 字节** 或 **EOF/错误** 时返回。

## 1. 复现（补丁前，真 workerd）

复现资产**只读复用** `migration/api-verify-d1-respdir-20261201`：`tests/api-collection/d1-verify-20261201.json`
（用例 `E2b-messages-openai-wire-stream`）与 `tests/api-collection/harness/upstream-mock.mjs`，
`git archive` 导出到 `/work/e2b-assets/` 使用，仓库内该路径零改动（本分支不含这些文件）。

> **为什么必须用 workerd 而不是仓库自带的 Node harness**：`harness/gateway.mjs` 是
> 直接 `worker.fetch()` 的 Node 宿主，Node 的空 pull 不会触发看门狗，所以该 harness 下
> E2b 本来是完整的（§3 实测证明）。故障面只在 workerd 的调度语义下存在，故复现/回归
> 走 `wrangler dev`（真 workerd + 本地 D1）。
> 端口：网关 `8887`、上游 `8812`（d1verify-r3 已占 8787/8811，故平移偏移，配置等价）。
> 详见 `reports/e2b-repro-20261201/repro-env.md`。

补丁前实测（`before-probe.json`、`before-E2b-body.sse`、`before-wrangler-hung.log`）：

```
POST /v1/messages  {model: gpt-4o-mini, stream: true}   →  openai 通道
HTTP 200, 514 字节, curl 退出码 18
curl: (18) transfer closed with outstanding read data remaining
出帧: message_start / content_block_start / content_block_delta  ← 到此为止
缺帧: content_block_stop / message_delta / message_stop
wrangler.log: ✘ Uncaught Error: The Workers runtime canceled this request because it
  detected that your Worker's code had hung and would never generate a response.
```

同套件其余 7 例（E1a/E1b/E2a/E3a/E3b/E4/E5）补丁前即 PASS、`curl` 退出码 0 →
缺陷只落在「openai 上游流 → anthropic 客户端」方向。

## 2. 补丁（单文件、单函数，`src/protocol_convert.js`）

语义 diff（`git diff -w`）三处，约 15 行实质改动；其余为循环体缩进随移：

| hunk | 位置 | 说明 |
|---|---|---|
| ① | `pull()` 开头 | 去掉 `if (closed) return;` 的单次返回，改为 `while (!closed) { … }` 包住「读 → 解析」全过程；`closed` 仍是最外层退出闸（`cancel()` 会在 await 期间置位，循环条件与 await 后的 `if (closed) return;` 双重兜底）。 |
| ② | 行解析循环 | 新增 `let enqueued = 0`，逐帧 `enc.encode(f)` 只算一次（复用同一 `Uint8Array` 再过 `controller.enqueue`），按 `bytes.byteLength` 累加实际入队字节数。 |
| ③ | `pull()` 末尾 | 新判据 `if (enqueued > 0) return;`：本轮 chunk 只要产出 1 字节即满足 pull 契约返回；产出 0 字节则**继续读下一 chunk**（空帧被内循环吸收）。 |

不变的部分（逐条确认过，语义零漂移）：
- `chunk.done` 分支：末行无换行的补投递、`finish()` 尾帧、`settle()`、`controller.close()` 全保持原样；
- 上游 `reader.read()` 抛错分支：仍先 flush `finish()` 尾帧、`settle()`、`controller.error(e)`；
- `cancel(reason)`：仍 `closed = true` + 取消上游 reader + `settle()`；
- 返回的 `Response` 头（`text/event-stream`、`no-cache`、`x-accel-buffering: no`）不变；
- `start()` 仍只取一次 `getReader()`（不重订阅）。

为什么不会阻塞流：空 pull 期间 `pull()` 挂在 `await reader.read()` 上——这是**合法的待决 I/O**，
workerd 的 hung 判定针对的是「pull 返回了但一个字节都没入队且源未关闭」，不是「await 上游中」。
因此吸收循环既不改变首字节时延（首帧照常立即入队即返回），也不影响背压（每次仍只入队一轮读取产出的帧）。

## 3. 修复前后证据对照

### 3.1 真 workerd（`wrangler dev`，端口 8887）

| 用例 | 补丁前 | 补丁后 |
|---|---|---|
| E2b（openai 上游 → anthropic 客户端，stream） | **200 / 514B / curl 18 / 缺 3 个终止帧 / workerd hung** | **200 / 775B / curl 0 / 6 帧齐全** |
| E2b 分片变体（半行拆分 + 连续 2 个 `finish_reason` 空帧 + `[DONE]`） | 200 / 623B / curl 18 | 200 / 884B / curl 0（`FRAG_`+`OK` 拼接正确，无重复/丢帧） |
| E1a / E1b / E2a / E3a / E3b / E4 / E5 | 全 PASS（curl 0） | 全 PASS（curl 0），字节数不变 |

补丁后 E2b 全帧（`after-E2b-body.sse`，775B）：

```
event: message_start        → message_start
event: content_block_start  → content_block_start
event: content_block_delta  → content_block_delta "OAI_STREAM_OK"
event: content_block_stop   ← 补丁前缺失
event: message_delta        ← 补丁前缺失（stop_reason: end_turn）
event: message_stop         ← 补丁前缺失
```

稳定性：连续 6 次 E2b 均 `775B / curl 0`；补丁后的 wrangler 日志中 `had hung` 计数 **0**
（补丁前同一实例内 4 条）。因果检验采用「临时回退文件 → 重测 → 恢复」，回退期两用例均复现
`curl 18`（514B / 623B），恢复后（文件 sha256 `5ac8575c…`）两用例均 `curl 0`。

### 3.2 Node harness（`harness/gateway.mjs`，1671 验证口径）补丁前 vs 补丁后

同一套件、同一 collection，分别在「base 版 `protocol_convert.js`」与「补丁版」下跑，
**8/8 全 PASS 且逐用例字节数完全一致** → 证明 (a) 该方向在 Node 下本就完整（与已知事实吻合），
(b) 补丁对 Node 语义无任何影响：

| 用例 | 补丁前 字节 / curl | 补丁后 字节 / curl |
|---|---|---|
| E1a | 380 / 0 | 380 / 0 |
| E1b | 918 / 0 | 918 / 0 |
| E2a | 317 / 0 | 317 / 0 |
| E2b | 893 / 0 | 893 / 0 |
| E3a | 86 / 0 | 86 / 0 |
| E3b | 606 / 0 | 606 / 0 |
| E4 | 2361 / 0 | 2361 / 0 |
| E5 | 190 / 0 | 190 / 0 |

请求方向同样无漂移：harness 的 `/up/__seen` 记录 7 条「网关→上游」wire 请求，
补丁前后**逐字节一致**（`upstream-wire-before-after.json`：`identical: true`）。

> 注：E3a 在 Node harness 下 86B、在真 workerd + `upstream-mock.mjs` 下 451B——因为
> `gateway.mjs` 内置的 mock 不实现 `/v1/responses`（走 404 分支）。这是 harness 差异，
> 与本次补丁无关（补丁前后一致）。

## 4. 回归表

### 4.1 端到端（真 workerd，`wrangler dev` + mock 上游 8812/8813）

| 用例 | 断言 | 结果 |
|---|---|---|
| E1a 非流 claude→anthropic 通道 | 200 + body | PASS |
| E1b 流式 claude→anthropic 通道 | 200 + `chat.completion.chunk` + curl 0 | PASS |
| E2a 非流 gpt→openai 通道 | 200 + body | PASS |
| **E2b 流式 gpt→openai 通道** | **6 个 anthropic 帧齐全 + curl 0** | **PASS（修复目标）** |
| E3a responses 直通（openai 通道） | 200 | PASS |
| E3b responses←anthropic 通道转换 | 200 | PASS |
| E4 `/api/models/square_usage`（admin） | 200 + 结构 | PASS |
| E5 `/api/status` | 200 | PASS |
| E2b 分片变体（自建 mock 8813） | 6 帧齐全 + 文本 `FRAG_OK` + curl 0 | PASS |

### 4.2 既有单测/脚本（`node tests/*.mjs`，每个 timeout 180s，rc=0 且末行无 failed）

核心面（15 个）：`test_protocol_convert`(35)、`test_sse`(13)、`test_completions`(35)、
`test_gemini`(36)、`test_reasoning_effort`(24)、`test_respdir_registry`(2)、
`test_responses_claude_first_user`(12)、`test_responses_input_file`(18)、
`test_responses_compaction`(7)、`test_gap010_responses_ws`(24)、`test_channel_adapter`(16)、
`test_gap054_relay_pipeline`(13)、`test_endpoint_types`、`test_schema_flatten`、
`test_usage_alias` —— **全绿**（`unit-regress-core.log`）。

扩展面（17 个）：`test_usage`(29)、`test_billing`(16)、`test_retry`(35)、`test_model_limit`(33)、
`test_pricing_sync`(41)、`test_safe_quota`(44)、`test_gap056_preagg`(8)、`test_square_usage`(18)、
`test_gap032_route_matrix`(9)、`test_gap023_access_tokens`(10)、`test_channel_types`(12)、
`test_moderations`(26)、`test_embeddings`(22)、`test_audio`(26)、`test_images`(31)、
`test_gap005_channel_azure`(24)、`test_gap057_route_diff.py`(OK) —— **全绿**；
`test_gap034_token` 首轮 rc=1，原因是它是**黑盒 HTTP 测试**、需要实例内已有 `admin`/`demo`
夹具（失败点在 `/api/user/login`，与本次改动无关）。在本地实例补种夹具后 **19/19 PASS**
（`unit-regress-gap034-with-fixtures.log`）。

## 5. 未验项（明确标注）

1. **未跑全量 `npm run test:unit`**（约 150 个脚本串行，且其中多个需要 `GAP_E2E_BASE`
   外部实例）；本 lane 只覆盖上表 33 个与本改动相关的脚本。改动面为 `protocol_convert.js`
   单个函数，未触及其它模块。
2. **未在真 Cloudflare（生产 D1/KV/R2）上验**：所有证据来自 `wrangler dev` 的本地 workerd
   + 本地 D1（miniflare 持久化）。生产环境 workerd 版本差异可能改变 hung 判定阈值，
   但补丁是「按契约不再空返回」，与阈值无关。
3. **未跑 1671 侧的原生验证复跑**（按任务要求：已知事实不重跑取基）；本次在本地重建了
   等价复现（514B / curl 18 / hung 日志逐条吻合）。
4. **E3a 的 Node-harness 分支**未达与 workerd 同口径的字节面（harness 内置 mock 缺
   `/v1/responses`），属资产差异，未修（禁止改 `harness/**`）。
5. 未验证「上游长时间无输出（>90s 静默心跳）」场景：吸收循环会挂在 `await reader.read()`，
   按 workerd 文档属合法待决 I/O；但本 lane 未做 90s 以上的静默压测。若上游完全静默，
   网关侧仍由 `src/index.js` 的 SSE 空闲超时（本环境 `SSE_IDLE_TIMEOUT_MS=120000`）兜底。

## 6. 回滚点

- 回滚到补丁前（即本轮唯一代码改动之前）：`git revert <fix commit>` 或直接
  `git checkout 1fd5fd3f -- src/protocol_convert.js`；补丁只落在 `src/protocol_convert.js`
  一个文件、`pumpConvertedSse()` 一个函数，无 schema/配置/依赖变更，回滚无副作用。
- 分支上的三段提交可分别独立回滚：
  1. `c880424` 检查点（仅报告占位）
  2. `4f2b88f` 复现证据（`reports/e2b-repro-20261201/**` + `scripts/e2b-stream-pump-probe.mjs`）
  3. `7690d96` 补丁（`src/protocol_convert.js` + `scripts/e2b-fragmented-upstream.mjs`）
  4. 本报告 commit（`reports/fix-e2b-stream-pump-20261201.md` + 证据补充）
- 回退已知代价：E2b（openai 上游 → anthropic 客户端流式）会重新截断在
  `content_block_delta`，`curl` 退出码 18，workerd 报 `had hung`。

## 7. 复现/回归命令（本 lane 实测可重跑）

```bash
# 上游 mock（只读复用 harness 资产，端口 8812）
UP_PORT=8812 node /work/e2b-assets/tests/api-collection/harness/upstream-mock.mjs
# 分片变体 mock（本分支自带）
node scripts/e2b-fragmented-upstream.mjs          # 端口 8813
# 网关（真 workerd）
./node_modules/.bin/wrangler dev --local --port 8887 \
  --var SSRF_ALLOW_PRIVATE_IP:1 --var SSRF_ALLOWED_PORTS:80,443,8080,8812,8813
# 8 用例探针（curl 子进程，输出 http/bytes/curl 退出码/帧标记）
BASE=http://127.0.0.1:8887 KEY=<dummy-key> ADMIN_COOKIE=<session> \
  node scripts/e2b-stream-pump-probe.mjs
```

## 末段：`git ls-remote` 实测

```
$ git ls-remote origin migration/fix-e2b-stream-pump-20261201
7690d96…  refs/heads/migration/fix-e2b-stream-pump-20261201
```

（上行为写本报告时分支头的实测值 = 补丁 commit `7690d96`；本报告 commit 推送后的实测头
见 §末段补录，两者之差仅为文档提交，代码树不变。marker: `NEWAPI-E2BFIX-DONE`）

### 末段补录：报告 commit 推送后实测

```
$ git ls-remote origin migration/fix-e2b-stream-pump-20261201
f4c7a3058db29819f871635d68e178a36a6a838b	refs/heads/migration/fix-e2b-stream-pump-20261201
```

该头 `f4c7a30` = 本报告中「根因/补丁/证据/回归」全量内容所在 commit（其父为补丁
commit `7690d96`、复现证据 `4f2b88f`、检查点 `c880424`）。本节之后的提交**仅**追加
这段实测记录（纯文档，代码树 `src/protocol_convert.js` sha256 保持
`5ac8575c4cf5bdbe2e8df3483c9b6a09d3c338461d0ee2a14b930355bed16618`），
因此分支头 = 本文件所在 commit，可用 `git ls-remote` 直接核对。

marker: `NEWAPI-E2BFIX-DONE`
