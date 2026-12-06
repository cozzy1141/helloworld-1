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

## 1. 两哈希谱系与钉死结论（seg1）

- 谱系 A（stale 登记）: `c3834966465803081d543f184d1ed3aaf1fc11e6a767e29dda733a42f57f9602`
- 谱系 B（钉死值）: `a5d0223886245cfc848efdfd2057c275423e028fd4d13c914c00f6e19326630b`

**结论：B 是现行分发文件谱系，A 是被现行文件取代后未跟更新的 stale 登记。**
二选一钉死依据（构建/提交证据，本 lane 逐提交复算 blob sha256 与字节数）：

| 证据 | 内容 |
|---|---|
| bridge-artifacts `50f3b9f`（2026-11-25） | 首次引入 `pi-acp-pkg.cjs`（607679 bytes）+ sidecar；该时点文件 sha256 == sidecar == `c3834966…`，登记当时正确 |
| bridge `05b7497d`（2026-11-27） | `internal/artifact/agents.json` 首次登记 `c3834966…`（blame 唯此一提交，此后未再触碰该文件），与当时 artifacts 文件一致 |
| bridge-artifacts `04ac1cc`（2026-12-04，artifacts main 头） | 仅改 `pi-acp-pkg.cjs`（+27 行 settle fallback，608639 bytes）→ 文件 sha256 变为 `a5d02238…`，提交信息明记 `sha256 a5d02238… for pi 1.8.0 compatibility`；**该提交未改 sidecar**（stat 1 file changed），sidecar 停留在 `c3834966…` —— stale 化起点 |
| colab-lab `9a65f5d`（2026-12-04，同日） | `fix: pi-acp bundle settle fallback (agent_end idle guard) + sha256 pin update a5d02238`：`harness/artifacts-colab.json` 与 `harness/modelscope_lease.py` 两处由 `c3834966` 同步改为 `a5d02238` —— colab 侧已跟随现行文件对齐（main `5f5372e` 只读复核两文件同为 B） |
| 本 lane 新鲜复算 | artifacts raw 下载文件 sha256 == `a5d02238…`、608639 bytes，与本机 `/work/pi-acp-pkg.cjs` 逐字节 `cmp` 一致；sidecar raw 内容仍为 `c3834966…` |

即：A 只对应已被取代的 607679-byte 旧文件（2026-12-04 前），此后无任何
现行文件/构建以 A 为 sha；两处 stale 登记（bridge `agents.json` +
bridge-artifacts sidecar）都是 Dec4 文件更新时漏跟的登记面。钉死值 = B。
本 lane 只改登记面：不重建 dist（`deploy/docker/pi-acp-mcp-patched-dist.js` 在
`7b4adb2` 与本分支逐字节相同、未触碰）、不上传新 bundle（artifacts 仓
`pi-acp-pkg.cjs` blob 不变）、不写任何仓 main、不部署、不改启用门。

## 2. 推送回读（逐段）

| 段 | 提交 | 内容 | 回读 |
|---|---|---|---|
| seg0 骨架 | 本提交 | Gate0 + 待钉死问题 | push 后 `ls-remote refs/heads/fix/piacp-pin-align-20261206` 回读 |
