# colab-lab 阻塞保活 monitor 冻结修复 — 2026-12-06

状态：**进行中（骨架检查点）**

- 显式远端：`https://github.com/stickland1101/colab-lab.git`（未从租约文件推断）
- 分支（仅此分支，不写 main、不部署、不改生产开关）：`fix/colab-keepalive-monitor-20261206`
- 基线：main `5f5372eb287f4116f7eb0561044ca5aa2b9c23a3`
- 实际后端/主机：executor `76ba248c8f1c`（`hostname` 实测，代码/测试面）；control-plane `hcss-ecs-47d5`（仅凭据 staging 双路径核对，未在此构建/打包）
- 任务背景：3701 KA-AB-FAIL — blocking 组中位存活 3629.9s（生存腿 PASS，legacy 3627.1s，两臂均活满 60min 窗、无增益证据），维护腿破裂（探活自 +119s 起全部 queued 超时、60min 内成功探活 0 次、`_restart_serve` 冻结 3390s、env/kill 维护 cell queued 超时、最终靠 unassign 整机释放）。生产标志保持默认关，本 lane 只修代码不启用。

## Seg0 Gate0（PASS，待终稿回读）

- `mkdir -p ~/.config/git` 后从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`（397B，chmod 600）；控制面双路径 `/tmp/credstage/.config/git/credentials` 同文件 md5 前缀核对一致（不回显内容）。
- `git ls-remote https://github.com/stickland1101/colab-lab.git HEAD refs/heads/main …` rc=0。
- 独占克隆：`/work/colab-lab-ka-fix`（新建目录，非共享旧树）。

## Seg1 3701 证据回读与冻结机制定位（待填）

- 回读报告：`exp/colab-bootstrap-ab-20261206:reports/colab-bootstrap-ab-20261206.md`（及 `exp/colab-keepalive-ab-20261206:reports/colab-keepalive-ab-20261206.md` 对照）
- monitor / `_restart_serve` 源码逐项举证：队列、锁、超时缺失（file:line）。

## Seg2 修复（待填）

- `_restart_serve` 有界：超时 + 取消 + 状态可观测。
- 探活 queued 超时降级：维护 cell 不被探活队列饿死。
- 不改生产开关默认值；不部署。

## Seg3 单测与离线干跑（待填）

- 新增单测覆盖冻结复现（假时钟/假队列注入，断言有界返回与状态推进）。
- 离线干跑复现 A/B 维护腿场景：探活全 queued 时维护 cell 仍可达。

## Seg4 双侧回测（待填）

- 候选 vs main 同步重跑全量单测，失败集逐名对称差 = 0（或逐名说明）。
- 构建只走执行端或 GitHub Actions；禁控制面构建、禁本地打包。

## Seg5 保活开关决策建议（待填）

- 修复后须重跑 A/B 维护腿判据才可启用，判据逐项列明（终稿列全）。

## 终态标记（待填）

- 终稿标记：`COLAB-KA-MONITOR-FIX-DONE` 或 `PARTIAL`/`BLOCKED`（并写明缺口）。
- 分支头 ls-remote 回读值：（终稿填实测）
