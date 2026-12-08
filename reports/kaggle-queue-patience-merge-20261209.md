# Kaggle 队列耐心校准合入报告（2026-12-09）

前提 main 234c1be；候选 fix/kaggle-queue-patience-20261208 @699e5ab7（代码 06bf093）。
变更：QUEUE 21600->28800、CLAIM_TTL 25200->32400（=QUEUE+REGISTER 1800+余量 1800）、REGISTER 1800 不变。
step6：verify/kaggle-queue-patience-step6-20261209 @0e5f6afe，verdict PASS
（V1 常量、V2 预算 20/天经账号配置覆盖、V3 双侧 25F/1468P/8S SYMDIFF []、V4 merge-tree rc0）。
step6 执行注记：attempt1 完成 V1/V2/V4 与双侧全量 pytest 落盘后，attempt1 后段/续接/attempt2
三次因会话执行面漂移落入无 /work 裸容器按硬门停机（lane 零过错）；V3 定案与报告收尾由监督侧
经 bridge exec 确定性通道解析 attempt1 junitxml 原件完成，数值机械可复算。
合入：FF 234c1be->699e5ab7；候选报告 trailing whitespace 已修复（diff --check rc0）。
定向复测：tests/test_claim.py + tests/test_kaggle_lease.py（结果见合入回合输出）。
全量对账沿用 step6 V3（候选树==合入树除 whitespace 修复行，失败集 symdiff0）。
后续：GHCR colab 车部署后，控制器重启时机归 kaggle-tonight-watch-20261204（新 kernel 8h 耐心，
在飞后继保留 21600 地平线 04:38/04:55 CST）。启用门保持关闭，S5 未 PASS 前不计入 Colab floor。
KAGGLE-QP-MERGE-DONE
