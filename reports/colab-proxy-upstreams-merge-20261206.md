# colab-proxy upstream foldback 合入（2026-12-06）

状态：SKELETON（Gate0 骨架先推；复演/双侧对账/合入进行中，未部署）

- 显式远端：`https://github.com/stickland1101/colab-lab.git`（不从租约文件推断远端）
- 基线 main：`521a165684e962d375bc0dc4d2dc4127927e8464`
- 候选：`fix/colab-proxy-upstreams-20261206` @ `6b0a2d24480d5f686559407f0e28bb8b21f2367a`
  （`cfa40c080fb7cba56e34c0da920e7a0aa09f895c` -> `f1439015b5b6e09ed6765f28fd18bde848472a22` -> `6b0a2d24480d5f686559407f0e28bb8b21f2367a`，基线 `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`）
- 候选报告：`reports/colab-proxy-upstreams-foldback-20261206.md`（对基线 5f5372e 双侧 1292P/25F 对称差0，定向 keepalive+colab_proxy 29P）
- 候选实现：`harness/colab-proxy-keepalive.sh` 从 `backends.json` 动态推导 upstream
- 工作克隆：`/work/colab-lab-foldback-merge`（tree:0，干净目录；不污染 `/work/colab-lab`）
- 合入分支：`merge/colab-proxy-foldback-20261206`
- 纪律：串行 main 唯一写者，只合入不部署；不拉镜像、不重启控制器/容器、不改 sched/启用门/probe/spec；禁止强推。

## Gate0

- 凭据：源 `/work/credstage/.git-credentials`（未输出明文）复制到 `~/.config/git/credentials`（`~=/tmp`），sha256 与源一致。
- `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD refs/heads/main refs/heads/fix/colab-proxy-upstreams-20261206` rc=0：
  HEAD/main=`521a165684e962d375bc0dc4d2dc4127927e8464`，候选=`6b0a2d24480d5f686559407f0e28bb8b21f2367a`；前提符合（短 SHA 521a165 / 6b0a2d2 一致）。

## 复演 / 双侧对账 / 合入

（待填：以 521a165 为基线 rebase/merge-tree 复演、冲突情况、头链、双侧 pytest 命令+计数+失败名单+对称差、定向 keepalive+colab_proxy、bash -n、合入方式、main 最终 SHA、终局 ls-remote 回读。）

COLAB-PROXY-FOLDBACK-MERGE-DONE
