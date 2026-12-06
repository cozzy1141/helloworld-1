# OA 深色残留修复合入刀（3681 PASS → main）2026-12-06

- 输入：3681 `OA-DARK-RESIDUAL-PASS`；修复方 3621 在
  `fix/oa-dark-residual-20261206 @ 83fccd77594afe57ca4d805d71afb8b9136cfeae`
  （`OA-DARK-RESIDUAL-DONE`，基点 `17d62c0`）。
- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断远端）。
- 纪律：串行主写唯一，本刀为唯一 `main` 写入者；不改修复内容，只做 Gate0、
  变基、合入、推送、Actions 部署等待、生产 bundle 切换确认与
  `/container`+`/lab` 深色生产快验。

## Gate0（开工前，远端只读）

| 项 | 实测 | 判定 |
|---|---|---|
| 凭据 | `/work/credstage/.git-credentials` **397 B / 0600** 复制到 `~/.config/git/credentials`（600），`credential.helper=store`、`gc.auto=0`；只核大小/权限，值从不输出 | PASS |
| ls-remote（显式 URL） | `main=c0b5e223f5fa41a1e32bd139f5027963d6808572`；`fix/oa-dark-residual-20261206=83fccd77594afe57ca4d805d71afb8b9136cfeae`；`merge/oa-dark-residual-20261206` 本刀新建前不存在 | PASS |
| 变基基点 | `merge-base = 17d62c0b5038733ca23ccd5762e3887ba01f2042`；`rev-list --left-right --count main...fix = 9 7`（main 侧多 vault 合入 8 提交 + K9 修复 1 提交） | PASS |
| 面相交 | 候选面 `src/index.js`、`tests/oa_dark_residual_20261206.test.ts`、`tests/run_oa_dark_residual_20261206.sh`、`reports/oa-dark-residual-20261206.md`；main 新增面为 vault 文件，两侧交集 **空** | PASS |
| 克隆 | 独占目录 `/work/oa-dark-residual-merge-20261206`，`--filter=tree:0 --sparse --no-checkout` + 稀疏检出（`src worker tests public skills scripts eslint-rules .github eval reports` + 配置文件） | PASS |

## 变基（ onto 最新 main `c0b5e22`）

7 提交干净重放，0 冲突：`2a7bbb8→cb04f6b`、`0daeef5→5d40b13`、
`4672d67→d1fafb4`、`f7eb586→d78760a`、`8cce718→6642c6a`、
`fb55b15→0488131`、`83fccd7→5469604`。
重放前后补丁逐字节一致：`git diff 17d62c0..83fccd7` 与
`git diff c0b5e22..5469604` 均为 39,800 B 且 `diff` 为空；变基后对
`origin/main` 的 diff 仅上述 4 文件（471+/52−）。

## 独立快验（变基后树，不复用修复方自证）

| 项 | 结果 |
|---|---|
| `tests/run_oa_dark_residual_20261206.sh` | **6/6 pass** |
| `tests/run_oa_container_csp_fix_20261202.sh` | **10/10 pass** |
| `tests/run_oa_darkmode_20261205.sh` | **9/9 pass** |
| `./node_modules/.bin/tsc -p tsconfig.json --noEmit` | rc=0 |
| `./node_modules/.bin/tsc -p tsconfig.app.json --noEmit` | rc=0 |

## 生产前态与 bundle 预登记

| 项 | 合入前生产实测（`https://agent.stickland.top/`） | 变基后本地重建 |
|---|---|---|
| 入口 bundle | `assets/wave3-app-wVuegqX5.js`，1,050,816 B，sha256 `98bddeaf6101bf58ff8ff86bf92344f141f11621e14ee134ea29c4ac13a14c17` | `bash scripts/build-wave3-release.sh` → 同名 `wave3-app-wVuegqX5.js`、同 sha256 `98bddeaf…`（本刀只改 Worker 的 `src/index.js` 内嵌模板，不进 wave3 应用 bundle，故 bundle 名/哈希不变即预期切换值） |
| `/container` | 17,366 B；HSL S>0.35 distinct hex = **4**（`#2c6a49 #5ae6a0 #7ee2a8 #f0a5a5`）；无 `oa-theme` boot、无 `--oa-` token | — |
| `/lab` | 28,433 B；HSL S>0.35 distinct hex = **21**（与 A9 基线清单一致）；无 `oa-theme` boot、无 `--oa-` token | — |

部署后应切换为：`/container` 与 `/lab` 均 S>0.35 hex = 0、含
`localStorage.getItem('oa-theme')` boot 脚本与完整 `--oa-*` light/dark token，
且生产入口 bundle 仍为本地重建的 `wave3-app-wVuegqX5.js / 98bddeaf…`
（逐字节对齐才算 bundle 切换确认成立；Worker 部署面以两页 HTML 切换为准）。

## 合入

- 分支 `merge/oa-dark-residual-20261206` = 变基后候选 `5469604` + 本报告提交，
  以 `--no-ff` 合入 `main`，保留可追溯合并点。
- 推送 `main` 后由 GitHub Actions（`.github/workflows/deploy.yml`）跑 CI →
  `deploy-production`（build 并切换 wave3 bundle → wrangler 部署 → 线上冒烟）。
- 状态：Gate0、变基与独立快验完成；合入推送与部署复验结果见文末追加段。

OA-DARK-RESIDUAL-MERGE-PREP
