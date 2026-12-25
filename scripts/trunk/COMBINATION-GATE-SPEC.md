# 组合门 shadow 第一班 — 规格（2026-12-25）

术语 session。只本地判定：不 SSH、不推仓、不执行 git/FF/部署/启用。
`applied=false, ff_executed=false` 恒定；绿也只是 FF **建议**（landing≠deploy≠enable）。

## 基线与缺口
- 基线：`u2-trunk-wire-20261225-1900/successor/scripts/trunk-combination-gate.py`
  （packages 逐包 tests+smoke+conflicts+ff、空头 UNKNOWN、exit PASS0/FAIL1/UNKNOWN3）。
- 缺口：逐包绿 ≠ 组合绿——无候选前缀整树门、无红二分 eject、无绿 FF 建议绑定。
  本班补此三件；successor 旧形状输入判 `UNKNOWN legacy_no_prefix_tree`，不假 PASS。
- 机制来源：`trunk-1-mechanism-20261222.md` §3（candidate=main+有序 squash、
  整树 build/vet+smoke、红二分踢支、UNKNOWN≠红换 runner 重跑、land 自验 FF+tree）。

## 输入（JSON，stdin 或 --file）
```json
{
  "mode": "shadow",                    // 非 shadow 一律 UNKNOWN 拒绝
  "repo": "bridge",
  "base_main_sha": "<7-64 hex>",       // 候选父 = 当前 main
  "candidate_sha": "<hex>", "tree_hash": "<hex>",
  "ff_possible": true,                 // 严格 bool，1/"yes" 不算证据
  "require_all_prefixes": false,       // 可选；true 时缺任一中间前缀 UNKNOWN
  "candidates": [                      // 有序（拓扑序），即候选前缀的构成
    {"change_id": "c1", "session_id": "s-c1", "head_sha": "<hex>",
     "tests_pass": true, "smoke_pass": true, "conflicts": false,
     "depends_on": []}                // 只能依赖更靠前的 candidate
  ],
  "prefix_results": [                  // 前缀 k = base + 前 k 个 candidate 的整树结果
    {"prefix_len": 2, "candidate_sha": "<hex>", "tree_hash": "<hex>",
     "status": "PASS|FAIL|UNKNOWN",
     "whole_tree": {"build_pass": true, "vet_pass": true,
                    "tests_pass": true, "smoke_pass": true},
     "evidence": "<可复查句柄>", "checked_at": "<ISO 时间>"}
  ]
}
```

## 判定规则
1. **结构/证据 UNKNOWN**（exit 3，`SHADOW_HOLD`，不 eject）：非 shadow、空候选
   （无分母）、空/非法 SHA、bool/int 混淆、重复 change/head、依赖不靠前、
   缺全前缀结果、全前缀 sha/tree 与顶层绑定不符、evidence/checked_at 空、
   status 与 whole_tree 不自洽（PASS 却有红项 / FAIL 却全绿）、重复前缀。
2. **UNKNOWN 前缀 = 环境失败**：hold 并给出 `next_probe_prefix_len` 重跑同 tree，
   永不 eject 任何 session 的 change。非单调（短前缀 FAIL、长前缀 PASS）=
   flaky，UNKNOWN 重跑，不猜绿、不盲踢。
3. **绿 FF 建议**（exit 0，`SHADOW_FF_SUGGESTED`）：全前缀整树四项全绿 +
   ff_possible + 无逐 candidate 红。`ff_suggestion` 绑定 from=base_main_sha、
   to=candidate_sha、tree_hash、change_ids；broker 落地前须自验 FF+tree。
   中间前缀默认可选（只全前缀必备）；`require_all_prefixes=true` 时全必备。
4. **红二分 eject**（exit 1）：
   - 逐 candidate 红（conflicts/tests/smoke）直接 eject 该 change；
   - 整树红且前缀数据已隔离首个 FAIL 前缀 k → eject 第 k 个 change
     （`first_failing_prefix`），其前已测绿前缀仍可 shadow FF 建议（绑定其
     精确 sha/tree），其后独立 change 进 `rebuild_change_ids`（tree 已变，须重测）；
   - 整树红但未隔离 → `SHADOW_BISECT_REQUIRED` + `next_probe_prefix_len`
     （`plan_bisect`：已知最长 PASS 与最短 FAIL 之间取中），不盲 eject；
   - eject 传递到依赖者（`depends_on_ejected:<id>`，带 session_id 回原 session），
     独立尾部只 rebuild 不陪葬。单 candidate 红直接 eject。
5. **非 FF**（exit 1，`SHADOW_REBUILD`）：base 已漂移，整班基于新 main 重构重测，
   不 eject（不是 change 的错）。

## 输出
`{verdict, action, shadow, applied, ff_executed, reasons[], eject[{change_id,
session_id, reason}], rebuild_change_ids[], ff_suggestion|null,
next_probe_prefix_len|null, candidate_count, green_prefix_len}`；
exit PASS 0 / FAIL 1 / UNKNOWN 3；坏 JSON 也回 JSON UNKNOWN exit 3，无 traceback。

## 边界 / 未做（后续班次）
- 判定器只验形状/绑定/单调性，证据真伪靠调用方 runner 句柄复查（同 trunk12 口径）。
- 未接 bridge merge queue / broker land / runner 调度；shadow 建议与真实
  beta/main 结果对账（shadow 对照期）是启用前置，未在本班。
- 前缀单调假设：交互型红（两 change 单独绿、组合红）由首个 FAIL 前缀定位到
  后入者，属可接受归因；真 flaky 由非单调规则兜 UNKNOWN。
