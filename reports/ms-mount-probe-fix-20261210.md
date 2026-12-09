# MS 租约挂载探针修复（2026-12-10，branch-only）

## 落点与 Gate0（原样）
- hostname=`001f05d4615e`；pwd=`/work/colab-lab`（executor/租约面，非控制面）。
- 实际落点后端：本会话 executor 容器（`001f05d4615e`，/work/colab-lab），
  代码克隆、构建与测试均只在此面执行；控制面仅见于 workspace 元数据，
  未在其上构建/测试。控制面 hostname=`hcss-ecs-47d5`（仅元数据对照）。
- Gate0 原命令：mkdir+cp /work/credstage/.git-credentials+chmod 600+
  git config --global credential.helper store 后 ls-remote 验 rc。
- 结果：`git ls-remote https://github.com/stickland1101/colab-lab.git` rc=0，
  HEAD/main=`beba86471a811c7d4e9c63a2e9ef31defa68fb17`；未从租约文件推断远端。
- 分支：`fix/ms-mount-probe-20261210`（自 main beba864 切出，branch-only；
  禁合入 main、禁部署、禁改任何 agent spec，全程遵守）。

## 背景（用户实测证据，2026-12-10）
- MS 租约 g40（01:14）与 g41（02:06）两次同型：平台 running、控制器
  lease active、`probe_failures=0`，但 relay 后端 `modelscope-cn-stickland`
  空载无执行端挂载、19019=503；人工 stop 冷启动新代 ~60s REGISTER 恢复。
- 复发间隔约 47 分钟；根因方向：探针只查平台状态，不查 relay 挂载/服务面。

## 探针盲区（main beba864 行证据，harness/modelscope_lease.py）
- L1992 仅 `api.status(space)` 取平台状态；本站内 grep
  `mount_probe|read_relay_target_evidence|read_backend_health` rc=1（无命中）。
- L1993-2002：仅平台轮询抛异常才 `probe_failures+=1`，达上限才判死。
- L2005-2006：轮询成功即 `probe_failures=0, degraded=False` 无条件清零。
- L2027-2044：platform=running 直接晋升 active / 记 EVENT_ACTIVE|ALIVE，
  不验证 app 7860 服务面、不验证 relay 挂载、不验证 serve 心跳。
- L2050-2060：register_timeout 只管 starting/unknown，running 后永不触发。
- L2200：provider_status `health_ok` 只看 degraded/probe_failures，
  故盲区内恒报 health_ok=true，与 19019=503 并存（与实测吻合）。
