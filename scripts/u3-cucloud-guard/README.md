# u3-cucloud-guard
PLAN §3.2 cucloud 残余：wine 前缀保留勿删（executor-bridge-ui），凭据 Secure Vault 不在本包。
守卫：清理/retention 计划删除前过 check_cleanup_plan，拒删前缀本体/子路径/祖先/相对/空。
接线：cucloud 脚本与任何 retention 清理 cucloud 目录前调用，False 即中止并告警。
push 前核：前缀清单与 ~/workspace/cucloud 现状一致（wineprefix64/prefix-wow64/prefix-qemu10/prefix-qemu32，2026-12-25 实查）。
