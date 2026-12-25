# cas-sweep/base-image 前置就绪判定（2026-12-25 07:25）
判定 STILL_HELD rc1：session-git 证据文件 session_git_snapshot.go 已随 traffica-replay-20261225-0103 merged_S3；
image-prune 无 merged 包携带 deploy/test_storage_image_prune.py 或 Dockerfile，缺口=image-prune。
口径：前置 merged 才解，queued/held/superseded 不算；证据=merged 包文件清单含证据文件。
残余如实：文件在场≠版本对齐（cas-sweep 推时仍须断言 beta snapshot==6c8ffc51…，见 cassweep-baseimage-align-20261224-2133.md）；
image-prune 包 storage-local-20261224/image-prune/storage-image-prune.tgz 未入队，先入队推合再解 held，owner 主会话/推合 session。
triage 更新行：cas-sweep/base-image held 续，缺口收窄为 image-prune 一项（session-git 面已合）。
