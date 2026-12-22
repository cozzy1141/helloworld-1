# Kaggle 供给切面核查：autostart / 退避(cooldown) / 告警（2026-12-23）

分支：`fix/kaggle-supply-check-20261223`　marker：`KAGGLE-SUPPLY-CHECK-DONE`
隔离目录：`/work/colab-kagglechk-20261223-202074fa`（会话专属，唯一后缀）
会话临时目录：`/tmp/kagglechk-*`

## 1. Gate0 正面条件

| 条件 | 证据 | 结论 |
| --- | --- | --- |
| 落租约宿主 | `hostname` = `07b3821ddae3`；workspace_info control_host=`hcss-ecs-47d5`, remote_root=`/work/colab-lab` | 通过（12 位 hex 主机名不单独作为沙箱证据，结合 workspace_info 路径映射判定） |
| `/work/colab-lab` 是 git 仓 | `git branch --show-current` = `main`，`git remote -v` 有 origin | 通过 |
| remote 经 insteadOf 指向 broker | `git config --get-regexp insteadOf`：`https://github.com/` → `https://code.stickland.top/v1/cred/v1/git/git/github/`（cnb 同理） | 通过 |
| `df >= 20G` | `df -h /work`：overlay 108G，Avail 105G | 通过（105G） |

未触发 blocked 分支；隔离 worktree 由 `git worktree add` 从 `origin/main` 建立，
不使用共享 checkout。

## 2. 核查切面（只核一个）

Kaggle 租约控制器自启看门狗 `harness/kaggle_autostart.py`：
进程缺失/租约陈旧 → 告警 + 拉起；拉起失败/立即又挂 → 指数退避
（60/120/300/600/900s）；恢复健康后清零。接线面：`docker/entrypoint.sh`
（容器 loop）、`harness/keepalive.sh`（cron 遗留）、`harness/__main__.py`
（`kaggle-autostart` registry）。

基线回归（隔离 worktree，未改代码）：

```
$ python3 -m pytest -q tests/test_kaggle_autostart.py tests/test_kaggle_autostart_deploy_20261222.py
24 passed in 10.74s
```

## 3. Checkpoint

本文件为 30 分钟内 checkpoint；后续补充发现、修复、冒烟原文与登记面清单。

## 4. 登记面清单

（待填：registry / env / 双写面 / 冲突面 / schema）

## 5. 冒烟

（待填：模块 / 确切命令 / 结果原文脱敏 rc）

## 6. 新问题

（待填：无则写“无”并给理由）
