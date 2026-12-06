# Kaggle nonce dataset-ready 竞态修复合入报告（终稿）

- 任务: colab-lab Kaggle nonce dataset-ready race fix 串行合入 main（本仓唯一写者；只合入不部署/不重启控制面/不启动 kernel）
- 显式远端: `https://github.com/stickland1101/colab-lab.git`（未从租约文件推断）
- 前提头(main): `a1e39b6cbf776512569d2d3b1c444b5dda18a949`
- 候选: `fix/kaggle-nonce-dataset-ready-20261206` @`7936b0a1b33ef780339729d82adfca325c6c2016`
- 合入分支: `merge/kaggle-nonce-ready-20261206` @`3cb76aea367772851e8ad40298fbbc68d1968bc9`
- 合入树: `e88925fff4ae796fa4072039e8d153b87ea616f9`（merge commit `84583f8`，parents `c580649` + `7936b0a`）
- 工作区: `/work/colab-lab/repo`（主克隆）、`/work/colab-nonce-base`（baseline 全量）、`/work/colab-nonce-merged`（merged 全量）；两者均为完整 checkout，`kaggle/` 在位（非 sparse，无假失败风险）
- 终态 main: `3cb76ae`（FF `a1e39b6..3cb76ae`，无 force）

## 状态: DONE（双侧对账绿 + FF main + 本报告入 main）

## 第 1 节 合入面（树复核）

- `git diff --stat a1e39b6...7936b0a`（merge-base `5f5372e` 起算）尾行：`5 files changed, 559 insertions(+), 1 deletion(-)`。
- 5 文件：`harness/kaggle_lease.py` +93、`kaggle/bootstrap.py` +107/-1、`tests/test_kaggle_lease.py` +121、`tests/test_claim.py` +117、`reports/kaggle-nonce-ready-fix-20261206.md` +122。
- 合入方式：merge commit `84583f8`（base main `a1e39b6`，merge-base `5f5372e`），`git merge-tree --write-tree` 预测树与实际树一致、无冲突。
- 候选无需 rebase：`a1e39b6` 已是合入头祖先（`git merge-base --is-ancestor a1e39b6 3cb76ae` rc=0），合入分支已基于 `a1e39b6` 完成 merge，故直接以 `3cb76ae` 作为 merged 头。
- 合入分支相对 main 的净变更：上述 5 文件 + 报告（`reports/kaggle-nonce-ready-merge-20261206.md`）。

## 第 2 节 双侧全量对账（baseline vs merged）

| 侧 | 头 | 结果 | 日志 | 失败集 |
| --- | --- | --- | --- | --- |
| baseline | `a1e39b6` | `25 failed, 1366 passed in 591.54s` | `/work/merge-base-full2.log` | `/work/merge-base-fails2.txt`（25 行） |
| merged | `3cb76ae`（树 `e88925ff`） | `25 failed, 1373 passed in 432.76s` | `/work/merge-merged-full3.log` | `/work/merge-merged-fails3.txt`（25 行） |
| 候选（参考） | `7936b0a`（旧 base `5f5372e`） | `25 failed, 1307 passed in 427.49s` | `/work/merge-cand-full2.log` | `/work/merge-cand-fails2.txt`（25 行） |

- **失败集对称差 = 0**：`diff merge-base-fails2.txt merge-merged-fails3.txt` 空输出，`comm -3` 亦空；两侧各 25 条、逐条同名同序。
- 通过数差 `1373 - 1366 = +7`，来自本次合入新增用例；定向复核 `tests/test_kaggle_lease.py tests/test_claim.py` → `98 passed in 17.58s`（merged 树）。
- 25 条失败均为**环境性、与本次修复无关**且在两侧完全同构：`ModuleNotFoundError: No module named 'mcp_server_colab_exec'`（21 条，含 `harness/colab_auth.py`/`login_start.py`/`login_finish.py`/`test_remote_runner.py` 的导入链）与 HOME 假设差异（`PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')`）等。baseline 侧同因同量，判定为既存环境噪声，非合入引入。

## 第 3 节 flake 裁决（cpu_runner 时序）

- 隔离双跑证伪：cpu_runner 相关 19 用例，baseline 侧 5 轮、merged（合入树）侧 5 轮，**10/10 轮全绿**（`19 passed`，2.76s–3.50s）。
- 日志：`/work/kn-cpu-flake-base.log`、`/work/kn-cpu-flake-cand.log`。
- 裁决：cpu_runner 时序 flake **不成立/已证伪**（双侧均无法复现），不进入失败集，不影响对称差 0 的结论。

## 第 4 节 与 conv3803 独立复验的衔接

- conv3803 双侧对称差 0、snt2 9P 的 PASS 结论已封板，**本刀未重做复验**（遵守"不要重做复验"约束）。
- 本刀新增证据与 3803 结论方向一致、互不冲突：3803 覆盖 snt2 场景（9P），本刀覆盖全量 pytest 双侧对账（25F/25F 同构、对称差 0）+ cpu_runner flake 双跑证伪。
- 因此 3803 的封板结论继续有效，本刀仅补上"合入树 vs main"的全量对账与合入落地。

## 第 5 节 推送与检查点（防租约死亡）

- 检查点（前任刀 conv3944 死于租约迁移耗尽，baseline 全量 87% 时租约 1006 死亡）：合入分支 `3cb76ae` 已在远端（含 merge `84583f8` + 报告骨架），本刀不重做、只对齐本地（本地 `6787285` 与 `84583f8` 树相同 `e88925f`，已 reset 到远端头，无工作丢失）。
- 本刀续跑期间两次上游终局错误 `403 inference_blocked`（凭据池间歇封禁）导致 turn_end=rejected，由 stopReason 看守重启；每次重启后先 `ls-remote` 复核再续跑，已推检查点不重做。
- FF 推 main：推前 `ls-remote` 复核 `main==a1e39b6` → `git push origin 3cb76ae:main`（无 force）→ 回读 `main==3cb76aea367772851e8ad40298fbbc68d1968bc9`。
- 本报告 commit 后再次 `ls-remote` 回读 main 头。

## 第 6 节 硬约束遵守

- 只合入不部署：未部署、未重启控制面服务、未启动 kernel。
- 未改启用门/probe spec；未本地打包；未打印任何密钥/token/nonce 明文（凭据仅 `0600` 落 `~/.config/git/credentials`）。

KAGGLE-NONCE-READY-MERGE-DONE