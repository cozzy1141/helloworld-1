# GAP-054 · `src/index.js` 拆分与 relay 骨架收敛（newapi，Colab / pi-remote）

## 第 0 步 · 工作区/分支核对

- `/work/newapi` 是完整 git 仓库（`.git`、`wrangler.toml`、`scripts/`、`schema.sql` 均在），无需 clone。
- 分支 `migration/colab-20261126`；本地 HEAD 与 `git ls-remote` 远端头同为 `a34e7bb7fce1a098cee5efbe494edf738b294847`。
- `git pull --ff-only origin migration/colab-20261126` → Already up to date；动手前 `src/index.js` 相对 HEAD 无本地改动。
- 转录核对：`/tmp/.pi/agent/sessions/` 中当前 `/work/newapi` 会话有两个：本会话（GAP-054，01:36 起）与 GAP-006 Vertex 会话（01:34 起）；旧的 GAP-025 会话（19:47 起）只提到“不要动 GAP-054”，没有在处理它。远端无 GAP-054 分支。无双派。
- GAP-025 的 `normalizeChannel()` 区域（`src/index.js:1541`）保持不动；`reports/iteration-025-channel-model-fields.md` 已读。
- 工作树里另有其它会话的未提交文件（`public/*` 删除、`reports/backtest-local.*`、若干 `src/*` 未跟踪文件）。提交时只 add 本 GAP 的路径，不覆盖他人改动；push 前 `git pull --rebase`，只解自己的区域。

## 第 1 步 · 重复段落对照表

行号基于动手前的 HEAD `a34e7bb`（`src/index.js` 共 7,574 行）。七个“简单 relay”处理器都复制了同一条流水线；chat/messages/responses/gemini 因 SSE/协议转换较复杂，不属于本 GAP 的收敛范围（骨架不动）。

| 处理器 | 起点 | 选渠道 | model_mapping | pool/key | 预扣 | bill/结算 | addLog | 差异点 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| `handleCompletions` | 5660 | 5690 | 5696–5702 | 5701–5717 | 5722 | 5745–5769 | 5758 | `channelSelectOptions('openai')`；usage 含 completion；日志 `补全: N条 xN`；SSE 回显 |
| `handleEmbeddings` | 5860 | 5904 | 5911–5917 | 5918–5934 | 5940 | 5965–5989 | 5978 | `engines` 选项；Gemini 原生向量分支；大响应流式透传；日志 `向量: N条`；completion=0 |
| `handleModerations` | 6093 | 6130 | 6136–6142 | 6141–6157 | 6161 | 6186–6210 | 6199 | 默认模型 `text-moderation-stable`；soft error；`x-newapi-moderation-*`；日志 `审核: N条` |
| `handleRerank` | 6280 | 6309 | 6315–6321 | 6320–6336 | 6340 | 6364–6391 | 6379 | `channelSelectOptions('rerank')`；`x-newapi-rerank-*`；日志 `重排: N条 top_n=N` |
| `handleImageEdits` | 6468 | 6503 | 6509–6515 | 6524–6532 | 6546 | 6552（显式 settle） | 6605 | multipart；无 upstream 直接 503（不先报 pool）；定价 plan 固定扣费；日志多 `协议: images/edits` 段 |
| `handleImages` | 6630 | 6664 | 6670–6676 | 6675–6691 | 6709 | 6737–6761 | 6749 | plan 固定扣费；大响应流式透传；日志 `尺寸/质量/图像` |
| `handleAudio` | 6892 | 6950 | 6956–6962 | 6961–6977 | 6998 | 7022–7059 | 7049 | speech/STT 分流；plan 固定扣费可按 audio usage 修正；日志 `语音/任务` |

完全一致的骨架（逐处约 80–110 行）：

1. `db.selectChannel(DB, model, group, null, channelSelectOptions(protocol))` → 解析 `channel.model_mapping` → `channel.base_url || env.UPSTREAM_BASE_URL` → `pool_exhausted` 503 → 无 upstream 时降为 `direct`。
2. 写四个 `headers['x-newapi-*']`（channel / upstream-model / group / group-ratio）。
3. `channelKeyForRelay()` → `keyLogSuffix()` → `upstreamKey = channel ? keySel.key || env... : env...`。
4. `billing.reserveForRelay()` → `reservationOpen` + `releaseReservation()`（仅打印各自前缀的 console.error）。
5. `bill()`：rateLease commit/fail → `pricing.computeQuota()`（图像/音频为固定 plan）→ `billing.settleForRelay()` → `db.addLog()`，日志模板只有中间一段不同。
6. 上游失败：`releaseReservation()` + `rateLease.fail()` + 原样透传 body、content-type、retry-after、request-id 信封。

收敛方案：`src/relay/pipeline.js` 抽出 `runRelayPipeline()`（步骤 1–5 + 共享错误/日志工具），每个协议一个 `src/relay/<protocol>.js` 保留自己的解析、校验、上游请求/响应与离线回显。`src/index.js` 保留同名的 `handle*` 包装函数、原有导入与路由接线（GAP-035 的静态断言因此继续成立）。只搬代码，不改判定顺序、错误文案、日志字段或计费。

## 实施与验证（小步提交前）

严格按“搬一段 → `node --check` → 相关单测 → 再搬下一段”执行；每次只动一个协议。

1. `src/relay/pipeline.js`（新增，231 行）
   - `runRelayPipeline()` 统一：选渠道 → `model_mapping` → upstream/base_url → `pool_exhausted` 503 → 无 upstream 时降 direct（image edits 用 `requireUpstream` 提前 503，并跳过 pool 检查）→ 四个 `x-newapi-*` 头 → `channelKeyForRelay()` / `keyLogSuffix()` / 多密钥 → `billing.reserveForRelay()` → `bill()`（commit/fail + 可选 plan 修正 + `settleForRelay()` + `onSettled` + `db.addLog()`）→ 返回 `releaseReservation()` / `bill()` / 渠道与 key 上下文。
   - `channelKeyForRelay()`、`keyLogSuffix()` 从 `index.js` 原样搬到此处（`keyLogSuffix` 的 `密钥: #N` 文案不变）。
   - 共享 `relayJsonError()` / `relayUpstreamErrorResponse()` / `relayLogDetail()`；后者仍以 `模型: … | 渠道: … | 分组: …(x…)` 开头，协议段/keyNote/note 顺序与原实现一致（image edits 的日志字段顺序单独保留）。
2. `src/relay/completions.js` → `node --check` + `test_completions`：35/35。
3. `src/relay/embeddings.js` → `node --check` + `test_embeddings` 22/22、`test_engines_embeddings` 12/12。
4. `src/relay/moderations.js` → `node --check` + `test_moderations`：26/26。
5. `src/relay/rerank.js` → `node --check` + `test_rerank`：22/22。
6. `src/relay/images.js`（generations + edits）→ `node --check` + `test_images` 31/31、`test_image_edits` 4/4。
7. `src/relay/audio.js` → `node --check` + `test_audio`：26/26。
8. `src/index.js` 的七个 `handle*` 只剩同名同签名包装器（相对父提交 `d7c255a` 为 114 行新增 / 1547 行删除；夹在旧 handler 之间的 6 个非 relay 辅助函数原样保留），把路由层已有的 `tokenModelAllowsModel(token.model_limits, model)` 结果作为 `deniesModel` 注入；GAP-035 要求的 `!tokenModelAllowsModel(token.model_limits, model)` 仍在每个入口调用点，静态测试 36/36 通过。此举只改变 whitelist 决策的传递方式，不改变判定本身；协议模块接到的仍是同一布尔结果。
9. `tests/test_gap054_relay_pipeline.mjs`（新增并挂进 `package.json` 的 `test:unit`）：最终 13/13。校验共享模块存在、七个包装器签名不变、协议模块内不再出现 `selectChannel` / `reserveForRelay` / `addLog` / `channelKeyForRelay`、夹在旧 handler 之间的辅助函数与 GAP-025 `normalizeChannel` 委托未被破坏、协议模块的 `json()` 等调用有对应导入，并锁定错误信封、上游透传头与 consume 日志文案。最后三条检查正是回测暴露的问题的回归护栏（见下）。
10. 回归集合：`test_retry` 35/35、`test_sse` 13/13、`test_channel_keys` 35/35、`test_gap025_channel_fields` 17/17、`test_gap035_model_whitelist` 36/36。全量 `npm run test:unit` 在 `test_gap023_pat_wiring` 处因没有监听 8787 的 worker 而中断（与 GAP-025 记录一致，非本 GAP 引入）；该测试之前的全部用例通过，其后受影响协议已逐项单独跑过。

行为未变的逐项核对点：

- 校验顺序与错误：请求体/字段校验 → `isKnownModel` → 模型白名单 → 渠道/密钥/预扣；错误状态码、type、code 文案保持原样（unknown model=400、whitelist=403 permission_error、upstream=502 api_error、no channel=503渠道/区域受限）。
- 计费：chat/completions/embeddings/moderations/rerank 用 `pricing.computeQuota()`；images/audio 用原 plan 固定 quota（audio 上游 usage 修正路径保留），结算后响应头 `x-newapi-*` 与 consume 日志字段不变；失败路径仍 `releaseReservation()` + `rateLease.fail()`。
- 上游：URL、method、headers、body（含 `model_mapping` 覆盖、`n=plan.count`、multipart edits、`response_format`）、soft error 判定、大响应流式阈值、retry-after 与 request-id 透传均未改。
- 路由与导出：`src/index.js` 的 `fetch` / `test` 入口、所有 `handle*` 名称与参数顺序、GAP-025 的 `normalizeChannel()` 委托均保持原样；没有新增 API 或业务规则。

## 回测（提交检查点后执行）

- **检查点序列**（均先提交/推送再回测；`git ls-remote` 每次核对远端头一致）：
  `f4d878e` 主体拆分 → `d10f91c` 修 billing facade 导入 → `a1f0bba` 恢复被误删的共享辅助函数
  → `83d2ebf` 修静态测试里的正则转义 → `03e7b8b` 补 completions 的 `json` 导入、修 audio 的
  quota context 路径。GAP-006 的 `6ce371e` / `d7c255a` 是主体的父提交，Vertex 相关文件未被触碰。
  主工作树有其它会话的未提交文件，`git pull --rebase` 因此拒绝执行，但远端头未前进，
  本地提交始终直接叠在远端头上，push 全部为 fast-forward，无 force push。
- **隔离环境**：`git worktree add --detach /tmp/gap054-wt 03e7b8b`（只含已推送 checkpoint，
  另复制主仓库原有的未跟踪基础模块），独立 `--persist-to /tmp/gap054-wrf-state`、
  全新 `schema.sql` + `scripts/seed.py` 种子，`wrangler dev --port 8831 --ip 127.0.0.1`
  （非 8787，未触碰并行会话实例）。`.dev.vars` 为 worktree 内 gitignored 临时文件：
  `GITHUB_CLIENT_SECRET` 假值、`GITHUB_OAUTH_MOCK=1`、`EMAIL_VERIFY_ENABLED=true`、
  `EMAIL_MOCK=1`、`JWT_SECRET=dev-only-insecure-secret-change-me`。启动日志中
  `will always be undefined` 导入告警为 0。
- **作废尝试（均为最终检查点之前，已丢弃）**：
  - `890/1003`（当时总数 1001）：`estimateTokens is not defined` —— 删除旧 handler 时误删了夹在
    `handleImages`/`handleAudio` 之间的 6 个共享辅助函数；已原样恢复。
  - `978/1003`：新增 8 个 audio + 7 个 completions 失败 —— `json is not defined` 与
    `ctx.audio.settledQuota`（plan 上下文实际在 `ctx.plan.audio`）；均已修复并加静态护栏。
  两次尝试都使用当时最新的已推送 checkpoint + 全新种子，未污染最终回测。
- **权威回测**：`python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8831`
  → **993/1003 passed**，failed 10，skipped 0，与同步基线完全一致。

  | 失败组 | 条目 |
  | --- | --- |
  | pxr（9） | previous_response_id reaches a same-wire Responses channel; Responses object echoes previous_response_id; chained request is billed once (consume log written); stateless cross-wire conversion rejects previous_response_id (400); the same cross-wire call without the reference reaches the channel; rejected stateful conversion writes no consume log; soft error is rendered in the client protocol envelope; unpriced model admitted when its channel names it (no offline echo); unpriced model request is billed |
  | gemini-stream（1） | fragmented functionCall args reach chat as one call |

  新增失败 0，缺失基线失败 0；未做业务/路由/计费语义改动，无新功能。
- **收尾**：停止 `:8831` 隔离实例（仅本会话进程），清理临时 worktree / D1 状态 / `.dev.vars`；
  `reports/backtest-local.json|md` 仅在隔离 worktree 内更新，不覆盖其它会话在主工作树的未提交改动。
  未提交任何密钥或凭据，未改动 `main`。

GAP-054-DONE
