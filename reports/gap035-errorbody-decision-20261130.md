> **[落档注记 · Q389 · 2026-12-03]** 本文按 blob 原文取自带 `migration/gap035-errorbody-decision-20261130`（提交 `ed9cba21fc8a881a125f145ac4f17a016a63930e`）`reports/gap035-errorbody-decision-20261130.md`，逐字保留原文、未改动任何结论；末行 marker `NEWAPI-GAP035-ERRORBODY-DONE`。本次仅追加本注记行，正文一字未删。

# GAP-035 A10 错误体决策留痕 · 2026-11-30

- **状态：待用户确认**。本报告只给出一个推荐结论，不冒充用户已决定；用户确认前不得据此改实现。
- lane：doc-only，可与合并 lane 并行；分支 `migration/gap035-errorbody-decision-20261130`；末行 marker `NEWAPI-GAP035-ERRORBODY-DONE`。
- 边界：改 `package.json:11` = 否；`src/**` = 否；不改测试、不跑全量门禁、不合 main、不 force-push；只新增本报告一个文件。
- 取数方式（只读、浅单分支；未全量 fetch、未无 `--single-branch` 的 fetch）：
  - 1376：`git clone --depth 1 --single-branch --branch migration/queue-reaudit-20261130 <url> /tmp/gap035-reaudit-read`，HEAD `ec2c391d9de4dee1aa3f3da0918b7ffab4b40aa0`，读 `reports/queue-reaudit-20261130.md` §N4（第 87–91 行）。
  - 1364：`git clone --depth 1 --single-branch --branch migration/gap035-e2e-20261130 <url> /tmp/gap035-e2e-read`，HEAD `da009f1ccf390c39c833ad67d9b03c0c7643b06c`，读 `reports/iteration-gap035-e2e-20261130.md`。
  - 旧记录：`reports/iteration-035-model-whitelist.md:185`（原文见 §5）、同报告 §1 第 23 行、`reports/iteration-035-relay-entry-done.md:27-29,70`。

## 1. A10 事实经过（403 回显被拒模型名）

1. **上游行为**：上游 `middleware/distributor.go:70` 在统一判定点拒绝时使用 `MsgDistributorTokenModelForbidden`（403，错误文案回显被拒的模型名）；空名单落到 `MsgDistributorTokenNoModelAccess`（见 `iteration-035-model-whitelist.md:18,22-23`，上游锚点 `185e1e5`；1376 §1 第 39 行另锚定 `middleware/distributor.go:57-70,589`）。A10 即“本地是否也要把被拒模型名放进 403 错误体”。
2. **本地既有决定**：`iteration-035-model-whitelist.md:23` 已把“403 语义”列为有意分歧：本地沿用各协议既有外壳（`embErr`/`modErr`/`rrErr`/`imgErr`/`audioErr` 等）与固定文案 `'model not allowed for this token'` + `permission_error`，理由是“保持本地既有错误体不变（改错误体会打断既有客户端断言，非本任务范围）”。同报告 `:185` 把“错误体对齐上游”记为需单独评审。
3. **relay 入口批次复核**：`iteration-035-relay-entry-done.md:27`（A8）保持本地 403 错误体 = PASS；`:29`（A10）403 回显被拒模型名 = **FAIL（明确不采纳）**；`:70` 再次写明不采用上游的“403 回显模型名”。GAP-035 本体以 `GAP-035-DONE` 收口。
4. **现头错误体表现**：本地 403 只说固定文案，不回显被拒模型名。OpenAI 系外壳为 `{ "error": { "message": "model not allowed for this token", "type": "permission_error" } }`（如 `src/relay/embeddings.js:45`、`src/relay/completions.js:38`、`src/index.js:5768`，共用封装 `src/relay/pipeline.js:63`）；Anthropic 系用 `ERR.PERMISSION`（`src/index.js:6154`，封装 `src/anthropic.js:46-47`），Gemini 系用 `PERMISSION_DENIED`（`src/index.js:7065`，封装 `src/gemini.js:102-108`），MJ 走 `mjError(..., 403)`，任务/WS 走各自外壳（`src/tasks/service.js:138`、`src/responses_ws.js:635`）。部分入口经 `relayErrorEnvelope` / `messageWithRequestId` 把 correlation id 作为 message 后缀或 `error.request_id` 暴露（`src/index.js:2137-2142`、`src/request_id.js:76-80`）；这与“是否回显模型名”是两件事。
5. **1364 e2e 证据**：分支 `migration/gap035-e2e-20261130 @ da009f1` 的真实 key 活体验证已 DONE（`reports/iteration-gap035-e2e-20261130.md` 末行 `NEWAPI-GAP035-E2E-DONE`）：Q1-02/Q1-04/Q1-05/Q1-06、Q2-02/Q2-05/Q2-06 及 Q3-deny 的 8 个执行入口（chat/responses/messages/completions/embeddings/moderations/rerank/images）全部返回 403 `type=permission_error`、`msg=model not allowed for this token`（多数响应另带已脱敏的 request id）。新脚本 32/32、既有活体脚本 33/33、单测 47/47 + 33/33，均通过。该轮未配置外部 provider，允许分支走仓内 offline echo；白名单闸门在渠道选择之前，因此这些结果只证明**判定语义**与本地错误体现状，不构成 A10 的决议。
6. **结论口径**：GAP-035 的 DONE 指判定统一/接线/活体验证完成；A10 是遗留的**客户端可见文案**决策点，1376 §N4 要求单独留痕，不能从 e2e DONE 推断为“用户已同意对齐”。

## 2. 两个选项逐条对比

| 维度 | 选项 A：维持本地外壳（当前状态） | 选项 B：要求上游对齐（403 回显被拒模型名） |
| --- | --- | --- |
| 客户端可见文案 | 不变：固定 `'model not allowed for this token'` + `permission_error`（部分入口带 request id 后缀/字段） | 变更：403 文案改为包含被拒模型名，沿用上游 `MsgDistributorTokenModelForbidden` 语义 |
| 与上游一致范围 | 判定函数语义已对齐（`tokenModelAllowsModel` 移植上游 `TokenModelLimitAllows`），错误体仍为有意分歧；trim 分歧另有论证（`iteration-035-model-whitelist.md:49-51`） | 判定 + 错误体字面一致；排障时可从错误直接看出哪个模型被拒 |
| 兼容性代价 | 零：既有客户端断言、回测的 7 条“白名单拒绝”断言、e2e 的 403 文案断言均无需改 | 需同步修改依赖固定文案的客户端/SDK 预期与测试断言；对外是破坏性文案变更，第三方客户端可能解析 `message` |
| 实现代价与范围 | 无需改动，已由 1364 验证 DONE | 必须改 `src/**` 的多个协议错误封装（OpenAI/Anthropic/Gemini/MJ/任务/WS 等）或引入统一错误体层；涉及 13 处判定入口对应的多套外壳，回归面显著大于 GAP-035 本体 |
| 验证代价 | 现有 47/47 + 33/33 + 32/32 + 33/33 证据继续有效 | 需新增/改写单测与活体 e2e 断言，并重跑全量 `test:unit`/回测门禁；与合并 lane 的 `package.json:11` 热点冲突风险上升 |
| 信息暴露 | 不向调用方回显被拒模型名，错误体仅为通用拒绝说明 | 回显模型名（调用方已通过 token 鉴权，但内部模型标识/配置细节进入客户端可见文案与日志） |
| 排期与流程 | 本 doc-only lane 即可闭环 | 本 lane **只能记录**，不能实现；须另开包含 `src/**` 的后续 lane，且不得在本 lane 改实现 |
| 主要收益/主要风险 | 收益：零回归、零排期风险；风险：保留一处与上游的文案分歧 | 收益：严格 parity、错误信息更可诊断；风险：文案破坏性变更 + 跨协议实现与回归代价 |

## 3. 单一推荐结论（待用户确认）

**推荐：选项 A —— 维持本地 403 错误体外壳，不要求与上游错误体字面对齐。**

- 标注：**待用户确认**；以上仅为本 lane 的推荐，用户尚未作出决定，任何实现动作须等确认。
- 理由：GAP-035 的功能目标（统一判定语义、全部 relay 入口覆盖、活体验证）已由 1364 完成；A10 只影响客户端可见文案，历史评审（A8/A10、`iteration-035-model-whitelist.md:23,185`）已指出改文案会打断既有断言，而选项 B 需要跨协议改 `src/**` 并重跑门禁，代价/风险大于可诊断性收益。
- 若用户改选选项 B：本 lane 只记录该选择，**不修改任何实现**；须另开包含 `src/**` 的后续 lane 逐协议改错误体并补测试/回测，且该 lane 不得与本 lane 的 doc-only 边界混用。

## 4. 对旧记录的显式 supersede

- 被取代的旧行：`reports/iteration-035-model-whitelist.md:185` 原文：`3. **错误体对齐上游**（403 回显被拒模型名）：会改变现有客户端可见文案，需单独评审。`
- 本报告 §3（第 35 行）给出的“维持本地外壳（待用户确认）”结论**取代该行的“需单独评审”状态**：A10 已从开放式评审项收敛为本 lane 的单一推荐 + 用户确认门，后续引用请指向 `reports/gap035-errorbody-decision-20261130.md:35`（§3）及本报告末行 marker `NEWAPI-GAP035-ERRORBODY-DONE`，不再以该旧行作为待评审入口。
- 本 lane 只新增本报告一个文件，旧文件未改；`iteration-035-relay-entry-done.md:29` 的 A10“FAIL（明确不采纳）”仍是当时批次的历史验收事实，但其“独立评审项”的未决状态由本报告收口。

## 5. 边界声明

- 未改 `src/**`、未改 `package.json:11`、未改测试文件、未跑全量 `test:unit`/backtest、未合 main、未 force-push、未部署。
- 只产生本小文本报告，无 parquet、无本地大文件；分支 `migration/gap035-errorbody-decision-20261130` 只提交这一个新增文件。

NEWAPI-GAP035-ERRORBODY-DONE
