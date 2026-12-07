# bootstrap 自带 gitcred staging 根治（fix/bootstrap-credstage-20261207）

状态：DONE（实现+确定性测试+双侧全量对账完成；分支-only，main 未写）

- 显式远端：https://github.com/stickland1101/colab-lab.git（唯一显式远端，未从任何租约文件推断）
- 分支：`fix/bootstrap-credstage-20261207`，基于题面基线 main @`aad9398c`；开工回读远端 main 头并登记漂移：当前 main=`647e54a0`，漂移不硬闯，双侧对账以当前 main 为基线
- 分支提交链：`76c7710` 骨架 → `ad7c147` colab 租约 bootstrap 自带 staging → `ebae84e` generic kernel-blocking 嵌入同一片段（opt-in）→ `c70ede8` 确定性测试
- 凭据值零输出：不进本报告/日志/提交/渲染产物；只记录路径、mode、字节数、rc

## Seg1 Gate0 + 断点核对

- Gate0：`mkdir -p ~/.config/git`；`install -m 600 /work/credstage/.git-credentials ~/.config/git/credentials`（另落 `~/.git-credentials`，均 mode=600 size=397，值未读取/未输出）；`git config --global credential.helper=store`（回读 `store`）；`GIT_TERMINAL_PROMPT=0 git ls-remote <显式远端> refs/heads/fix/bootstrap-credstage-20261207 refs/heads/main HEAD` → **rc=0**（分支头 `ebae84e`、main `647e54a0` 回读一致）
- 断点核对（多次租约迁移后）：远端分支头始终 `ebae84e`，实现（`harness/colab_templates.py` 片段 + `harness/provider_bootstrap.py` opt-in） intact；测试文件在断点后补写提交为 `c70ede8`
- 本租约初始无 `/work/credstage`（复现题面背景：新租约不自带 staging），sync push 后到才完成 Gate0——正是本文要根治的竞态

## Seg1 现行 staging 链梳理与注入点

现行链：relay sync push（控制面 `executor_lease._sync_git_credentials` 经 execute_code 写 `/work/gitcred-stage/.git-credentials`，或 workspace 桥把 `/work/credstage` 推到执行端）→ lane Gate0 手工 `mkdir -p ~/.config/git && cp /work/credstage/.git-credentials ~/.config/git/credentials && chmod 600 && credential.helper=store && ls-remote rc=0`。新租约上 sync push 晚于 lane Gate0，导致 Gate0 反复 BLOCKED，靠人工 sync push 补投。

候选注入点评估：① bootstrap 载荷（租约初始化脚本，`colab_templates._BOOTSTRAP_TEMPLATE` 经 `executor_lease.build_bootstrap` 渲染后跑在执行端）——**入选**，bootstrap 在 lane 之前执行、可读 staging 落点、失败可立即明确报错；② relay 注册回包——舍弃，回包契约不应携带 git 凭据，会扩大秘密面；③ 租约初始化脚本之外的控制面补推——即现行 sync push，保留作为 staging 来源，不作为修复点。
