# u3-piacp-guard（U3 §3.2 pi-acp publish 前置守卫）
- piacp_guard.py：reconcile（bundle sha vs manifest 期望全长对账，--bundle-url 实查源仓+features）/ override（artifacts.json 含 pi-acp 条目即红）/ checklist（publish 后 ensure 复验清单，缺证据即红）
- test_piacp_guard.py：14 tests，fail-first 红（无实现 errors=1）→绿
- 用法：publish 后主会话跑 reconcile --bundle-url <raw> --manifest-sha <现行 manifest 全长 sha>，控制面跑 override + checklist --evidence <ensure 真行 JSON>，三绿才算退出条件清
- 注意：manifest 期望 sha 现仅知前缀 3a806950（12-23 记录），全长须主会话从现行部署 embedded manifest 读
- unicom 仅点名，随同一 bundle
