# relay_groups 修复合入 main — 段0 检查点（Gate0 证据）

- 日期: 2026-12-03
- 仓库: https://github.com/stickland1101/bridge
- 目标: 合并 fix/relay-groups-registration-20261203 (ff392bd) → main (74fbe58)
- 纪律: 只合不部署；不拉镜像；不改 sched 配置；禁 force；生产代码零改动

## Gate0 自证

- credential.helper = `store --file=/work/credstage/.git-credentials`（已配置；凭据值未读入输出）
- `git ls-remote` rc=0，读数:
  - HEAD                     74fbe586a7b964d489d3338ae7b4703e22d78dce
  - refs/heads/main          74fbe586a7b964d489d3338ae7b4703e22d78dce
  - refs/heads/fix/relay-groups-registration-20261203  ff392bda6eea146610c07e93a2d4c3d7142b0cbe

## 取仓

- `git clone --filter=tree:0 --no-checkout --sparse`（禁 blob:none / 禁全量 checkout）
- 路径: /work/bridge-rgmerge-20261203（独占）
- sparse 目录: cmd internal test scripts reports docs deploy（根文件自动包含）
- Go 工具链: 租约内自装 go1.27.4（go.mod 要求 1.27），GOROOT=/work/bridge-rgmerge-20261203-tools/go

## 段0 结论

- 检查点分支 merge/relay-groups-20261203 已建于 main@74fbe58。
- 修复分支 merge-base 即 74fbe58（main 未前进），rebase 预计为 no-op，仍将执行确认。
- 合入、验证与终报告待续。
