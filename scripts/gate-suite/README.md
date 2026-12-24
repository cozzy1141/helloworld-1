# U2 gate suite 总门 2026-12-25
聚合 15 个 U2 判定器单 rc，keeper 每轮只跑一遍。
约定（实核各包 CLI）：stdin JSON 喂证据（多数）/ argv_file 传证据路径（shadow-exit、trace）/ none 纯库无 CLI（parked→NO_CLI）。
证据目录每门一文件 <gate>.json；缺文件 NO_EVIDENCE；门崩溃/超时/stdout 非 JSON → UNKNOWN 隔离不崩总门（崩溃 rc1 与 FAIL 撞码靠 JSON stdout 区分）。
聚合最严 FAIL1>UNKNOWN3>WARN2>PASS0，NO_EVIDENCE/NO_CLI 计 UNKNOWN，缺证据永不 PASS。
用法: gate_suite.py <evidence_dir> [--only a,b] [--timeout s]
验证: fail-first 红 ModuleNotFound rc1 → 绿 8/8；真注册表空证据冒烟 NO_EVIDENCE/NO_CLI rc3。
未做: 证据采集接线（各门真行导出落 evidence_dir）owner 主会话；parked 补 CLI 后改 mode。
