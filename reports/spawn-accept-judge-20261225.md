# SPAWN-ACCEPT-JUDGE-DONE
部署后真 session 验收判据件：scripts/spawn-accept-judge.py
判据：external 存在+双快照字节增长+tail 非 turn_end/usage-only=PASS live；
NOEXT 窗>=180s 才 FAIL，窗内 UNKNOWN；缺数据 UNKNOWN 不填0。
红 rc=2（脚本缺失）→绿 --selftest 6 例 PASS rc=0。
S3 合 beta 回读 2 文件；S7 部署后双快照真行判读。合并≠部署≠启用。
