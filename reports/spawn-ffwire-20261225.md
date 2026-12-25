# spawn-ffwire 20261225
marker SPAWN-FFWIRE-DONE
fourfail+stock 接线 owner tick: MaterializeFourFail opt-in 默认关, owner -materialize-four-fail 默认开 (BRIDGE_OWNER_FOURFAIL), kill BRIDGE_FOURFAIL=off.
ComputeFourFail 从 reconciled rows 派生: silent_length/spawn_no_ext 实测, false_done/stream_drop 无行级源 UNKNOWN nil rate 不填0; stock 项=两类失败行, age=LastActivity, successor=Requeued, stale 24h.
WriteFourFail metrics_samples source=four-fail 有界行集事务替换, LatestFourFail 回读 verdict.
红 rc=1 undefined -> 绿 vet+TestFourFail/TestStockCloseout PASS rc=0.
S7: 部署后 four-fail verdict 真行. 合并≠部署≠启用.
