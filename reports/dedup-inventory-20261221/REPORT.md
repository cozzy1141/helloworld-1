# bridge 存量重复代码盘点 + 模块化分批方案

- 分支: `fix/bridge-dedup-inventory-20261221`
- 基线: `beta` @ `e7ce9f6363b4f52dbc1f25ea5dc19583cb436829` (ls-remote 实核, beta 会动; 本盘点基于此头)
- 线上锚点: bridge `sha-f3d9634` (= main `f3d96344f2c4161f9efa5454f066d4bbc948657c`)
- 状态: WIP checkpoint (族清单骨架 + 假设表); 最终 marker 完成后写入
- 性质: 纯文档/报告, 无冒烟 (不改产品代码)

## 0. 假设表

| # | 假设 | 依据 | 置信 |
|---|------|------|------|
| A1 | 基线为 beta 头 e7ce9f6 | `git ls-remote origin refs/heads/beta` 实核 | 高 |
| A2 | main 头 f3d9634 与线上锚点一致 | ls-remote + 本地 main log | 高 |
| A3 | 在飞分支 7454(去18帽)/7455(reconciler 合 beta)/7446(merge-FJ) 未合入 beta | 任务给定; 分支头仅在 ls-remote 观察, 不读其 diff | 中 |
| A4 | 7413/7414 探活在改: beta 树内 `rg '7413|7414'` 0 命中, 说明改动未落 beta | rg 实跑 | 高 |
| A5 | 重复判定按"行为是否相同"而非同名函数 | 任务要求 | - |
| A6 | 排除 vendor/node_modules/生成物/reports 归档 | 口径见 §1 | 高 |

## 1. 范围与排除口径

- 分析对象: `internal/`, `cmd/`, `scripts/`, `test/`, `tests/`, `deploy/` 中的源码与脚本。
- 排除: `.git/`, `reports/` 历史归档报告 (本报告目录除外), `docs/` 中的说明与图片, 生成物, 二进制, `go.sum`。
- 不整读大文件; 以 `rg` 定位 + 小段上下文读取。

## 2. 族清单 (骨架, 待填充量化)

1. git 操作 (ls-remote/clone/ancestry/配方)
2. cred capability
3. probe 探活 (7413/7414 在飞, 只盘点不重复设计)
4. collect/状态表与 DB 辅助 (SQLite 打开/migration/信封新鲜度)
5. HTTP 辅助 (client/重试/JSON 错误)
6. 重试退避/AIMD/熔断
7. 日志
8. 配置加载 (env/JSON/settings)
9. 派发/队列/reconciler 共用判定 (实活/僵尸/静默 length)
10. 冒烟与测试夹具 (fixture DB/假后端/验收脚本)
11. dash 前后端辅助

## 3. 已有共享模块清单

(待填)

## 4. 模块化分批

(待填)

## 5. 不该合并的反例

(待填)

## 6. UNKNOWN

(待填; 缺失不等于 0)
