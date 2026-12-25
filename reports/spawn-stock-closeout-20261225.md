# 四类失败存量收口判定件
marker SPAWN-STOCK-CLOSEOUT-DONE
JudgeStockCloseout：存量项逐项处置——陈旧+有 successor=close、陈旧无 successor=successor_needed（overall FAIL）、年轻=keep、证据未知/未知类=unknown 不盲关；空存量 UNKNOWN 无分母不 PASS；FAIL>UNKNOWN 与 Judge 一致。
红 rc=1 undefined→绿 vet rc=0、TestFourFailUnified+TestStockCloseout PASS。
S3 合 beta 回读 3 文件；S7 部署后存量清单喂判定件 close/successor 真行。
合并≠部署≠启用，未接线。
