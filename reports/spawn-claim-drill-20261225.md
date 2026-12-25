# SPAWN-CLAIM-DRILL-DONE
启用执行序演练件：scripts/spawn-claim-drill.py 按 claim 序 guard→fourfail→envassert→disposition 模拟 canary，FAIL 停序+逆序回滚清单，UNKNOWN 停序不回滚（agents=0 分母缺失），全 PASS 才 ENABLED。exit 0/1/3。
红 rc=2（脚本缺失）→ 绿 --selftest 4 例 PASS rc=0。合并≠部署≠启用，演练不算真行。S7 供给恢复后按序真 canary 喂 verdict。
