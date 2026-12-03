# VAULT env 回滚态 hint 语义修复 — oa-vault-hintfix-20261203

- 状态：**WIP**（段0 骨架先行；分支-only，禁写 main、禁碰 `public/`）
- 基线：`main @ dbe61f9171a7459c7548833d0be2209d004d23b0`（派发钉值）
- 分支：`oa-vault-hintfix-20261203`（从 `dbe61f9` 切出）
- 独占克隆：`/work/oa-hintfix-1`（`--filter=tree:0 --no-checkout --sparse`，sparse 排除 `public/`）
- 凭据：`credential.helper = store --file=/work/credstage/.git-credentials`（值不外泄）

## 0. Gate0 自证

| 项 | 实测 | 判定 |
|---|---|---|
| 凭据 helper | `store --file=/work/credstage/.git-credentials` | PASS |
| 凭据文件 | `/work/credstage/.git-credentials` 存在（权限 600） | PASS |
| `git ls-remote HEAD` | `dbe61f9171a7459c7548833d0be2209d004d23b0`，rc=0 | PASS |
| 远端 main 观测 | `a50f9231b210603e9acedba01198b6faf31a6420`（**已漂移**，本刀按派发值 `dbe61f9` 切分支，不触碰 main） | 记录 |

## 1. 缺陷复述（2693 第6步实测 FAIL）

同一屏自相矛盾：

| 元素 | 现文案（`dbe61f9`） | 语义 |
|---|---|---|
| `statusLine("unavailable")`（横幅） | `VAULT-UNAVAILABLE（本部署未启用 vault 源）` | **env 回滚态**（vault 未启用） |
| `vault-unlock-hint`（unavailable 分支） | `…凭据路径保持 vault 默认（fail-closed，不回退 env、未静默改写）。` | **vault 态**（fail-closed 不回退 env） |

`d475275` 把 hint 单边改成 vault 版并钉死护栏，导致「横幅说未启用 vault 源 / hint 说不回退 env」并存，回滚态准确性丢失。

## 2. 修复方案（待段1 落地）

1. hint 按**实际 secret source** 条件化：vault 态 → vault 版；env 回滚态 → env 版（明示当前为 env 源/回滚态）。
2. 横幅与 hint 语义一致：`VAULT-UNAVAILABLE` 在 vault 源缺失句柄时与「未启用 vault 源」区分措辞。
3. 护栏：双态各有断言；旧单边钉死改为条件断言；反向护栏 3 处（`vault_unlock_ui:382`、`oa_s3_vault_panel:140/323`）按新语义保留/条件化。

## 3. 待办

- [ ] 段1 源码条件化 + 注释同步
- [ ] 段2 护栏测试双态 + 全量双侧失败集 diff=0 + 双 tsc rc=0
- [ ] 段3 合法面/A4 面字节同 + 双构建真机各验一屏（截图脱敏）
- [ ] 终稿 + 分支头 ls-remote 自证

OA-VAULT-HINTFIX-WIP
