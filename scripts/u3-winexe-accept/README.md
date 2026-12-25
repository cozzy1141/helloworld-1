# u3-winexe-accept 真机验收守卫
不重复 u3-winexe-selfuninstall（实现守卫）；本包守真机证据：deregistered持续(≥3/≥10min/非网络触发)、清理序日志严格序、完成标记、残留扫描全0、重装恢复+注册。缺证据红 rc1，坏输入 rc2。
接线：真机删卡演练后导出证据 JSON 跑 `winexe_accept_guard.py evidence.json`，绿才勾验收。unicom 停用只点名。
