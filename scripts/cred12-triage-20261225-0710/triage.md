# cred12批三/delta 分诊（2026-12-25 07:10，术语 session）

## 结论：未销账、未被吸收；重放包已成未入队，delta 仍独立 held
- queue 条目「cred12批三/delta」状态 held_red（原因：基线UNKNOWN+多文件重叠），无 sha/tgz 字段——句柄在文件侧。
- 批一已销账 held_red_superseded（85d51c0d，beta 超集吸收）；批三与批一不同，勿连带销账。blobcas 同类已销账，本项核实**未**销账。
- 批二/三三方重放已完成：`hidden_files/cred12b23-replay-20261225.tgz` sha256 ab8cce91…，50 文件（55 唯一−5 superseded），报告 replay-cred12b23-20261225.md。逐文件 SAME 0（无一被 beta 吸收）/ABSENT 21/CLEAN 21/CONFLICT 13 语义合，faces 接线修正红转绿，vet 15 包+定向测绿（cmd/bridge 定向未跑）。
- delta 3 文件不在重放包内：`tmp-cred12-delta-2118/cred12-delta-3files.tgz` sha256 76005182…，仍 held（credbroker 环境红待真头绿或豁免）。
- 原批三包 `tmp-cred12-merged3/cred12-batch3-files.tgz` sha256 4c100592… 22 文件，勿推（盲盖回退 traffic/frames）。

## 基线句柄
- ancestor=tmp-cred12-merged/bridge；beta 代理=tmp-replay-trafficb0048/tree（≈c752a51a）+frames/traffica/trafficd overlay。
- 缺口：现 beta 纯树本地不存在（报告时 fa5d4ac4，其后又多包 merged），推前须逐文件复断言代理 hash，漂移禁盲盖。owner=推合 session/主会话。

## 处置（keeper/单写者）
1. queue「cred12批三/delta」held_red → 拆两条：cred12b23-replay ab8cce91 入 queued（推前复断言+cmd/bridge 定向测）；delta 76005182 续 held_red 待环境红裁决。
2. push 直连 flag 默认关，rulesets 探针未清零不启用。
自检 check_cred12.py：空队列红 rc1→真队列绿 rc0（状态变更自动转红防过期）。
