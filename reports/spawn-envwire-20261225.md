# SPAWN-ENVWIRE-DONE
envassert 接线派发入口：laneqsink.Config.EnvGate opt-in（nil 默认关），validate 后 shadow/real 前判定，CanDispatch=false 返 503 env_assert_blocked 带五项失败明细，不记录不 memoize，同 dispatch_id 修环境后可重试。envassert.Gate 适配器（避免 import 环，envassert 已依赖 laneqsink.MapWorkdir）；GateFromEnv 读 BRIDGE_ENVASSERT=1/true/on 才启用，BRIDGE_ENVASSERT_{GITCONFIG,INSTEADOF,PASSTHROUGH,REQUIRED_FLAGS,REPO} 配静态证据。cmd/bridge laneq sink 接线 cfg.EnvGate=envassert.GateFromEnv()。
红 rc=1 undefined EnvGateRequest/Config.EnvGate → 绿 vet 三包 rc=0，TestEnvGate/TestGate/TestEnvAssert 7 例 PASS。
S3 合 beta 回读 5 文件；S7 部署后 BRIDGE_ENVASSERT=1 真派发五项全过/拦截真行。合并≠部署≠启用。
