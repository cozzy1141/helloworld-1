# v21 长程任务面板可见性回测报告

- 产物: `index-05429750f4.js`
- SHA256: `05429750f48130813716cead159e581c4def7216fb61d5645d4176f170550fec`
- 结果: **6/6 PASS**

## 完整性

- [x] Ha long-task id
- [x] long-task enabled:!1
- [x] concise group context-budget
- [x] V21 合并标记
- [x] resolver 唯一
- [x] manifest 唯一
- [x] toggle 联动保留
- [x] 内核 Gl 保留
- [x] v20 delivery-check 保留

## 行为用例

| 用例 | 结果 | 合并后 ids |
|---|---|---|
| old_session_adds_longtask | PASS | ['safe-delete', 'concise', 'review', 'compact', 'long-task'] |
| empty_snapshot_uses_ha | PASS | ['safe-delete', 'concise', 'review', 'compact', 'long-task'] |
| already_has_all_no_dup | PASS | ['safe-delete', 'concise', 'review', 'compact', 'long-task'] |
| user_edited_compact_preserved | PASS | ['safe-delete', 'compact', 'long-task'] |
| custom_ext_untouched | PASS | ['safe-delete', 'concise', 'review', 'compact', 'user-custom', 'long-task'] |

## 同组互斥 oracle

- concise(pri10) + long-task(pri90) 同时启用 → active=['long-task']（期望 ['long-task']）