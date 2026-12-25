# u3-wsync-accept 真行验收守卫
不重复 u3-workspace-sync-source-missing（实现/回归守卫 b212d55c）；本包守部署后真行证据。
接线：6032 部署后导出 1h 窗口证据 JSON（deployed_at/window/workspace_sync_failed_1h/no_data/backoff/recovery/other_repos_ok）跑 `python3 wsync_accept_guard.py evidence.json`，绿（rc0）才勾真行验收；缺证据 rc1、坏输入 rc2。
判据：窗口≥1h 且不早于部署、workspace_sync_failed≤2、no_data 可观测+stale error 清、退避 next_check_s≥1800+repo 隔离、恢复清零、其他 repo 不受影响。
