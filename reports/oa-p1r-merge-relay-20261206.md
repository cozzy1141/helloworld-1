# one-agent P1 残项合入刀接力（唯一 main 写者，只合入不部署）2026-12-06

合入状态判定（首段，骨架时点）：**未合入**。`git ls-remote` 回读 `main=94be2cfe2e13695772e28451a13b750d9e086628`、候选 `fix/oa-p1-postmerge-residual-20261206=793f2975ed47c963be0c5128f0c4df1e04866c28`、预备 `merge/oa-p1r-mergeprep-20261206=4168bc40b7ae7fa0b375ae0b84b144eb1258371b`；`merge-base(main,候选)=17d62c0b5038733ca23ccd5762e3887ba01f2042`，候选与预备对当前 main 的祖先校验均 rc=1，当前 main 自 `17d62c0` 前进的 8 个提交全为 vault-keyfix 合入（94be2cf 等），无 P1 残项合入提交。后续按 mergeprep 报告对当前 main 重演 rebase/merge、双侧对账，门禁全绿后只推 main 一次；若中途发现已被他人合入则停写、只做合入后核对。

- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断远端）。
- 候选：`fix/oa-p1-postmerge-residual-20261206 @793f2975ed47c963be0c5128f0c4df1e04866c28`。
- 合入准备：`merge/oa-p1r-mergeprep-20261206 @4168bc40b7ae7fa0b375ae0b84b144eb1258371b`，报告 `reports/oa-p1r-mergeprep-20261206.md`（终判 `OA-P1R-MERGEPREP-DONE`，仅对基线 `main@17d62c0` 有效；当前 main 已前进，结论须对新 main 重测）。
- 本刀工作分支：`merge/oa-p1r-merge-relay-20261206`（自预备尖起，本骨架检查点为起点）。
- 落点：hostname `26c0e14ccc2c`；取仓独占目录 `/work/one-agent/p1r-merge-relay`，`git clone --filter=tree:0 --no-checkout`；未 raw 全量 clone、未 `blob:none`、未 `fetch --all`。
- 纪律：串行唯一 main 写者；合入全程逐段只推工作分支检查点，main 只在门禁全绿后一次推送；推 main 后 ls-remote 回读；GHCR/CI 只读登记，不本地构建 Docker 镜像、不部署。

## Gate0

| 项 | 实测 |
|---|---|
| 凭据 | `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`，mode=0600，`credential.helper=store`；值不输出、不入文件/报告 |
| `git ls-remote <显式远端> HEAD refs/heads/main <候选> <预备>` | rc=0；`HEAD=main=94be2cfe2e13695772e28451a13b750d9e086628`；候选=`793f2975ed47c963be0c5128f0c4df1e04866c28`；预备=`4168bc40b7ae7fa0b375ae0b84b144eb1258371b`；本刀工作分支无回读行（尚不存在） |
| 工具链 | Node v22.23.4 / npm 10.8.2 / Python 3.13.18 / git 2.43.0 |
| 三方核对（骨架时点） | 候选祖先 rc=1、预备祖先 rc=1、`merge-base=17d62c0`（旧基）；main 自旧基仅 vault-keyfix 8 提交 → 未合入（详见终稿三方核对表） |

（seg0 骨架；合入执行、双侧对账、推 main 回读与 CI/GHCR 只读登记随段补齐。）
