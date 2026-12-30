# newapi · NEXT-1 Q5 链长钉卫生修复合入准备（分支-only 预演）

- 准备分支：`prep/next1-q5-mergeprep-20261206`（只写本分支；禁写主头 `migration/colab-20261126`；禁部署；禁本地打包镜像）
- 显式远端：`https://github.com/stickland1101/newapi`（不从租约文件推断）
- 被验修复分支：`fix/q5-chainpin-20261206` @ `ebbeff948a918110dacf2d8b49ce672e1ce66860`
- 复验分支/报告：`verify/q5-chainpin-20261206` @ `ffc4a770996a20cc1b7e5e76bb565fdc6a5ed7da`（报告 `reports/q5-chainpin-reverify-20261206.md`，第6步独立复验已报 `Q5-CHAINPIN-REVERIFY-DONE`）
- 当前主头（只读基线）：`migration/colab-20261126` @ `aceacd72eeb6a07f4eb25011c3899b437a5a6985`

## 状态

| 段 | 内容 | 状态 |
|---|---|---|
| seg0 | Gate0 + 取仓 + 骨架（本提交） | 进行中 |
| seg1 | 三头/漂移核对 + rebase 预演 + merge-tree 冲突面逐文件登记 | PENDING |
| seg2 | 双侧回测（候选 vs 主头基线）失败集逐名对账 | PENDING |
| seg3 | 合入后第6步验证清单（HTTP 端点与判据）+ 收口 | PENDING |

（骨架提交；证据逐段补齐）
