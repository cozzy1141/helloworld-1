# U5 checkpoint 2026-12-25 03:03 CST
- 账: uncovered-infra-ledger.json U5-honeypot-colablab, funnel全0, stall0, last_handle null
- PLAN §9 (your_files/PLAN.md:322-325): Kaggle控制器重启未自启 / colab-lab okx_sweep+heartbeat死租约WS404 / gitcred死租约WS404循环, 均(1448)旧账
- executor-executor.md:33-35: kaggle fix/kaggle-controller-autostart-20261217; okx_sweep 5800 fix/okx-sweep-dead-lease-20261217@801d508 已推未合部署, 验收部署后4h 404归零
- CNB现行证据(本地): 额度144.78/160核时90.49% (2026-12-24 22:15实查, train-85); 单班6-9min中位7min (cnb-build-opt-01); runner.cpus=8 (tmp-cnb-fix patch注释, 单班≈0.93核时); cnb-fix held_red三方hash不一致勿盲覆盖 (cnb-successor-20261225-0133)
- 切片: 本地探针 u5_probe.py (CNB核时差值+剩余班次+降核差值; §9三项证据年龄/判定UNKNOWN需真行), tmp副本fail-first, 不改.cnb.yml/push-queue, 禁SSH/派session, 无go故不走go-gated
- 状态: IN_PROGRESS
- 状态: DONE_GREEN 03:0x CST (探针绿, 真行未证)
