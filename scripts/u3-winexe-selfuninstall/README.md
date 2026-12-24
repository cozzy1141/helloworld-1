# U3 Windows exe 删卡后自卸载绿包（2026-12-25，本地参考实现+回归守卫）
背景：PLAN §3.2 行239；5871@44887b7 曾结算 B（deregistered 停退避自卸载，真机 UNKNOWN），
winfix 包未含 selfuninstall，本地无 bridge 源码。unicom 停用只点名，未 SSH/未派 session。
内容：selfuninstall.py（可跑参考逻辑）+ test_selfuninstall.py（fail-first：先红 4 errors 后绿）
+ selfuninstall.go（windows 移植骨架注释，本地无 Go 未编译）。
守卫口径：触发仅持续 deregistered（>=3 次跨度>=10min，OK 重置）；网络/5xx/凭据过期永不触发；
清理序停重连→删自启动→删凭据→opt-in purge→延迟自删→完成标记；幂等跳已完成步；
失败告警且停（不自删不写标记），重跑续做。
push 前必核：① ls-remote 核 5871 支 ancestry 是否已入 beta/main，已入则本包只作回归守卫对账勿双实现；
② 租约 go test/vet windows 交叉编译；③ 真机验收（删卡→不重连自退、残留清、二次运行无-op）未做=UNKNOWN。
