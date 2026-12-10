# v19 扩展冲突消解回测报告

- 产物: `index-a00c660365.js`
- SHA256: `a00c660365b418d6ecdfbf251b04abac66fc52f7ff963e4bf729da764d393171`
- 结果: **11/11 PASS**

## 完整性

- [x] resolver 唯一
- [x] manifest 唯一
- [x] Ha long-task
- [x] Gi resolver
- [x] Rs resolver
- [x] $p resolver
- [x] toggle 联动
- [x] Ms 冲突提示
- [x] v18 evidence-check 保留
- [x] 内核 Gl 保留
- [x] chain finishTurn 保留

## 行为用例

| 用例 | 结果 | active | 被抑制 |
|---|---|---|---|
| zero_ext | PASS | [] | [] |
| single_ext | PASS | ['a'] | [] |
| no_group_distinct_prompt | PASS | ['a', 'b'] | [] |
| group_conflict_longtask_wins | PASS | ['long-task'] | ['concise<-同组互斥 → 长程任务'] |
| group_high_priority_wins | PASS | ['y'] | ['z<-同组互斥 → Y', 'x<-同组互斥 → Y'] |
| prompt_dedup | PASS | ['a'] | ['b<-prompt 重复 → A'] |
| disabled_ignored | PASS | ['b'] | [] |
| untrusted_ignored | PASS | ['b'] | [] |
| dedup_punct_and_space | PASS | ['a'] | ['b<-prompt 重复 → A'] |
| mixed_group_and_dedup | PASS | ['review', 'long-task', 'compact'] | ['concise<-同组互斥 → 上下文压缩'] |

## manifest

```json
{
  "id": "long-task",
  "apiVersion": 1,
  "enabled": true,
  "trusted": true,
  "points": [
    "getSteeringMessages",
    "getSteeringMessages",
    "transformContext",
    "beforeToolCall",
    "finishTurn",
    "finishTurn"
  ],
  "uses": [
    "counter",
    "checklist-init",
    "summarize",
    "step-gate",
    "evidence-check",
    "delivery-check"
  ],
  "checklistItemIsObject": true
}
```