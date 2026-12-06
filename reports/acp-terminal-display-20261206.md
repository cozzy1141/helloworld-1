# bridge acp-remote 终端工具调用显示归一化 — 20261206

- 分支: fix/acp-terminal-display-20261206 (branch-only, 不合 main, 不部署)
- 基线: main 2a10996 (clone 时远端 main 已前进至 3034f07, 2a10996 为其祖先; 本分支按任务指定基线 2a10996 建)
- 远端: https://github.com/stickland1101/bridge.git
- Gate0: mkdir -p ~/.config/git; cp /work/credstage/.git-credentials ~/.config/git/credentials (600); git ls-remote https://github.com/stickland1101/bridge.git HEAD rc=0
- 范围: internal/sessionclient 显示归一化 (termdisplay.go), 不动 pi-acp, 不动 codeg, 不部署

## 状态
- [x] Gate0 / clone / 建分支 / 骨架推送
- [ ] 实现 termdisplay + 接入 pump.readLoop
- [ ] 单测 (pi / qoder / claude / 切帧 / 非JSON透传 / 节流)
- [ ] go test ./internal/sessionclient/... + 全仓对账 (基线 2a10996)
- [ ] 远端分支头确认

## 改动文件清单
(待完成时填充)

## 变换规则
(待完成时填充)

## 单测结果
(待完成时填充)

## 全仓失败集对账
(待完成时填充)

## 远端分支头
(待完成时填充)
