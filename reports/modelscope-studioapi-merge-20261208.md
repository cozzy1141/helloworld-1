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
