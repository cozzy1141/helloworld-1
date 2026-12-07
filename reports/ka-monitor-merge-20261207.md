# KA-monitor 合入刀 — 最终报告 — 2026-12-07

- 任务：`fix/colab-keepalive-monitor-20261206` 合入 `main`（本仓唯一 main 写者；合入后不部署，GHCR 车由监督接力）。
- 远端（显式，未从租约文件推断）：https://github.com/stickland1101/colab-lab.git
- 状态：**合入完成、双侧对称差 0、生产开关仍默认关；不部署，交监督 GHCR 车。**

## Seg0 Gate0

- `mkdir -p ~/.config/git`；`cp /work/credstage/.git-credentials ~/.config/git/credentials`（chmod 0600；凭据值永不输出、未入报告）。
- `GIT_TERMINAL_PROMPT=0 git ls-remote https://github.com/stickland1101/colab-lab.git` **rc=0** 自证。
- 开工回读（任务书值一致，无漂移）：候选 `fix/colab-keepalive-monitor-20261206`=`dca82ed2971d3dfdac90ede80d812ef0fc1b2d94`，`main`=`aad9398c76d533cfe4dbb7fe60bfff38a0cc7933`（基准未推进，无需 rebase）。
- 骨架先行：骨架提交 `0895eeb634126be845a305fe21a3b2580b3eb932`（本报告骨架）先推候选分支（`dca82ed..0895eeb`），再动代码/合入。

## Seg1 回读与复验结论确认

- merge-base(main, 候选)=`5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`；`git merge-base --is-ancestor 1bd3e2b aad9398` rc=1（修复开工时未在 main）。
- 三点 diff `5f5372e...0895eeb` 仅 4 文件：`harness/executor_lease.py`、`tests/test_executor_lease.py`、`reports/colab-keepalive-monitor-fix-20261206.md`、`reports/ka-monitor-merge-20261207.md`。
- main 自基线对修复文件的漂移：仅 `executor_lease.py` 43 行（plug-provider：`provider_status` 发布、`_pi_version_from_package` 懒导入等，hunk 位于 :50/:647/:1036，与修复区不重叠）；`tests/test_executor_lease.py` 未改。
- 复验结论（`verify/colab-keepalive-monitor-20261206` @ `85c2e15`，报告 `reports/colab-keepalive-monitor-step6-20261206.md` 在案）：代码复验 **PASS**（定向 5/5、整文件 93、双侧逐文件对称差 ∅）；生产启用 **未通过**——开关保持默认关，Seg5 四门 1过/1部分/2未就绪，A/B 不得开跑。

## Seg2 双侧全量对账（本 lane 全新跑，未沿用他人日志）

- 口径：隔离 worktree 同机同解释器（Python 3.13.18 / pytest 8.4.2），单进程全量
  `python3 -m pytest -q -p no:cacheprovider -p no:randomly`；`/tmp/ka-wt-main` @ `aad9398c`，`/tmp/ka-wt-merge` @ `a6f2dd8`；两侧 tests/ 文件集合 diff 空。未用 sleep/retry/Skip/放宽断言。
- 双侧 rc 与终值：
  - 主头 `aad9398c`：**rc=1**，`25 failed, 1378 passed, 8 skipped in 804.68s`
  - 合并树 `a6f2dd8`：**rc=1**，`25 failed, 1382 passed, 8 skipped in 807.64s`（+4 恰为候选净增 KA 测试）
- 失败集对称差：**0**——`grep '^FAILED' | sort` 双侧各 25 行，`diff` 为空，`SYMMETRIC-DIFF-EMPTY`，cand-only=0、base-only=0。
- 失败构成（双侧逐名一致）：test_admin_app 1、test_colab_auth 7、test_config 1、test_env_report 2、test_login_finish 3、test_login_start 4、test_remote_runner 2、test_run_remote 5。
- 归因分开报：**脚本/收集错误 0**（两侧 pytest 均跑完并打印终态 summary 行，rc=1 纯由测试失败造成，无 collection/harness error）；**测试失败 25**，全部为既有环境失败且双侧一致：21× `ModuleNotFoundError: No module named 'mcp_server_colab_exec'`（环境缺依赖）+ test_config 1（HOME 路径 `/tmp/.config` vs `/root/.config`）+ test_env_report 2（环境键）+ test_admin_app 1（可选依赖文案）；双侧错误型别 profile diff 空。
- 定向复核（合并树）：`pytest tests/test_executor_lease.py` → **93 passed, rc=0**（主头侧 89，净 +4）。
- 判定：**PASS**（对称差 0；25F 为基线环境失败，非本刀引入）。

## Seg3 合入事实 + 开关核验 + 部署交接

- 合入：merge lane `merge/ka-monitor-20261207`，`git merge --no-ff 0895eeb` 零冲突（merge-tree 预演 rc=0，树 `383b8498` = 合入树 `383b8498`）。
- **合入提交 `a6f2dd80bec6307fe2f6930ac2b376beb591cabe`**，parents `aad9398c76d5…` + `0895eeb6341…`（代码提交 `1bd3e2b`），`git push origin merge/ka-monitor-20261207:main` 快进 `aad9398..a6f2dd8`；ls-remote 回读 main=`a6f2dd8` 一致。
- 合入 diff 文件清单（相对 aad9398）：`harness/executor_lease.py` M、`tests/test_executor_lease.py` M、`reports/colab-keepalive-monitor-fix-20261206.md` A、`reports/ka-monitor-merge-20261207.md` A（本报告）。
- 代码面核验：`diff aad9398 a6f2dd8 -- 两代码文件` 与候选三点 diff 内容逐行一致（473 行，仅 hunk 行号因 main 侧漂移偏移）；`admin_app.py`/`colab_templates.py`/`config.py` 合入 0 行改动。
- **keepalive 生产开关合并后仍默认关**（在已推送的 main `a6f2dd8` 树实测）：
  - flag 默认值：`harness/executor_lease.py:269` `bootstrap_blocking: bool = False`（合入 diff 未改该默认）；`:276` `blocking_maintenance_policy: str = "queue"`；`:281` `restart_serve_timeout_s: int = 300`。
  - 配置回读：`LeaseConfig().bootstrap_blocking is False`、`blocking_maintenance_policy == 'queue'`、`restart_serve_timeout_s == 300`。
  - 控制面/模板：`admin_app.py:361` `BRIDGE_BOOTSTRAP_BLOCKING` env 未设时报告 `"0"`；`colab_templates.py:654` 渲染默认 `"0"`（`BOOTSTRAP_BLOCKING_DEFAULT=False`）。
- 部署交接（本 lane 不构建、不部署）：GHCR 车由监督接力——构建并推含 `a6f2dd8` 的镜像、宿主 sync 拉新镜像、控制器重启后冲烟；S0/S1/A-B 仍按 verify 报告解堵顺序，生产开关保持默认关直至另行授权。
- 纪律自证：只写 main（本报告分段提交）与候选分支骨架；未改代码、未重跑全量（本段之前）、未部署、未动其他分支、未改网关凭据；凭据仅 0600 落盘供 git 使用。

KA-MONITOR-MERGE-DONE
