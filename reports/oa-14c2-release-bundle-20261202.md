# 14C2 上架刀 — public 闭包重建 + 入口切换 + 新闭包真机复跑

- 工作分支: `oa-14c2-release-bundle-20261202`（本轮唯一写 main 者）
- 独占克隆: `/work/one-agent/lane-14c2release-20261202-130337`（`--filter=tree:0` + sparse cone；**未用** blob:none）
- 范围: **只做 bundle 上架**（重建 `public/**` + 切 `public/index.html` 入口 + 部署产物入仓 + 新闭包真机复跑）；
  **不做 vault 部署切换**（`OA_SECRET_SOURCE` 保持 env 默认、env 兜底不动；部署切换为后续独立刀，含回滚）
- 不碰接线面：不改 `src/app/wave3-app.tsx` 传参、不改 S3 面板语义
- 开工 UTC: 2026-12-02T13:06:27Z
- 末行 marker: `OA-14C2-RELEASE-BUNDLE-DONE` / `-PARTIAL`

## §0 开工自证与环境

| 项 | 实测 |
|---|---|
| `git ls-remote refs/heads/main` | `8c82244b6b2f28533c4b960b75a62566685c1e07` — 与派发值一致（无漂移） |
| 工作分支开工前 | `refs/heads/oa-14c2-release-bundle-20261202` 不存在（新建，无占用） |
| 本地 HEAD | `8c82244b6b2f28533c4b960b75a62566685c1e07`（checkout `-b` 自 main） |
| 取树方式 | `git clone --filter=tree:0 --sparse`；`git sparse-checkout set src worker tests public scripts skills prompts eval .github eslint-rules reports` |
| sparse cone 含 `skills/` | **是**（`skills/` 与 `eslint-rules/`、`scripts/` 均在 cone 内，套件 fixture 需要） |
| 运行位置 | **Colab 租约 remote 侧**（workdir `/work/one-agent`，folderId 31）；无 `COLAB_RELEASE_TAG`/`/etc/colab` 标记，经 codeg workspace bridge 在租约执行器上运行（非 local） |
| 后端 | `PI_PROVIDER=gptload` / `PI_MODEL=deepseek-flash`（会话实际取值，如实登记） |
| 纪律 | `gc.auto=0`、`maintenance.auto=false`；无 gc/repack/prune/fsck；普通 push（禁 force）；凭据只经 `credential.helper=store` |

（各门禁结果分段追加并 push；本节先落开工自证。）
