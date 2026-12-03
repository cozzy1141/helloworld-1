# OA OBS-1 文案刀合入 — oa-obs1-merge-20261203

- 状态：**进行中（骨架先推硬门）**
- 角色：本轮**唯一写 main 串行刀**
- 合入分支：`oa-obs1-copyfix-20261203 @ 2b3976df71806b6356321b3ff36a5bc3d217f72b`
- 合入目标：`main @ 095b674d1b251110b62382947baef946fcc11369`（Gate0 `ls-remote` 实测）
- 本刀 lane：`oa-obs1-merge-20261203`
- 独占克隆：`/work/oa-obs1merge-385203ea`（`--filter=tree:0 --no-checkout --sparse`，禁 `data/*`，`gc.auto=0`）
- 凭据：`credential.helper=store --file=/work/credstage/.git-credentials`（system/global 同值，值带引号；未读取/输出内容）
- 工具：node v22.23.4 / npm 10.8.2 / tsc 5.9.3
- git 远端命令全部 `timeout 120`

> 纪律：**不做 public 重建**（重建排 B4 修复合入后一次上架）。本刀只合 `src` + `tests` + `reports`。
> 禁面：`public/**`、`worker/**` 零改动；A4 面（`MAX_EVER_SEEN_VALUES = 128`、`CREDENTIAL_SHAPES`）逐字节不变。

## 0. Gate0 自证

| 项 | 实测 | 判定 |
|---|---|---|
| 凭据文件 | `/work/credstage/.git-credentials` 存在 | PASS |
| helper | system = global = `store --file=/work/credstage/.git-credentials`（值带引号） | PASS |
| `git ls-remote HEAD` | `095b674d1b251110b62382947baef946fcc11369`，rc=0 | PASS |
| main 钉值 | `095b674` == 派发值，**未漂移** | PASS |
| 合入分支头 | `2b3976d` == 派发值 | PASS |
| 合入前 diff 面 | `095b674..2b3976d` 仅 6 文件（3 源码 + 2 测试 + 1 报告），无 `public/**` 无 A4 面 | PASS |
| A4 基线 SHA256 | `secret-sink.ts bcfbe9e7…63aef9` / `secret-redaction.ts bb2e8c3f…69d12a` / `secret-vault.ts b2b9ed3d…412202` | 与 2669 报告一致 |

## 1. 合入步骤（待执行登记）

1. 全量套件基线（095b674 树）
2. merge-tree 预演 + 冲突面登记
3. 真合并 `--no-ff`
4. 合入后：全量套件 543/542/0/1 新增 FAIL=0 + 双 tsc 0 + A4 字节等价 + `public`/`worker` 树零改动 + 旧文案新 emit 0 命中
5. 回滚树等价（revert 后树 = 095b674 树）
6. push 前 main 未漂移自守卫 → push main
7. 合入后报告入 main

OA-OBS1-MERGE-INPROGRESS
