# bridge pi-acp settled pin 三处对齐修复（实施）

Status: **IN-PROGRESS**（seg0 骨架）
Scope: 分支-only `fix/piacp-pin-align-20261206`；禁写 main、禁部署、禁改启用门；
只改登记面，不重建 dist、不上传 artifacts bundle。
Lane: pin-align（前置 3662 合入后复验以 `PIACP-SETTLED-POSTMERGE-PARTIAL` 定性；
本次改对齐修复法，不复用其只读结论冒充修复）

- Destination remote（显式，未从租约文件推断）:
  `https://github.com/stickland1101/bridge.git`
- 背景报告: `verify/piacp-settled-postmerge-20261206 @1471061`
  `reports/piacp-settled-postmerge-20261206.md` §9.1/§4
- colab-lab 对照面（显式、只读，禁写其 main）:
  `https://github.com/stickland1101/colab-lab.git`

## 0. Gate0（本 lane 实测）

- `mkdir -p ~/.config/git`；从 `/work/credstage/.git-credentials` 复制到
  `~/.config/git/credentials` 并 `chmod 600`（`stat` 600）；
  `git config --global credential.helper store`、
  `credential.store ~/.config/git/credentials`。凭据值未打印、未落盘入报告。
- `timeout 60 git ls-remote https://github.com/stickland1101/bridge.git HEAD refs/heads/main`
  -> rc=0，main `7b4adb2c96f30f56a307c8b1153a6b79f3e8e33b`。
- `timeout 60 git ls-remote https://github.com/stickland1101/colab-lab.git HEAD refs/heads/main`
  -> rc=0，main `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`。
- 取仓：独占目录 `/work/piacp-pin-align-20261206`，
  `git clone --filter=tree:0 --sparse --branch main <显式 URL>` + sparse-checkout；
  worktree 宿主 hostname `fb4f7d79cbca`（执行端）。

## 1. 待钉死问题（seg1 续）

- 谱系 A: `c3834966465803081d543f184d1ed3aaf1fc11e6a767e29dda733a42f57f9602`
  （3662 §4：bridge-artifacts sidecar + bridge `internal/artifact/agents.json` @`7b4adb2`）
- 谱系 B: `a5d0223886245cfc848efdfd2057c275423e028fd4d13c914c00f6e19326630b`
  （3662 §4：artifacts 实际文件 608639 bytes + colab-lab 两文件 @`5f5372e` +
  本机 `/work/pi-acp-pkg.cjs`，本 lane 已只读 `sha256sum` 复核一致、608639 bytes）

须以构建/提交证据二选一钉死：哪一为现行 dist 谱系、另一为 stale 登记；
钉死依据、改动文件、双侧数字见终稿。

## 2. 推送回读（逐段）

| 段 | 提交 | 内容 | 回读 |
|---|---|---|---|
| seg0 骨架 | 本提交 | Gate0 + 待钉死问题 | push 后 `ls-remote refs/heads/fix/piacp-pin-align-20261206` 回读 |
