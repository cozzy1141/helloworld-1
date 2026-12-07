# bootstrap 自带 gitcred staging（fix/bootstrap-credstage-20261207）

状态：WIP（骨架提交，实现/测试/报告陆续提交）

- 显式远端：https://github.com/stickland1101/colab-lab.git（唯一显式远端，未从任何租约文件推断）
- 开工回读远端头：`git ls-remote <远端> HEAD refs/heads/main` rc=0，HEAD=main=`a6f2dd80bec6307fe2f6930ac2b376beb591cabe`（开工时刻读回；任务题面基线 main @`aad9398c`，本分支基于该题面基线创建）
- 分支：`fix/bootstrap-credstage-20261207`（基于 `aad9398c`，不写 main）
- Gate0：`mkdir -p ~/.config/git` + `install -m 600 /work/credstage/.git-credentials ~/.config/git/credentials`（mode=600 size=397，值未读取/未输出）+ `credential.helper=store` + `GIT_TERMINAL_PROMPT=0 git ls-remote <显式远端>` rc=0 自证
- 凭据值零输出：不进报告/日志/提交/渲染产物

BOOTSTRAP-CREDSTAGE-PARTIAL
