# OA-14C2-MERGE · 开工自证

- 分支: `oa-14c2-merge-20261202`（新建；开工 ls-remote 自证不存在）
- 独占克隆: `/work/one-agent/lane-14c2merge-20261202-1850`（Colab 租约 remote 侧，folderId 31）
- 取树: `git clone --filter=tree:0` + `sparse-checkout --no-cone '/*'`；`gc.auto=0`、`maintenance.auto=false`
- 范围: 只合入 14C2 链（`26137ed`）+ O1 文案修复（`f8a3e80`）；**不部署切换**、不改 `OA_SECRET_SOURCE` env 兜底
- 开工 UTC: 2026-12-02T11:20:06Z

## 1. 基线自证（ls-remote 实测）

| ref | sha | 判定 |
|---|---|---|
| `refs/heads/main` | `5c8b37ca8f7c5ce852e88757e6001e7bbe4a6de1` | ✅ 与派发值一致（无漂移） |
| `refs/heads/oa-14c2-mergeprep-20261202` | `14a5ec37fead2ae87f330c8a4834867c11168655` | = 2063 报告头 |
| `refs/heads/oa-14c2-o1-copyfix-20261202` | `f8a3e80fc5b4d10f95abe30d2f1e5284f1a5f3cc` | = 2063 报告头 |
| `refs/heads/oa-14c2-merge-20261202` | （无） | ✅ 新建分支名未被占用 |

## 2. 被测链

| ref | sha |
|---|---|
| 链起点（merge-base with main） | `1048ba020f5e45a29de7d7efb8b4546ba9f6b914` |
| 14C2 修复链头 | `26137ed71618c776b73d5fa4915d556db3cb8e6c` |
| 14C2 独立复验 | `a1bc514923db7b6804d16b6e897e39b5e1e4a047` |
| O1 文案修复（父 = 26137ed） | `f8a3e80fc5b4d10f95abe30d2f1e5284f1a5f3cc` |

## 3. 基准校准

main 实测 = 2063 预测所用新基准 `5c8b37c`，**无漂移**，因此 2063 的预测树仍然有效并将在本刀独立复算（不复用结论、只参照数值）：
- 14C2 纯树预测：`merge-tree 5c8b37c × 26137ed = 52420f7…`
- 14C2+O1 预测：`merge-tree 5c8b37c × f8a3e80 = d3788c8…`

证据：`reports/evidence-14c2merge/g0-start.txt`。
