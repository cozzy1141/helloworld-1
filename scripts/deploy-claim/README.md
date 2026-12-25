# 发车认领单生成器
用法: python3 deploy_claim.py --queue <push-queue.json> --beta-sha <ls-remote实证beta头> --owner 主会话
- beta 头缺省 UNKNOWN rc3 不编造（memory 最新句柄 beta ae12ea4e 已合 main e95dd367 PR#86 04:40，其后 merged 82 包 beta 必已前进，须 ls-remote 复核后填）
- 真队列跑（08:10）: merged=82, flag 清单 BRIDGE_RELAY_ZSTD/BRIDGE_SESSION_MEM_MB/BRIDGE_WORKSPACE_PUSH_CAS
- 截止=生成+30min 过期升P0；canary health门 PASS才enable
未做: 发车 PR/CNB/部署/启用真行 owner 主会话；CNB 余量紧先核预算。
