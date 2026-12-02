# OA MCP S5=A 实施后独立复验 — 测试 lane

- 分支: `oa-mcp-s5-verify-20261202`
- 被测头: `oa-mcp-s5-token-gate-20261202 @ 169d135`
- 基线 main: `1048ba0`
- 开工 UTC: 2026-12-02T07:17:17Z
- 实际后端: pi-remote (Colab 租约) / model deepseek-flash-free 路径
- 纪律: 仅写 `reports/**` + `tests/api-collection/`; 合成假凭据

## 开工自证（双头实测）

- gateway `https://gptload.stickland.top/v1/models` 无密钥 → `HTTP 401` `0.53s` PASS
- `ls-remote` 实测: main `1048ba020f5e45a29de7d7efb8b4546ba9f6b914`; 被测 `169d13597a1225e1998e18bb7005df315b33d863` —— 与任务钉死值一致，无漂移
- 克隆: `--filter=tree:0 --no-checkout --no-single-branch --depth 1` + cone sparse(`worker tests src scripts reports`)，`.git` 284K

## 进度
- [ ] V1 谱系与改动面
- [ ] V2 红基线
- [ ] V3 绿侧矩阵
- [ ] V4 消融
- [ ] V5 API Testing MCP 真 HTTP
- [ ] V6 回归
