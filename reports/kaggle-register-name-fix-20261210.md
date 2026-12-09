# Kaggle 每租约唯一注册名修复报告（2026-12-10）

- 车道：Kaggle per-lease unique registration-name fix，**branch-only**：
  不合入 main、不部署、不改任何 agent spec。
- 落地后端（实际执行面）：Kaggle 租约主机 hostname `001f05d4615e`，
  pwd `/work/bridge`；双仓克隆在该租约 `/tmp/work/src/{colab-lab,bridge}`，
  全部构建/测试只在此租约执行，控制面未跑构建。
- 分支：双仓均为 `fix/kaggle-register-name-20261210`。
  报告首段写入时分支头：colab-lab `36d0c1e`、bridge `cba0098`
  （ls-remote 双 rc=0 核对过；其后报告分段提交会继续推进 colab-lab 头）。
- Gate0：凭据就位后双远端 `git ls-remote` rc=0 自证（colab-lab
  `beba864`、bridge `497bc7e` 为 premise main 头）。

## 根因（premise main 代码行证据）

1. 注册名与租约无关：`kaggle/bootstrap.py:68-69` 默认名恒为 `kaggle`，
   `:252` claim backend 经映射表恒得 `kaggle`——dataset claim 里明明有
   `lease_id`（`<owner>/bridge-kaggle-<slug>-<slot+1>-<stamp>`），却只用
   作 runtime id，从不参与注册名派生。五台租约（同一启用账号
   balsercamps 的 5 个槽位）于是同名向 relay 18882 注册。
2. 控制面侧槽位身份本就唯一但被浪费：`harness/kaggle_lease.py:340`
   `backend_name(slug, slot)` 已按账号/槽位给出
   `kaggle-balsercamps{,-2,-3,-4,-5}` 并写入 lease 文件 Backend，
   但 bootstrap 不读它。
3. relay 同名顶替：bridge `internal/relay/relay.go:185` `allowedName`
   只认静态策略白名单；`:994` 同名新隧道顶替旧隧道并打
   REGISTER-REPLACED。五台同名轮流注册即每 2–33s 抖动一次，隧道反复
   被关、会话被冻（SIGSTOP），最终 `migration_exhausted`。
4. 旧校验放行同名：premise `:578` `verifyLeaseInFiles` 在
   LeaseFilesByName 路径 `requireBackend=false`，只看 ID 活跃不看
   Backend——同名注册各自的 lease 都合法，relay 无法区分五台。
