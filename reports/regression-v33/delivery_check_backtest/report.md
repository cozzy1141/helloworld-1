# v20 交付自检回测报告

- 产物: `index-a00c660365.js`
- SHA256: `a00c660365b418d6ecdfbf251b04abac66fc52f7ff963e4bf729da764d393171`
- 结果: **10/10 PASS**

## 完整性

- [x] delivery-check 唯一
- [x] manifest hook 唯一
- [x] evidence-check 保留
- [x] v19 resolver 保留
- [x] 内核 Gl 保留
- [x] chain finishTurn 保留
- [x] Decide 合并 OR

## 行为用例

| 用例 | 结果 | action | 注入条数 |
|---|---|---|---|
| tool_round_skip | PASS | None | 0 |
| final_no_evidence_continue | PASS | continue | 1 |
| write_path_hit | PASS | None | 0 |
| written_keyword_hit | PASS | None | 0 |
| custom_path_hit | PASS | None | 0 |
| preview_required_missing | PASS | continue | 1 |
| preview_required_hit | PASS | None | 0 |
| circuit_break | PASS | None | 0 |
| string_content_evidence | PASS | None | 0 |

## manifest 共存

- finishTurn hooks: ['evidence-check', 'delivery-check']
- priorities: [12, 14]
- Decide 合并为 OR（end 优先，continue 保留）