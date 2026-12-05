# oa-obs1-stopretry-20261205 — OBS-1 生成面 Stop/Retry 缺口修复

- 分支: fix/oa-obs1-stopretry-20261205（分支-only，禁写 main、禁部署）
- 基点: main @ 274d9e03d783e7af1ebec02695b831bc848ca75d
- 远端: https://github.com/stickland1101/one-agent.git
- 处置对象: 3432 OBS-1 生成面复测登记两缺口
  - (1) 生成错误无 Retry 按钮（靠重发）：生成失败态提供 Retry 入口，点按重发同一请求并清除错误态
  - (2) 无专用 Stop 按钮（中断靠新建任务、旧会话 aborted 且部分文本未进 transcript）：生成中提供 Stop 入口，点按中断当前生成且已生成部分文本写入 transcript 并可刷新读回
- 约束: 纯前端（WebContainer/Pyodide 浏览器内、无服务端沙箱）；UI 由真实功能驱动不加装饰填充；全局搜索保留（裁决③，不合并删除刀）；已删入口（PLAN.md 列明）必须仍不存在；vault 真生成完成面仍 gated 用户解锁（不冒充，mock/env 辅助轨验证 Stop/Retry 交互面并如实标注）

## seg0 — Gate0 + 骨架检查点
- Gate0: PASS（凭据文件落位 ~/.config/git/credentials 与 ~/.git-credentials，chmod 600，helper=store；timeout 60 git ls-remote refs/heads/main rc=0，头 274d9e03…）
- 取仓: tree:0 fetch + sparse/no-checkout 口径（git fetch --filter=tree:0 origin main），sparse-checkout cone = src tests reports scripts skills prompts worker
- 本检查点: 仅本报告骨架，push 后 ls-remote 回读自证

## seg1 — 代码定位与修复设计
- (pending)

## seg2 — 实施
- (pending)

## seg3 — 验证（双侧全量失败集对称差 + 双 tsc + agent-browser 真任务）
- (pending)

## 结论
- (pending)
