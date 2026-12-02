# 分发端安全加固 lane（bridge + colab 部署配置）— 2026-12-02 重派版

> 状态：进行中（占位，逐项增量更新）

背景：2026-12-02 主代理已完成主机层加固；首派 lane（conv 2148）死于模型网关重试耗尽、无产出，本次为重派。本 lane 只在代码 + compose 层面加固，合入 main 并推远端；部署由 rootfix 监督轮在 L5R5 序列统一执行。

分支：`sec-hardening-20261202`

## 进度

- [ ] 1. 删除 SSH 反向隧道 tunnel 服务
- [ ] 2. compose.control.yml .ssh 挂载只读化
- [ ] 3. colab 容器 .ssh 挂载核实
- [ ] 4. local 后端 allowed_roots 白名单收紧
- [ ] 5. relay 注册绑定租约
- [ ] 6. config-guard 仓库同步

（各小节在工作推进时增量补充证据与结论。）
