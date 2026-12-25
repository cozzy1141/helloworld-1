# 全局 CAS mark-sweep + 打包段索引（2026-12-24）
- mark-sweep：扫 latest+history 全部 v3 引用→引用集；loose/pack 孤儿 dry-run 默认、宽限期、审计 jsonl；引用解析失败 fail-closed 零删除。
- 启用判据 casSweepEnableCheck：retention 认 v3 + dry-run 清单核过，同批启用，未齐不真删。
- 打包段：packs/pack-<ts>.pack 原始 zstd 字节拼接 + .idx.json（ref→offset/length）；判活只读 index；回读校验后删 loose；reader loose/pack/legacy 三兼容；段内孤儿 sweep 压缩重写。
- 未做：writer 自动攒段触发（阈值/周期由启用认领定）、段级 zstd 重压缩（现拼接已压缩字节）、CDC 分块（大 blob 路）。
