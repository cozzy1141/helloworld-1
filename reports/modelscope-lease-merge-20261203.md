# P1-S4B-MERGE-R3：modelscope-lease 合并报告（20261203）

- Lane：合并续跑（R3）
- 分支：`s4b-merge-20261203`
- 检查点：`e4036b3`（based on `origin/main` = `decee4a`）
- 结论：**定向 69 passed（34+30+5）/ 全量待补**，未部署

## 1. 前提核对

| 项 | 期望 | 实测 | 判定 |
| --- | --- | --- | --- |
| `origin/main` | `decee4a` | `decee4a7a79ed0165704841c7fd8f55ee81d5391` | ✅ 未前移 |
| `origin/s4b-merge-20261203` | `e4036b3` | `e4036b397c0348436acc55958144550825315d3b` | ✅ |
| `decee4a..origin/main` 提交数 | 0 | 0 | ✅ 无需 rebase |
| 检查点相对 main | 线性单提交 | `e4036b3` 唯一，`git log --oneline origin/main..HEAD` 仅 1 条 | ✅ 可快进 |

因 main 未前移，检查点基线保持 `decee4a`，**未执行 rebase**（无新基线）。

变更面（`git diff --stat origin/main..HEAD`，5 文件 / +2817）：

```
 harness/__main__.py                  |    1 +
 harness/modelscope-accounts.json     |   45 +
 harness/modelscope_lease.py          | 1686 +++++++++++++++++++++++
 reports/modelscope-lease-20261203.md |  209 +++++
 tests/test_modelscope_lease.py       |  876 ++++++++++++++++++
```

## 2. Blob 前缀核对

| 文件 | 期望前缀 | 实测 blob | 判定 |
| --- | --- | --- | --- |
| `harness/modelscope_lease.py` | `c7443ef5` | `c7443ef5a9c8bab919e2154f0b9bae3feb67497f` | ✅ |
| `harness/modelscope-accounts.json` | `ddfb96ed` | `ddfb96ed3812c4a5f8a266e2bab37eb06b48cb41` | ✅ |
| `tests/test_modelscope_lease.py` | `f22fca60` | `f22fca605b0518c6ec20f86fcaf2cc69c04fbafe` | ✅ |
| `reports/modelscope-lease-20261203.md` | `35c1637a` | `35c1637a55617a486e99560756d4fcf8b17f67fe` | ✅ |
| `harness/__main__.py` 双注册 | 各一行 | L29 `"kaggle-lease": "kaggle_lease"`、L30 `"modelscope-lease": "modelscope_lease"` | ✅ |

## 3. 定向测试

命令：

```
python3 -m pytest -q -p no:cacheprovider \
  tests/test_modelscope_lease.py tests/test_kaggle_lease.py tests/test_harness_main.py
```

结果：**69 passed, 8 subtests passed in 3.55s**（预期 34 + 30 + 5 = 69，全过，无 skip/xfail）。

### CLI 冒烟

```
python3 -m harness modelscope-lease status   → 退出码 0
```

输出为租约状态 JSON（2 条 active 租约：`stickland/bridge-ms-cozzy1146#g1`、`stickland/bridge-ms-stickland#g1`；budget 各 7/20；`secret_channel: secrets`）。
敏感字段扫描（token / access_token / refresh_token / nonce / secret / password / cookie / authorization / Bearer / sk-）命中数 **0**，**未打印任何 token/nonce 明文**；凭据仅以 `sites.*.token_file` 路径与 `secret_channel=secrets` 引用。

### 凭据洁净

对 4 个新增文件做明文密钥模式扫描（`sk-…`、`ghp_…`、`ms-…`、`Bearer <long>`、`"token": "<long>"`）：命中 **0**。
`modelscope-accounts.json` 仅含 slug/site/owner/enabled/并发与日配额/备注，无任何密钥值。

## 4. 全量回归

（续跑中，见下节提交）

## 5. 续跑说明

（待补）

## 6. 未部署声明

（待补）