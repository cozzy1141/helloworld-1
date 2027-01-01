# session 用 GitHub Actions 跑（替代 Colab 租约）

## 形态
`workflow_dispatch` 派发或 push `feature-agent-test` 触发
`.github/workflows/session.yml`（push 时 inputs fallback
task_id=actions-lease-smoke/mode=smoke；workflow_dispatch 只认默认分支，
main 门面放不了 workflow，故 push 触发是租约入口）→ runner 内
`scripts/session_actions/run_session.py` 执行（smoke/pi）→ artifact
`session-<task_id>`（envelope.json + transcript.log + patch.diff）回 bridge。
bridge 只认 envelope verdict 闭集 `smoke_ok|done|blocked|failed`。

## cozzy 账号
单仓 cozzy1141/helloworld-1（公开），main 只放 helloworld.py 门面，
本项目主干在 `feature-agent-test` 分支，push 该分支触发 session workflow。
pi 经 gptload provider（https://load.stickland.top/v1，models.json
apiKey 写环境变量名 SESSION_PI_API_KEY，值走仓 secret），
defaultModel=deepseek-v4.1-flash。secret 缺失 pi 模式 fail-closed。
staging 单一真相 = 本目录，线上 session.yml 改动须回灌此处防分叉。

## 边界
- 输入只带 task_id + 仓内指针，禁带密钥与全文任务书（日志可见）。
- runner `contents: read`，pi 改动以 patch.diff artifact 回 bridge 审后落分支，不直推。
  patch 用 `git add -A && git diff --cached` 收集（含 untracked 新文件），
  envelope `files` 记文件清单。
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
