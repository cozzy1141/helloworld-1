# Kaggle claim dataset 挂载失败根因诊断（branch-only）

- 分支：`diag/kaggle-mount-rootcause-20261207`
- 基线：`origin/main 647e54a09af7df7083854e130689b650dfa9d42d`
- 远端（显式）：`https://github.com/stickland1101/colab-lab.git`
- 工作目录：`/tmp/kaggle-mount-diag-20261207`（独立克隆 `repo/`）
- 纪律：只建分支、只推该分支；未合 main、未部署、未重启控制器、未推 kernel、未消耗预算。
- Gate0：`mkdir -p ~/.config/git` → 复制 `/work/credstage/.git-credentials` → `chmod 600`
  → `git config --global credential.helper store` → `git ls-remote <显式远端> HEAD rc=0`
  （远端 HEAD `647e54a…`）。凭据值未打印/未落报告。

## 0. 取证边界（先写清楚）

- 指定 token 路径 `~/.config/kaggle/token-staging-campsbalser` 在本执行端不存在；
  仅做存在性检查，未读取/转储任何 token 内容。控制面日志路径在本容器不可见。
- 因此 Kaggle API 只读复核（kernels status/list、datasets list/status/files）无法完成；
  公开匿名探测仅确认 `datasets/list?search=bridge-nonce-0` 返回 `[]`（private），
  `kernels/list?user=balsercamps` 返回 HTTP 401。该缺口在结论中显式保留。
- 可用证据：主代理实证日志摘要、仓库基线代码、既有诊断报告、Kaggle CLI 2.0.2
  本地源码（只读）、离线可重复的 mock API 测试。

（分段写入中：段 1/…）
