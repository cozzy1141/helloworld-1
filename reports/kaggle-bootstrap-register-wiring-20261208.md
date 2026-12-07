# Kaggle bootstrap serve 注册接线修复 — 20261208

分支：fix/kaggle-bootstrap-register-wiring-20261208（从 main 32bf479 切）
远端：https://github.com/stickland1101/colab-lab.git
范围：branch-only，只实现+自测+报告，不合 main、不部署、不重启控制器。

## Gate0（开工前提）

### 0.1 凭据预同步
```
$ mkdir -p ~/.config/git && cp /work/credstage ~/.config/git/credentials && chmod 600 ~/.config/git/credentials && git config --global credential.helper store
Gate0.1 OK rc=0
```

### 0.2 ls-remote 实测 main 头（禁止从租约文件推断）
```
$ git ls-remote https://github.com/stickland1101/colab-lab.git HEAD
32bf479aee297aa14716da1a7df56f193f5ae87e	HEAD
ls-remote rc=0
```
结论：实测 main HEAD = 32bf479aee297aa14716da1a7df56f193f5ae87e，与任务给定前提 32bf479 一致，无需重对齐。

### 0.3 clone + 切分支 + 推骨架 checkpoint
```
$ git clone https://github.com/stickland1101/colab-lab.git colab-lab-work
$ cd colab-lab-work && git checkout -b fix/kaggle-bootstrap-register-wiring-20261208 32bf479aee297aa14716da1a7df56f193f5ae87e
Switched to a new branch 'fix/kaggle-bootstrap-register-wiring-20261208'
```
本段（Gate0）写入后立即推送 checkpoint。
```
$ git add reports/kaggle-bootstrap-register-wiring-20261208.md && git commit -m "docs(kaggle-register-wiring): Gate0 checkpoint" && git push -u origin fix/kaggle-bootstrap-register-wiring-20261208
```
