# SPAWN-FOURFAIL-DONE
四类失败统一验收判定件 internal/fourfail：silent_length/false_done/stream_drop/spawn_no_ext 统一 verdict，任一 FAIL→FAIL、任一 UNKNOWN→UNKNOWN、全零失败且有分母→PASS；缺测/零分母/非法计数 UNKNOWN，rate nil 不填0。
红 rc=1（undefined）→绿 vet+TestFourFailUnified PASS。合并≠部署≠启用，未接线；S7 部署后四类真行计数喂 Judge 同窗判读。
