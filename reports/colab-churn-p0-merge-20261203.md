# churn P0-1 合并报告（2026-12-03，r26 续跑）

状态：**PASS（仅合并 main，未部署、未本地打包、未改动生产配置/容器）**

## 合并结果

| 项 | 值 |
| --- | --- |
| 检查点分支 | `churn-merge-20261203` |
| 合并提交 | `34df39a67e16d3a97a17001c488f26b0f8875b59` |
| 第一父（main） | `d0c110d68366006d78e679b6a2d8a71cfa32e93f` |
| 第二父（fix） | `202dffbba95aea7f3a1de21638ad0f0422fd836c` |
| 合并冲突 | 0 |
| 合并树 vs main | 8 files changed, 1187 insertions(+), 32 deletions(-) |

## Gate0（ls-remote 实测）

| ref | 实测 | 期望 |
| --- | --- | --- |
| main | `d0c110d68366006d78e679b6a2d8a71cfa32e93f` | d0c110d（派发值，未前进）✅ |
| fix/colab-churn-p0-r2-20261203 | `202dffbba95aea7f3a1de21638ad0f0422fd836c` | 202dffb ✅ |
| churn-merge-20261203 | `34df39a67e16d3a97a17001c488f26b0f8875b59` | 34df39a ✅ |

main 未前进，直接采用检查点合并提交。凭据文件仅 `ls -l` 核实存在与权限（`-rw-------`），未读取内容、未打印任何凭据值。

## 失败集对照（同环境：Python 3.13.18 / pytest 8.4.2）

口径说明：
- merged = 合并树 `34df39a`；target = 修复分支 `202dffb`；base = `23fb55a`
  （`fix/colab-churn-p0-20261203` tip，非 main tip；main tip 为 `d0c110d`，作为合并目标）。
- 按 2672 既有结论复验 target/base 失败集一致，合并侧须与 target 0 差异。

| 树 | 提交 | 结果 | 耗时 | FAILED/ERROR 数 |
| --- | --- | --- | --- | --- |
| merged | 34df39a | 25 failed, 1035 passed | 230.26s | 25 |
| target | 202dffb | 25 failed, 1001 passed | 184.79s | 25 |
| base | 23fb55a | 25 failed, 998 passed | 177.10s | 25 |

失败集 `comm` 结果：
- merged vs target：**0 差异**（逐条一致）
- target vs base：**0 差异**

通过数差异解释：target 较 base +3（fix1 新增 3 个测试）；merged 较 target +34
（main 侧既有用例并入且全部通过）。失败集无任何新增/消失项。

失败项全部为环境依赖缺失类（`test_colab_auth` 7、`test_login_start` 4、
`test_run_remote` 5、`test_login_finish` 3、`test_env_report` 2、`test_config` 1、
`test_admin_app` 1、`test_remote_runner` 2），三树完全一致。

命令：
```
python3 -m pytest -q --tb=no -p no:cacheprovider -rfE
```
日志：`/work/regress-{merged,target,base}-r26.log`，失败集：`/work/fail-*-r26.txt`。

## 定向四文件复核（merged 树）

```
pytest -q tests/test_rotation.py tests/test_rotation_controller.py \
          tests/test_rotation_l2fix3.py tests/test_executor_lease.py
→ 296 passed in 7.25s
```
与 2641/2682 读数一致。

## 祖先核实

- `merge-base --is-ancestor 202dffb 34df39a` → OK（本地）
- `merge-base --is-ancestor d0c110d 34df39a` → OK（本地）
- 推 main 后以 `merge-base --is-ancestor 202dffb origin/main` 复核（见推送记录）。

## 密钥扫描

对 `git diff d0c110d 34df39a`（1645 行）扫描明文
`password|passwd|secret|api_key|token = "..."`、`ghp_*`、`sk-*`、`AKIA*`
模式：**0 命中**。

## 边界声明

- 仅合并并推送 main；未部署、未重启容器、未本地 `docker build`、未打包。
- 未修改生产配置。
