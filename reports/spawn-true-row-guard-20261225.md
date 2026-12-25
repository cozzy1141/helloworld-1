# spawn 真行计数守卫（§1.1）
marker SPAWN-TRUE-ROW-GUARD-DONE
合并 spawn-20-canary-probe（双口径20零cancelled）+ spawn-accept-judge（双快照 live/NOEXT≥180s）+ successor 票→新 external 真行 + cancelled 率（known 分母，缺数据 UNKNOWN 不填0）。
红 rc=2（脚本缺失）→ 绿 --selftest pass/fail/unknown 三例 PASS rc=0，cancelled_rate pass=0.0/fail=0.05/unknown=None。
S7：部署后 --db bridge.db --snapshot-a/b 双快照判读，PASS 才算真行验收。
