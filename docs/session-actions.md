# session 用 GitHub Actions 跑（替代 Colab 租约）

## 形态
`workflow_dispatch` 派发 `.github/workflows/session.yml` → runner 内
`scripts/session_actions/run_session.py` 执行（smoke/pi）→ artifact
`session-<task_id>`（envelope.json + transcript.log + patch.diff）回 bridge。
bridge 只认 envelope verdict 闭集 `smoke_ok|done|blocked|failed`。

## cozzy 账号
workflow 随仓同步到 cozzy1141/bridge fork 后，派发/并发/计费走 cozzy 账号：
`python3 scripts/session_actions/dispatch.py --repo cozzy1141/bridge --task-id <行id> --task-ref <仓内任务书路径> --mode pi`
注意：cozzy fork 为私有仓，Actions 分钟计入其免费额度（私有仓 2000 分钟/月量级），
长 session 须算预算；stickland1101/bridge 公开仓分钟免费。secret
`SESSION_PI_API_KEY` 在实际派发仓的 Actions secrets 配置，缺失 pi 模式 fail-closed。

## 边界
- 输入只带 task_id + 仓内指针，禁带密钥与全文任务书（日志可见）。
- runner `contents: read`，pi 改动以 patch.diff artifact 回 bridge 审后落分支，不直推。
- job 上限 350 分钟，单 task_id concurrency 排队不取消。
- 状态不跨 run 持久化：续作靠 task_ref 指针 + envelope/patch 回灌新 run。

## Colab 关闭衔接
供给面切 Actions 后，Colab ensure 连续启动可关：keeper 派发改 dispatch.py，
在飞租约自然回收；回滚 = 重新启用 ensure。真行验收 = 一次 pi 模式 run
envelope done + patch 落分支 green-gate 绿。

## 单 job 多 pi 并行 + TDD 全程 runner 内
`parallel` 输入 1-32：单 job 内多 pi 并发（50-100MB/个，瓶颈 CPU/API 并发非内存），
红绿蓝全程 runner 内跑、envelope artifact 回。`mode=canary` 扫 1/2/4/8/16/32 档量吞吐甜点；
本地 smoke 为 GIL CPU 负载吞吐近乎持平，真 pi 为 API IO 负载须在 runner canary 实测甜点。
