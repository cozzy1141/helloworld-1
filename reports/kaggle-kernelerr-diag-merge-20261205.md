# kaggle kernel_error 诊断抓取 — 串行合入报告 (3430 → main)

状态：**DONE**（合并完成、双侧对账对称差 0、main 已推进）

- 显式远端：https://github.com/stickland1101/colab-lab.git （仅此显式远端，未从任何租约文件推断）
- 合入源：`feat/kaggle-kernelerr-diag-20261205` @ `5a9e0bbd51f78a765e62b09c118153b8c8dd728f`
- 基线 main：`e9ddb0344b171b4ec28da9832e532eac30a8bdcc`
- 合入分支：`merge/kaggle-kernelerr-diag-20261205`
- 独立复验参照：`verify/kaggle-kernelerr-diag-20261205` @ `042c795`，报告 `reports/kaggle-kernelerr-diag-verify-20261205.md`（V1–V6 全 PASS，25F/1295P vs 25F/1292P 对称差 0，定向 91 passed）

## 1. Gate0

| 项 | 结果 |
| --- | --- |
| `~/.config/git/` | 已创建 |
| 凭据 stage | 自 `/work/credstage` 双路径（`.config/git/credentials` / `.git-credentials`）复制到 `~/.config/git/credentials`，`chmod 600`；凭据值未打印、未写入任何报告/仓库文件 |
| `git ls-remote` rc | 0 |
| main 前提 | `e9ddb0344b171b4ec28da9832e532eac30a8bdcc`（== 期望，未漂移） |
| feat 前提 | `5a9e0bbd51f78a765e62b09c118153b8c8dd728f`（== 期望，未漂移） |
| 骨架提交 | `a8de4468b8ece09991c145d11eb5362dc6042c3a`（仅报告骨架）已推送，并经 `git ls-remote` 回验在远端后才开工 |

前提未破裂，无需变基或按新基线重做；feat 未动，正常合入。

## 2. 合并提交与父链

```
f494c79 merge(kaggle-kernelerr-diag): feat/kaggle-kernelerr-diag-20261205 → main (capture kernel_error diagnostics before retire)
parents: a8de446 5a9e0bb

*   f494c79 (merge, --no-ff)
|\
| * 5a9e0bb fix(kaggle): capture kernel_error diagnostics before delete
| * 53d2084 docs(kaggle-kernelerr): checkpoint diagnosis before rebase
| * 80a80e3 chore: add kaggle kernel error diagnosis report skeleton
* | a8de446 docs(kaggle-kernelerr-diag-merge): report skeleton
|/
* e9ddb03 (基线 main, kaggle-queue-patience merge)
```

- 合并策略 `ort`，**零冲突**（含 `harness/` 实现面，未出现任何冲突，无需人工并集处置）。
- `git diff --stat main HEAD`（对基线 e9ddb03）：4 文件，+386/−4
  - `harness/kaggle_lease.py` +127/−4（诊断抓取 + token 形状脱敏 + 原子写 0600 + last_error 追加）
  - `tests/test_kaggle_lease.py` +78
  - `reports/kaggle-kernelerr-diag-20261205.md` +167（实现侧报告，来自 feat）
  - `reports/kaggle-kernelerr-diag-merge-20261205.md`（本报告）
- 实现内容与复验对象一致：`kernel_error` 退役时先 `_capture_kernel_error()` 抓 logs/output（先抓后删）、落盘前 `_redact`/`_redact_bytes` 脱敏（已知 secret + 32+ 长 token 形字符串）、抓取/落盘异常只记 `last_error` 不抛错（不阻塞删除 kernel 与 `successor_needed` 接班）。

## 3. 定向测试

```
pytest tests/test_kaggle_lease.py tests/test_claim.py -q
91 passed in 26.70s
```

期望 91 passed，实测 91 passed。

## 4. 双侧全量对账（同口径同环境）

口径：合并树 `f494c79`（worktree `/tmp/kmerr-merge`）vs 基线 `e9ddb03`（worktree `/tmp/kmerr-base`），同一解释器/依赖/参数 `pytest -q -p no:randomly`，两段双侧都实跑。

| 段 | 基线 e9ddb03 | 合并树 f494c79 | 差异 |
| --- | --- | --- | --- |
| 非慢段全量（`--ignore=tests/test_snt2_hazard_estimator.py`） | 25 failed / 1283 passed（415.62s） | 25 failed / 1286 passed（226.55s） | passed +3，failed 0 |
| 慢段单文件（`tests/test_snt2_hazard_estimator.py`） | 0 failed / 9 passed（197.21s） | 0 failed / 9 passed（373.69s） | 0 |
| **合计** | **25 failed / 1292 passed** | **25 failed / 1295 passed** | **passed +3，failed 0** |

- 失败集对称差：对两段 `FAILED ...` 行去重排序后 `diff`，**空输出（rc=0），对称差 = 0**。
- 失败集构成（双侧完全一致，均为环境缺失类预存在失败，与本合入无关）：
  `test_colab_auth.py` 7、`test_run_remote.py` 5、`test_login_start.py` 4、`test_login_finish.py` 3、`test_env_report.py` 2、`test_remote_runner.py` 2、`test_admin_app.py` 1、`test_config.py` 1（共 25）。
- 计数判据：合并树 passed = 基线 +3（1283→1286 非慢段；总计 1292→1295），与复验轮（25F/1295P vs 25F/1292P）完全对齐，两侧计数均对上后才推进 main。

## 5. main 推进与祖先核验

- 推送：`merge/kaggle-kernelerr-diag-20261205` → `origin/main`（fast-forward：`e9ddb03..bf174ef`，未强推）。
- `git ls-remote` 回验（推送后实测快照）：
  - `refs/heads/main` = `bf174ef…` → `28020fb…`（随本报告回填提交前进，均为 fast-forward）
  - `refs/heads/merge/kaggle-kernelerr-diag-20261205` = 与 main 同尖（main == 合并分支尖，逐次 fast-forward）
  - `refs/heads/feat/kaggle-kernelerr-diag-20261205` = `5a9e0bbd51f78a765e62b09c118153b8c8dd728f`（仍为合入前哈希，未被改写）
- 合并提交：`f494c7988761195aef78f8d655d8e7ebea22014a`（父 `a8de446` + `5a9e0bb`），已落在 `origin/main` 历史中（`merge-base --is-ancestor f494c79 origin/main` → rc=0）。
- 祖先核验（对 `origin/main`）：
  - `merge-base --is-ancestor 5a9e0bb… origin/main` → **rc=0**（feat 5a9e0bb 是 main 祖先）
  - `merge-base --is-ancestor e9ddb03… origin/main` → **rc=0**（基线 main 仍是祖先，历史未改写/未强推）

> 说明：main 尖 = 本 lane 合并分支尖（合并提交 `f494c79` 之后依次为报告提交 `bf174ef` 与本回填提交，均为普通 fast-forward 追加）。上表哈希为各次 `git ls-remote`/`is-ancestor` 实测值；因报告本身随合并点之后入仓，main 尖会随这些文档提交前进，判据以“合并提交在 main 历史中 + feat 为祖先”为准。

## 6. 范围声明

本 lane 只做合入：未部署、未拉 GHCR 镜像、未重启控制器、未启动任何 Kaggle kernel、未改预算文件与控制器运行副本、未改 probe agent 与 spec。部署由监督轮在本 lane 收割后执行（须在 2026-12-06 08:00 A/B/C/D 探针矩阵前完成）。

KAGGLE-KERNELERR-MERGE-DONE
