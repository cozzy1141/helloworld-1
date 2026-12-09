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
- bridge `internal/relay/relay.go:693` `verifyLeaseInFiles` 收紧：
  LeaseFilesByName 路径不再只看 ID——具名槽位注册须条目
  `Backend==注册名 && ID==lease` 且活跃才放行，跨槽组合拒绝原因
  「lease 标识与活跃租约不符」；`:626` `verifyLease` 对未被策略
  枚举的槽位名全组严格扫描兜底，`:204` `allowedName` 新增
  `leaseBackedName`（`:243`）：租约文件里有 Backend==name 活跃条目
  即放行（仍须过 HMAC 验签 + 上述绑定校验）。
- 19018 目标选择：改名本身即恢复选择语义——每槽位有独立策略名与
  独立后端端口（slot0=19018），bridge backends.json 生成每槽位候选，
  sched 按候选名绑租约、按端口采样健康（`internal/sched/colab.go`
  准入段对 `c.Name`/`lease.Backend` 双名查 ExecutorDead），
  runner-up 轮换走既有 `fallbackLeaseKind`/`HealthyPoolLeaseKind`
  池兜底。异名不再顶替，死亡标记按名隔离，一台断开不再殃及同组。
- 单租约等价：只有一台时，注册名由 `kaggle` 变为
  `kaggle-balsercamps`（端口不变仍是 19018），relay/check 行为面
  （token 验签、单次 nonce、隧道转发）逐字不变；env/secrets 通道
  无 lease_id 时仍回退 `kaggle`，与旧行为一致。
- 遗留兼容（保留路径，明示收紧计划）：共享名
  `colab`/`kaggle`/`kaggle-probe`/`modelscope` 仍走旧 4:1（只豁免
  Backend==name，ID==lease+活跃仍必备，见 relay.go:196
  `legacySharedTunnelNames`）。旧 kernel 在部署窗口内继续可用；
  部署车道摘掉 kaggle/kaggle-probe 通用策略、确认无旧名注册流量
  后，删该集合中的 kaggle 两名即完成迁移收紧。
- 安全面：注册名/token/nonce 纪律不变——token 只走 claim 响应进
  serve 环境，不进 argv/emit（既有接线测试仍覆盖）；新派生只读
  公开字段 lease_id，错误信息不回显 claim 正文。

## 定向测试（新增，全部确定性、无 sleep 重试凑绿）

colab-lab：
- `tests/test_kaggle_bootstrap_register_wiring.py`：生产形态 lease_id
  派生（slot1/slot3/异账号异名、同槽后代同名）；两台租约经完整 claim
  接线得到不同 `-name` argv 且同 claim 重走同名；无 meta backend 但
  有 lease_id 时仍派生。既有 5 例中 2 例按新语义更新（通用 lease_id
  期望名、缺 backend 回退需同时无 lease_id）。
- `tests/test_kaggle_lease.py`：两侧 `register_name_from_lease_id`
  镜像恒等（含空串/通用 id）；起租约记录 Backend == 派生注册名且与
  lease 文件行 Backend/ID 一致；5 份槽位模板名/端口/lease_file 断言
  （slot0 端口 == 旧 executor-kaggle 19018）。
- 定向结果：两文件合计 `81 passed`。

bridge（`internal/relay/relay_perlease_test.go`，新增 4 例全 PASS）：
- 两槽位异名并发注册 Agents 共存、无 REGISTER-REPLACED；同名重注册
  对照组仍出现 REGISTER-REPLACED（行为未误伤）。
- 跨槽组合（kaggle-balsercamps-2+K1 / 反之）被拒且原因
  「lease 标识与活跃租约不符」；正确配对与同名重启重注册放行。
- 动态名：策略只枚举槽位 1 时，槽位 2 凭活跃条目放行、无条目名字
  白名单拒绝；遗留名 kaggle/kaggle-probe 绑任意槽位活跃租约仍放行、
  ID 不符仍拒绝。既有 4:1/MS/Colab 矩阵与 relay lease 测试不变全绿。
