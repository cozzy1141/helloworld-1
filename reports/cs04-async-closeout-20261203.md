# CS-04 SnapshotStorage async 化接线收尾（2026-12-03）

**分支（仅此分支，禁写 main）** `oa-idb-wiring-20261130`
**状态** 进行中（skeleton：push 绑定自证）

## 0. 基线

- 克隆：`/work/oa-cs04-c9dfdd`，`--filter=tree:0 --no-checkout --sparse`，cone = `src tests skills public`
- `ls-remote` 实测：`main=861d1280cf66a2ec4c2b096b3b4d0481f31c11ee`，`oa-idb-wiring-20261130=68385d7f76259cd1b673c3b5ca8c3602599b5467`
- 分支 tip `68385d7` 为 `origin/main` 祖先（身后 175，身前 0）

## 1. 待办

- [ ] rebase 到当前 main
- [ ] 补齐“写失败必须可见 / fail-closed”测试
- [ ] 全量测试绿
- [ ] merge-tree 干跑（不合 main）
- [ ] A4 面 diff 证明
- [ ] push + ls-remote 自证

<!-- OA-CS04-CLOSEOUT-INPROGRESS -->
