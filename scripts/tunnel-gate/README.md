# u2-tunnel-gate — transcript 增量游标 shadow→on 启用判定器（PLAN §0:20）

`BRIDGE_TRANSCRIPT_INCREMENTAL` 现 shadow 只计量。本判定器吃一个 shadow 计量窗，
判定可否翻 on：

- 节省率 `1 - incremental_bytes/full_bytes` ≥ 0.5（阈值可调）
- `missed_bytes == 0`（任一漏字节=数据丢失，硬 FAIL）
- 游标落盘率 == 1（每 session 游标都落盘）
- 轮转检测样本 ≥ 1（rotation 路径真被 exercised 过）
- 样本 < 10（可调）或缺字段 → UNKNOWN，不填 0、不判可启用

rc：可启用 0 / 不可启用 1 / UNKNOWN 3。输入行字段：
`session_id, full_bytes, incremental_bytes, cursor_saved, rotation_detected, missed_bytes`。
CLI：`tunnel_gate.py [rows.json]`，省略读 stdin，输出 verdict+metrics JSON。

fail-first：red.log 实现前 rc1 → green.log 8/8 rc0（可启用、missed FAIL、
节省不足、游标未落盘、无轮转样本、样本不足 UNKNOWN、空 UNKNOWN、缺字段 UNKNOWN）。

## 未做（owner 主会话）
- 真 shadow 计量窗导出喂门（字段名按真计量行对齐）
- canary 翻 on + 翻后 missed/节省真行回读、回滚判据
- artifact 原文跨端取回核（§0:20 残余另一半）
