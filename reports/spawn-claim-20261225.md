# §1.1 启用认领清单二期（marker SPAWN-CLAIM-DONE）
前置：四包入部署版（当前 sha-7e2762c 内 UNKNOWN）；agents>0 才有分母，agents=0 verdict 必须 UNKNOWN。
顺序：1 spawn-guard（owner 默认开，BRIDGE_OWNER_SPAWN_GUARD；canary 首 tick verdict 行+双口径20+successor新external；回滚 BRIDGE_SPAWN_GUARD=off/bak-7e2762c；owner 单写者+§1.1侧聊；截止入部署版后首 tick）
2 fourfail（-materialize-four-fail/BRIDGE_OWNER_FOURFAIL；canary source=four-fail 行 UNKNOWN 不填0；回滚 BRIDGE_FOURFAIL=off）
3 envassert（BRIDGE_ENVASSERT=1+五静态证据 env；canary 真派发五项全过/503 拦截可重试；回滚置空；owner 主会话；截止供给恢复首派发）
4 disposition（ABANDON=on/SPLIT/RESUME 独立默认关；canary 恰一票/双票；回滚 env off；截止 schedule/sink cutover 后）
合并≠部署≠启用，不勾 PLAN；包绿不算 S7。
