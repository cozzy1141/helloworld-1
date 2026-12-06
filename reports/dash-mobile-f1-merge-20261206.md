# bridge 移动端 F1 CSS 修复合入报告（2026-12-06）— 只合入不部署

Status: **SKELETON**（骨架检查点；合入动作与双侧对账见后续补充节）
Lane: merge lane（串行 main 写者，本仓唯一写者；只合入、不部署）
远端（任务显式给定，未从租约文件推断）: `https://github.com/stickland1101/bridge.git`
报告路径: `reports/dash-mobile-f1-merge-20261206.md`
合入对象: `fix/dash-mobile-f1-20261206` @ `0181e398eff34c260815f0f1701b7733fe04e564`（F1 修复本体）+ 合入准备 `prep/dash-mobile-f1-mergeprep-20261206` @ `36a00f61ec1e0c376804f9aa6d2e0a39803f0b51` 结论（conv3717）
实际后端与 hostname: executor / remote（pi-remote 工作面，`PWD=/work/bridge` 为工作面入口、非 git 工作树）；hostname=`fb4f7d79cbca`；控制面 `hcss-ecs-47d5`（workspace_info：control `/home/collin/bridge` ↔ executor `/work/bridge`）。全部构建/测试在 executor 租约内执行，未落控制面本地构建。

## 0. 骨架检查点（Gate0 已过，先推分支再动代码）

- Gate0：`mkdir -p ~/.config/git`；从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`（0600），`credential.helper=store`；对显式远端 `git ls-remote …/bridge.git` rc=0 后才继续（凭据值未打印、未写入仓库或本报告）。
- Gate0 实测头：`main`=`2a109960c59f6e5456ea19dbe7f885e2dfb61d81`，`fix/dash-mobile-f1-20261206`=`0181e39…`，`prep/dash-mobile-f1-mergeprep-20261206`=`36a00f6…`，`merge/dash-list-ux-20261205`=`0a8d521…`，`feat/dash-list-ux-20261205`=`e1a085b…`；`merge/dash-mobile-f1-20261206` 尚不存在。
- 骨架：本分支 `merge/dash-mobile-f1-20261206` 自当前 main `2a10996` 建起，本提交为骨架检查点，先推远端再做 rebase/merge-tree/双侧对账（未动 F1 代码面）。
- 已知漂移初判：main 自 prep 时点 `7b4adb2` 经 migration-fi + broker（conv3736）合入漂移至 `2a10996`；`f0f697a..main` 未触 `internal/dash/page.go`（待 §2/§3 正式复核）。broker FF `46fc105` 与报告 `f24f6a9` 均为 main 祖先，满足「broker 合入已落地后才可写 main」。
- 禁止面重申：禁再合 `feat/dash-list-ux-20261205` @`e1a085b`（重复面，`merge/dash-list-ux-20261205` @`0a8d521` 已为 main 祖先）；禁部署、禁重启容器、禁改 sched/启用门、禁写密钥入报告。

（后续节：§1 候选文件面与 prep §5/§8 核对；§2 merge-tree 预演；§3 rebase；§4 双侧全量对账；§5 定向测试；§6 合 main 与回读。）
