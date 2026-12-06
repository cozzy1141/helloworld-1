# pi-acp bundle settled repin 串行合入报告（骨架）

- 任务：colab-lab pi-acp bundle settled repin 串行合入 main（本仓唯一写者；只合入，不部署、不重启服务、不启动 kernel、不改启用门/probe/spec）
- 显式远端：`https://github.com/stickland1101/colab-lab.git`（未从租约文件推断）
- 前提头（main）：`10301d926ca610f55c38ede5867b84bd1e8f286b`
- 合入分支：`merge/piacp-settled-repin-20261207`（自前提头）
- 候选：
  - `fix/piacp-pin-306bec7f-20261206` @`bbb38f7a215dc2c0fab4e27263bd25b0651b771e`
  - `prep/piacp-settled-pin-mergeprep-20261206` @`f4cb526be17f6ae968880a2dad17b6b61b35272c`
- bridge 只读核对：`internal/artifact/agents.json` pi-acp-pkg sha256 = `306bec7f0942f065026ec678d5ab4a8fe6cb0c6bdc294afe57f8145ff7feea8d`

## 状态

SKELETON（Gate0 已过；候选裁决与合入验证进行中）

## Gate0（已确认，未重做）

1. `mkdir -p ~/.config/git` 已建；凭据双路径采用 `~/.config/git/credentials`（0600），值未打印；显式远端 `git ls-remote` rc=0。
2. `git ls-remote` 复核 `refs/heads/main` = `10301d926ca610f55c38ede5867b84bd1e8f286b`，与前提头一致。
3. bridge 只读克隆核对 `internal/artifact/agents.json`：pi-acp-pkg sha256 与 pin 一致。
4. 完整克隆显式远端（未 sparse 排除 `kaggle/`），候选分支已 fetch。

## 候选裁决（待补）

## 合入面 diff（待补）

## 清单断言与 sha 重算（待补）

## 双侧全量对账（待补）

## flake 裁决（待补）

## 定向测试（待补）

## FF 回读（待补）

PIACP-SETTLED-REPIN-MERGE-DONE