# unicom-win 真机验收 G1–G6 可执行清单（2026-12-24）

前置状态：unicom-win 停用中（backends.json exec=false/session=false/priority=0），
**验收全 PASS 前不启用**；启用须用户令（G0，见 patch-spec-win-unicom-acceptance-20261224.md）。
本清单只备执行步骤，未 SSH、未派生产 session、未启用。每门：命令/动作 → PASS 判据（机器可核）→ 证据落点。
任一门 UNKNOWN = 不启用；同型失败连 2 次停启用回对应门，不原样重派。

本地已备（tmp-winfix 副本，待集成队列 win 位合并+部署后才可跑真机门）：
platform 抽象、execcap capability 声明/匹配（preflight/router 接线）、wrapper 根治
（python 回退 py -3 + --self-check，cmd/acp-remote/main.go:816-832）、
serve /v1/health 自报 execcap.Local() 全字段（本轮补）、remotepath Classify。

## G1 capability 真行
- 动作：合并部署后，unicom serve 以 BRIDGE_ENV_TYPE=resident 启动；控制面读
  `GET /v1/health`（经 relay backend 端口）与 backends.json 注册行。
- PASS：health 原文含 os=windows、arch=amd64、shell=powershell、path_style=windows、
  process_model=job-object、signals 含 ctrl-c/ctrl-break、service_manager=scm、
  env_type=resident；且一条声明 require shell=posix/path_style=posix 的任务
  decision log 显示未落 unicom（被 capability 匹配拒绝/改派），一条无声明或
  windows 兼容任务可落。
- 证据：部署 SHA + health JSON 原文 + 两条 decision 记录行。

## G2 wrapper 根治真行
- 动作：unicom 真机触发 codeg-mcp wrapper 安装（acp-remote ensure 路径），
  安装后执行 `<wrapper>.cmd --self-check`；查 .cmd 内容含 `py -3 -u` 回退与 9009 分支。
- PASS：安装 rc=0、--self-check rc=0（python 或 py -3 任一命中并记录命中者）、
  无 unix chmod/mkdir -p 路径被执行；若走 -mcp-tunnel=false 正式绕行则本门改记
  spec 回读 + 任务书模板删除 lane_notify 验收项，二选一明示不含糊。
- 证据：安装命令+rc、wrapper sha256、self-check 输出、命中解释器版本。

## G3 真 session 双快照 + 首 turn_end
- 动作：用户令启用后单路 canary（基础设施小任务、平台中立路径 C:\work 隔离目录、
  Gate0 PowerShell 版 hostname=cupc-*）；派发后 ≥180s 才可判 NOEXT。
- PASS：external 已落 + 转录文件 bytes 两次快照（间隔 ≥60s）严格增长、尾事件非
  turn_end/非仅 usage_update；首 turn_end model 字段与派发模型一致；marker 在支树。
- 证据：两快照 bytes 原文+时刻、external_id、首 turn_end 行、marker 路径。

## G4 git push 真行
- 动作：canary 任务内依次 ls-remote、clone（隔离目录）、写 marker、push 测试支、删支。
- PASS：四步 rc 全 0；测试支 head 独有提交 >0 后删支成功、ls-remote 无该支残留；
  git cred 走 capability ref_allow（push 经 broker），无明文凭据落盘。
- 证据：各步 rc+输出摘录、分支名/head、删支回读。

## G5 mcp_tunnel 增量 0
- 动作：启用窗前后各取 decision/failure 计数基线（mcp_tunnel_failed 行数、
  failures 计数）；单路→2 路→倍增每级复测。
- PASS：canary 全程 mcp_tunnel_failed 新增 = 0、failures 计数不增长；
  新增 ≥3 或连 2 次同型 → breaker open + 自动停用（exec/session=false/priority=0
  + 备份启用态快照）+ successor 改派，不等人工。
- 证据：启用前/后计数原文+窗口、decision log 摘录。

## G6 停用至 PASS + 回滚就绪
- 动作：G1–G5 全 PASS 前保持 exec=false/session=false/priority=0、不计供给；
  启用翻 true/true/100 与 canary 同窗，翻后回读三字段；回滚 dry-run 先行
  （备份 .bak-20261224-unicom-disable 在位或更新为启用前快照）。
- PASS：回读原文三字段正确；回滚命令面演练通过（只读回读，不真翻）；
  启用后连续 2 个 keeper 轮 failures 不异常增长、无 T1–T4 触发才报「启用完成」。
- 证据：backends.json 回读、备份路径、两轮负担计量行（路数/资源/流量/失败账）。

## 顺序与硬约束
G1+G2（部署后定点验）→ G6 回滚 dry-run → 用户令 G0 → 翻 flag → G3+G4 单路 →
G5 计数 → 2 路 → 倍增测稳态（实测失败点或供给满足即停，禁凭 slots=256 直跳）。
构成：基础设施 ≥半、okx ≤1/3；单 lane 三数（持续 ≤5MiB/min、单 spawn ≤80MiB、
broker ≤0.5MB/60m）超线停倍增。
