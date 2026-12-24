# held/superseded 分诊提案 2026-12-25 06:40 CST（U2）

队列快照：push-queue 90 包（06:18 push0618，beta e9d57628/main a22e4279），held_red=4、held=1、held_red_superseded=10。只读核，未改队列；keeper 应用。

## 分诊计数
- 需三方重放 2：blobcas（仅 relay.go 三方）、cred12批三/delta（基线 UNKNOWN 先定基线）
- 等前置 1：cas-sweep/base-image（session-git/image-prune 绿后自动解）
- 等裁决/派单 2：cnb-fix-replay（distributor hunks 是否入 beta，主会话，今日 18:00）、payment-p1p2（派 newapi 推合 session，今日 18:00）
- 被替代可归档 9：流量A/C/D、spawn、frames-bootstrap、u3-sockpath-guard(py)、spawn11-integrate3、spawn-parked（替代者均 merged_S3 队列实证）+ cred12批一（被 beta 超集吸收；db.go 文案残余单列）
- 被替代待联动 1：cnb-fix（与 cnb-fix-replay 联动，裁决后一并归档）

## 证据要点
- 替代者状态逐个查队列：trafficc/traffica/trafficd-replay、spawn11-integrate、frames-replay、u3-sockpath-guard-go、spawn11-integrate3b、spawn-parked-replay 全 merged_S3；流量D/frames 原因字段「待推」已陈旧。
- held 原因字段原文见 triage.json action 引用；successor 形状：三方重放=beta 原文为 anc、逐文件断言、定向测+整树门后重入队，禁盲盖。

## 应用顺序建议（keeper）
1. 先归档 9 包（队列移出 held 计数，保留条目注归档句柄）。
2. 派 2 路三方重放 session（blobcas 小、cred12批三先定基线）。
3. 18:00 前收 cnb-fix-replay 裁决 + payment 派单；cas-sweep 挂前置自动解。
自检：check_triage.py 对真队列 entries=15 errors=0（green.log）；应用前重跑防漂移。
