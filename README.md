# colab scopes 降级 patch
基线 advance128b-03 patched（canonical 已含）+ vault-ensure64-42 preflight。
- harness/oauth_scopes.py: refresh_scopes() colaboratory 子集、scopes_degraded/degraded_meta
- harness/colab_auth.py: 两处 refresh 喂子集；回写 meta scopes_degraded+granted_scopes（只记名）
- scripts/vault/ensure_preflight.py: colaboratory 在场缺 profile/email => DEGRADED_CONTINUE；缺 colaboratory => BLOCKED_SCOPE
授权 URL 侧全集不变。canary: 单 slug 子集 refresh→只读调用→ensure 五判据，绿扩九账号；外部包 userinfo UNKNOWN，失败回滚。
推合前与现树 diff 防整文件覆盖（colab 仓 harness/ 路径）。
