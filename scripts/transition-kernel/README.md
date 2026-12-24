# transition kernel 不变量校验器（§0:26）
输入班次行 JSON（stdin，list 或 {"trains":[...]}）：train_id/candidate_sha/merged_sha/build_digest/canary_digest/deployed_sha/canary_verdict/flags_enabled。
不变量：candidate=merged=deployed SHA；build_digest=canary_digest；enable 须已 deploy 且 canary PASS（landing≠deploy≠enable）；缺 digest UNKNOWN 不判 PASS。rc PASS0/FAIL1/UNKNOWN3。
未做：auto-claim/train 接线 owner 主会话，前置 A-D（digest pinning/claim fencing/坏镜像演练/canary 校准）未 PASS 前不开自动认领。
