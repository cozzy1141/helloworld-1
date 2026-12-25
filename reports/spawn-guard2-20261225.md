# spawn-guard 二期三判定
marker SPAWN-GUARD2-DONE
NOEXT 窗≥180s（窗内 UNKNOWN pending 不误杀）、poison switch 真行、checkout 自愈真行三 Judge 合并入 spawn-guard，ApplyGuardEvidence 只降级不升级，空 judge 忽略保一期口径，缺证据 UNKNOWN 不填0。
红 rc=1 undefined → 绿 vet+TestGuard2|TestSpawnGuard PASS。
S7 部署后三判定真行同窗 PASS + 双口径20零cancelled。合并≠部署≠启用。
