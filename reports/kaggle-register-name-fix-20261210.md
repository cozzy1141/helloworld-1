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

## 设计

注册名 = lease 文件 Backend = 控制面 `backend_name(slug, slot)`，三处同源：

- colab-lab `kaggle/bootstrap.py:79` 新增 `register_name_from_lease_id`：
  解析 claim `lease_id` 的 kernel slug 还原槽位名
  （`bridge-kaggle-<slug>-<slot+1>-<stamp>` →
  `kaggle-<slug>`/`kaggle-<slug>-<slot+1>`）；无法按生产形态解析时
  全串净化兜底（小写、非字母数字折为 `-`、前缀 `kaggle-`）。
  纯函数：无随机、无时间，同一租约重启同名，不同 slug/slot 不同名。
- `:266` `register_name_from_claim` 优先级改为 env `BRIDGE_NAME` >
  claim lease_id 派生 > claim backend 映射（仅 env/secrets 通道遗留）
  > 默认 `kaggle`。dataset 是 Kaggle 生产通道，其余通道不可达。
- `harness/kaggle_lease.py:348` 同名镜像函数；`:1267` 起租约记录的
  `backend` 改由 `register_name_from_lease_id(lease_id)` 派生（派生不
  出才回退 backend_name 口径），lease 文件 Backend 与注册名恒等。
  槽位唯一性由控制器保证：`_start_lease` 按空闲槽位起租约、接班也
  挑空闲槽位（`_start_successors` 的 `_holding` 扫描），并发租约
  slug/slot 组合必不重合；同槽后代同名只发生在前代退场之后。
- 槽位策略模板 `harness/relay-backends/kaggle-balsercamps{,-2..-5}.json`：
  kind=kaggle、relay 18882、lease_file 共用 kaggle-lease.json；
  slot0 沿用旧通用策略端口 19018，其余 19020–19023 独立端口
  （19019 留作旧 proxy_port 预留）。`relay_policy.reconcile` 会把模板
  装进策略目录，部署车道 apply 时生效。
