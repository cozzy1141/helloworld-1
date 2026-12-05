# DASH 移动端复验修复

- 分支：`feat/dash-mobile-20261205`，起点 `4f583a926698801f6e3aae03df663b967fbf0eb5`
- 远端：`https://github.com/stickland1101/bridge.git`
- 范围：仅 `internal/dash/page.go` 共享移动 CSS、证据与本报告；不改三池页 D1 文件面。
- 复验依据：`reports/dash-mobile-verify-20261205.md`（V5/V6 FAIL）。

## seg0：V6 低于 44px 清单与最小计划

原始 `after-mobile-390-targets.json` 的 30 个低于 44px 目标：

1. BUTTON `.btn`「重试」46×28。
2. SELECT `.input`「50/100/200」58×32（2 个）。
3. SELECT `.input`「dash…」151×32；SELECT `.input`「100/200/500/1000」65×32。
4. INPUT 无 class 20×20；INPUT `.input` 324×32（2 个）。
5. BUTTON `.btn.primary.mini-btn`「添加」324×26。
6. INPUT 无 class 13×13（5 个）。
7. INPUT `.input` 152×32（2 个）；INPUT 无 class 20×20（1 个）。
8. SELECT `.input` 324×32（1 个）；INPUT `.input` 324×32（5 个）。
9. INPUT 无 class 20×20（2 个）；INPUT `.input` 324×32（5 个）。

最小修复计划：在 ≤640px 末尾统一按钮、select/input 的 `min-height:44px`；为 checkbox/radio 的可见父级 label 保留 ≥44px 触控区；清除后置 `.kill`/菜单规则的降尺寸覆盖；不改变桌面 CSS 或三池文件。之后重采 390px 全页 targets、溢出、console/errors，并完成桌面、dark 与双侧 Go 对账。

## Gate

- Gate0：PASS，显式远端 `ls-remote` rc=0。
- seg0：待推送后才进入后续段。
