# Colab 阻塞式 bootstrap 保活实验设计

- 日期：2026-12-05
- 分支：`feat/colab-blocking-bootstrap-20261205`
- 执行后端：remote（本 lane）；租约 hostname：待主代理排期时记录
- 状态：代码与实验设计处理中；本 lane 不执行生产切换

## 目标

验证 bootstrap cell 在 `BRIDGE_BOOTSTRAP_BLOCKING=1` 时保持执行，是否延长空闲租约生存时间。

## 代码变更

待实现：模板阻塞模式、渲染、测试与维护路径冲突处置说明。

## 实验设计

待补充单账号 A/B、观测、死因分类、基线比较和判据。

## 验证记录

待补充定向测试、全量测试及与 main 基线的失败集对账。
