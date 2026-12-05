# plug-admin-ui F1 阻塞缺陷修复（F1FIX，分支续修）

- 对象分支：`feat/plug-admin-ui-20261206`
- 远端（显式）：`https://github.com/stickland1101/colab-lab.git`
- 禁令：不写 main、不部署、不改启用门；只推 feat 分支

## seg0 骨架 / Gate0

- Gate0 凭据：`cp /work/credstage/.git-credentials ~/.config/git/credentials`，`chmod 600`，`credential.helper store`，`gc.auto 0`；只核 mode/size=600/397，值未打印。
- `ls-remote` 回读：`main=5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`（与任务给定一致，无漂移）、`feat/plug-admin-ui-20261206=b32a50162817a7f2fa7c39af54474ac23f2c8013`（一致）、`verify/plug-admin-ui-20261206=ae75b8c579e00e3689f5a6cae5fc826ddd2b17d7`（与背景一致）。
- 独占克隆：`git clone --filter=tree:0 --sparse --no-checkout` → `/work/colab-lab-plug-f1fix`（control 拼写 `/home/collin/colab-lab-plug-f1fix`，含任务名 plug-f1fix；不存在复用共享 `/work/colab-lab`）。
- F1 背景：3556 复验 FAIL（verify @ae75b8c）——discovered 优先取代 legacy 后 kaggle/modelscope/survival 卡片 controls 全 false、budget.limit=0、REGISTER since_push=0。
- 计划：先 rebase 现 main（冲突逐项登记）→ 选最小修复面（A 聚合层回退 legacy 面 / B 发布层补面，二选一留证）→ 新增 F1 回归用例 → 定向测试 + 双侧 symdiff 0 → 401/假token 422/390px 抽查。

（seg0 骨架，逐段追加）
