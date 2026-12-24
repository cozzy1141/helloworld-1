# workspace_sync source_missing — 本地绿包 (U3 §3.2, 2026-12-25)
选型: PLAN §3.2:242 workspace_sync newapi source_missing(1448)。
历史: #44 newapi 空 checkout 致 workspace_sync_failed ~111/h; 4677 长退避/抑制,
5068 抑制落盘, 5274 outage, 6032 @3c48de8 source_missing 显式 no_data 清 stale error
(303 tests) 已合 colab beta f0392ae (6049/6101 核祖先) 未部署。
push 前主会话先核 3c48de8/f0392ae ancestry 与部署态: 已部署则本包只作回归验收
对仓内实现; 未部署则按 workspace_sync_guard.py 规格核对/移植 colab-lab
workspace_sync 重试环 + 单测同行。本地无源码副本, 本包为参考实现+回归守卫。
规格: source_missing/repo_empty/缺.git -> 显式 no_data 清 stale error;
next_check>=1800s; 窗口内重复失败日志抑制+计数 (status 可观测); 按 repo 隔离;
transient 语义不变; 成功清零; to_dict/from_dict 落盘抗重部署重置。
验收: python3 test_workspace_sync_source_missing.py -> 5/5 OK rc0。
fail-first: 朴素全 error 实现 4 failures 红。
本地绿 != 合 beta/部署/真行; 真行验收=部署后 1h workspace_sync_failed <=2 且
newapi no_data 状态可观测、其他 repo 同步不受影响。unicom 停用只点名, 本包无关。
