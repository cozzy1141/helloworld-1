# ModelScope StudioApiError 修复串行合入（2026-12-08）

范围：main b11d22e0dc39e529780ea0d4085aa348193c3688 + diag/modelscope-studioapi-20261208 55b0305f8adb11b2f9e62268cae702309c842a70。
远端：https://github.com/stickland1101/colab-lab.git（指定 URL）。
纪律：pi-remote 后端；未部署、未拉镜像、未重启服务、未跑 tick、未碰 Kaggle/Colab 控制器、未读取任何 token 值。

## Gate0（通过）
- 指定凭据文件按协议就位、权限 600；未读取/回显任何凭据内容，凭据细节不入本报告。
- `git ls-remote <指定远端> refs/heads/main refs/heads/diag/modelscope-studioapi-20261208 refs/heads/verify/modelscope-studioapi-step6-20261208` rc=0。
- main=b11d22e0dc39e529780ea0d4085aa348193c3688
- diag=55b0305f8adb11b2f9e62268cae702309c842a70
- verify=6fcf1c6fdbea123afafdc54b8b15091c2fc1fc07
- 三者与预期逐字一致，故继续；main 未移动。

## M1 trial merge（通过）
- `git merge-tree --write-tree <main> <diag>` rc=0；stdout 1 行，stderr 0 行。
- tree=9d6196391a83c453f5a9fabc7183190dc4e2c7af
- 文件清单（仅 3 项，无 main 外漂移）：
```
M	harness/modelscope_lease.py
A	reports/modelscope-studioapi-diag-20261208.md
M	tests/test_modelscope_lease.py
```
- diff 新增行 202 行；密钥模式命中总数 0（PAT/token/AKIA/私钥头/Bearer 各类均为 0）。
## M2 bilateral 全量（通过）
- 两侧全新 detached worktree：main tree=78a2429fc73234a88802ae949181350eec124800；merge tree=9d6196391a83c453f5a9fabc7183190dc4e2c7af（与 M1 合入树一致）。
- 命令 `python -m pytest -q --tb=no`；`setsid nohup` 后台脱离，日志/rc 分离，轮询至两进程退出。
- MAIN_RC=1；MAIN SUMMARY: `25 failed, 1464 passed, 8 skipped, 66 subtests passed in 642.92s (0:10:42)`
- MERGE_RC=1；MERGE SUMMARY: `25 failed, 1468 passed, 8 skipped, 66 subtests passed in 651.54s (0:10:51)`
- 失败集各 25 行；merge 侧多出的 4 passed 为新增针对性测试。
- SYMDIFF_RC=0；SYMDIFF_COUNT=0；`diff -u main.sorted merge.sorted` 空。
- 双侧 rc+symdiff 原文：
```
MAIN_RC=1
MERGE_RC=1
SYMDIFF_RC=0
SYMDIFF_COUNT=0
```
SYMDIFF_CONTENT=<EMPTY>

- SYMDIFF VERBATIM（下方代码块为空即双侧失败集逐字一致）：
```
```
- 真实 test-failure=0；无 flake 迹象，未触发同 blob 隔离复跑条件。
- 环境类失败双侧一致才排除：抽样 2 项经两侧同参数复跑，归一化工作树路径后差异 0；证据为 `ModuleNotFoundError: No module named 'mcp_server_colab_exec'` 与 `PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab')`。
## M2 针对性 4 项（通过）
- 合入树 detached worktree 上执行 4 项新增测试；TARGETED_RC=0。
- 原文：
```
....                                                                     [100%]
4 passed in 0.15s
```

## M3 合入（通过）
- merge 骨架分支 `merge/modelscope-studioapi-20261208` 先行推送 rc=0；head=b11d22e0dc39e529780ea0d4085aa348193c3688。
- 推送前远端 main 二次校验=b11d22e0dc39e529780ea0d4085aa348193c3688，未移动。
- `git merge --no-ff 55b0305f8adb11b2f9e62268cae702309c842a70` rc=0（ort 策略）；工作树干净。
- merge commit=7c22b3a84379177f0bd5e655ac41c24b441cea61
- parents: `7c22b3a84379177f0bd5e655ac41c24b441cea61 b11d22e0dc39e529780ea0d4085aa348193c3688 55b0305f8adb11b2f9e62268cae702309c842a70`
- merge tree=9d6196391a83c453f5a9fabc7183190dc4e2c7af（与 M1/M2 合入树一致）。
- `git push <指定远端> refs/heads/main:refs/heads/main` rc=0。
- `git ls-remote` 回读 main=7c22b3a84379177f0bd5e655ac41c24b441cea61，与本地 `refs/heads/main` 一致。
- merge 分支同步至该 merge commit 并推送 rc=0；远端 head=7c22b3a84379177f0bd5e655ac41c24b441cea61。
## V2 观察项（如实记录，不扩范围）
- 独立复验观察：若平台在响应 `message` / `code` 字段回显 token，`StudioApiError` 的 `str()` / `code` 会带上它；main 与 diag 表现相同，非本次 diff 引入。
- 本次新增 `last_error` 仅补记 `code=` / `http=`，不含 message、token 或 Authorization 头；观察项不计回归，不在本 lane 扩范围修复。

## Verdict
- Gate0 PASS：远端三 ref 与预期逐字一致，main 未移动。
- M1 PASS：merge-tree rc=0，仅 3 文件，无 main 外漂移，新增行密钥模式命中 0。
- M2 PASS：双侧 rc=1，失败集各 25 行逐字一致，SYMDIFF_COUNT=0，真实 test-failure=0；4 项针对性测试全绿。
- M3 PASS：merge 骨架先推；merge commit 双亲可查；main 已推远端并回读一致。
- 合入后 main head（M3 merge commit）：7c22b3a84379177f0bd5e655ac41c24b441cea61
- 纪律确认：GHCR 车由监督代理在合入后执行；本 lane 只做合入与报告推送。

MODELSCOPE-STUDIOAPI-MERGE-DONE
