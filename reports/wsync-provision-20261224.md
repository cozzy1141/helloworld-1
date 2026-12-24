WSYNC-PROVISION-DONE
# wsync 四仓 provisioning（C6，2026-12-24）

交付：`cmd/acp-remote/workspace_provision.go` 新增 `provisionWorkspaces(ctx, client, workRoot) []provisionRow`。仓清单来源=算子 folder map（BRIDGE_CRED_FOLDER_REPO_MAP→FolderRepos，与 checkoutRepoForPath 同源），workRoot 下条目优先去重（/home 拼写不双修）；逐仓复用现成 `repairCheckoutByClone`（partial clone tree:0+双URL github fetch/broker pushurl，幂等非破坏），单仓失败记行继续，每仓一行结构化 `WSYNC-PROVISION path= repo= ok= reason= ms=`。

fail-first：`workspace_provision_test.go` 矩阵=bridge 坏远端（不阻断）+colab-lab/one-agent 缺仓+newapi 已有 .git 无 origin+重复 /home 拼写去重。
- 红 rc=1：provisionWorkspaces undefined（red.log）
- 绿 rc=0：TestProvisionWorkspacesFourRepoMatrix PASS 29.17s，4 行 3 ok，修复三仓 HEAD/origin/pushurl 双URL 断言过；同跑 NoOriginRepair PASS（green.log，包 42.117s）

指标差值：单次调用可修仓数 1（gate 绑定单仓）→4（批量，夹具实证 3 成功+1 失败隔离）；单仓耗时行内 ms（夹具 1.2–4.0s/仓，本地 file:// 上游，真租约 UNKNOWN）；frames/eth UNKNOWN（未部署）。

登记面：无新表/flag/env/schema；未接线到 spawn/lease 入口=未启用，合并≠部署≠启用。接线点建议：新租约 checkout gate 前或 lease ready 后调 provisionWorkspaces(ctx, client, "/work")，结果行入 decision log；启用须 canary 一台新租约四仓真行。
未闭环：接线+部署+canary UNKNOWN；credDispatch=nil 时返回单行失败（不静默）。
