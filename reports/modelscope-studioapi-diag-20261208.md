# ModelScope CN StudioApiError 诊断（2026-12-08）

## 段 1：后端与 Gate0（推送单元 1）

结论：Gate0 通过；诊断结论采用 pool 已收割转录，本次只重做修复与验证。

实际后端：local / pi-remote 未证实。证据：环境未设置 PI_BACKEND、PI_REMOTE；仅见 PI_SESSION_ID 等会话变量。hostname=05739eaf69cf，PWD=/tmp。若预期为 pi-remote（Colab 租约），当前会话未提供远端后端标识，故按 local 记录并说明原因。

时间：2026-12-08T13:23:40Z。

Gate0 证据：
- `mkdir -p ~/.config/git` rc=0。
- `cp /work/credstage/.git-credentials ~/.config/git/credentials` rc=0；`chmod 600` rc=0；目标 397B/600。
- `git config --global credential.helper store --file=$HOME/.config/git/credentials` 仅写路径，无凭据内容。
- staged token 仅 stat：`/work/ms-token-stage-20261208/token-staging` 39B/600；本次段 1 未读取、未复制、未打印。
- `git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/main refs/heads/diag/modelscope-studioapi-20261208` rc=0。
- `main = b11d22e0dc39e529780ea0d4085aa348193c3688`，`diag = 5891564f7359b7f73bc405d1c62215bb1b61b435`，均与预期一致。

克隆远端固定 URL 并检出 `diag/modelscope-studioapi-20261208`，HEAD=5891564f...b435。未碰 main、未合 main、未推 main、未本地打包。

STATUS: IN_PROGRESS（marker 待最终段）
