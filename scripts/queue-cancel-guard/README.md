# 排队取消三路 — 本地绿包 (U3 §3.2, 2026-12-25)
选型: PLAN §3.2:236 排队取消三路重派(1448)。executor-bridge-ui.md 现行版无细节;
归档 executor-archive-20261218/slim-0225/backup/PLAN.md:88 原行:
5881 bridge-migration-cooldown / 5882 deploy-manifest-unknown(基线9e878cf) /
5883 stale-investigate-comments, 2026-12-18 01:36-01:42 租约冷却+kaggle503
排队预算取消零交付, 租约恢复按原任务书重派。dispatch-keeper-20261218-0133.md:3 同证。
本地无 bridge 源码副本, 本包为取消语义参考实现+回归守卫, 不替代三路原任务重派;
push/重派前主会话先核三题是否已被后续工作覆盖(覆盖注证据删行), 未覆盖按原题重派
并把本守卫语义并入 lane queue/task-tracking 取消路径单测。
规格三路:
1 取消传播: queued 立即 cancelled; running 置 cancel_requested+on_cancel 通知一次,
  worker 轮询后 ack 落 cancelled。
2 重复取消幂等: 多次 cancel/ack 同状态 changed=False, 不重复通知/不重复释放槽;
  未知/已 done 显式 no-op。
3 取消后不复活/不占槽: cancelled 墓碑终态, enqueue/claim/heartbeat 全拒;
  槽释放一次给下一个 queued; to_dict/from_dict 落盘抗重启。禁删行代墓碑,
  取消与 claim 须同锁/同事务 CAS。
验收: python3 test_queue_cancel.py -> 4/4 OK rc0。
fail-first: 无实现时 ModuleNotFoundError 红 -> 实现后 4 tests OK。
本地绿 != 合 beta/部署/真行; 真行验收=部署后取消一 queued+一 running 任务,
DB 状态/槽位/通知各一真行且重复取消无新事件。unicom 停用只点名, 本包无关。
