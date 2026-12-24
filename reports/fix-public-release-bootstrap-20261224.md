# 报告：Public Release Bootstrap (E1 bridge) (PUBLIC-RELEASE-BOOTSTRAP-DONE)

repo=bridge

## 0. Gate0
- workdir /work/bridge-public-release-e1-1798105834 (isolated worktree from origin/beta)
- branch fix/public-release-bootstrap-20261224
- hostname 482fca083212, /work writable, df sufficient.
- 本路仅 E1 bridge 面；E2 colab-lab 不展开。

## 1. 定位结果
- CNB 构建配置：.cnb.yml
- claim 响应构造：internal/publicrelease (ClaimBootstrap/BuildClaim/MarshalClaim)
- version 指针落点：internal/publicrelease.FlipPointer (version pointer single source)
- 二进制目标 cmd/产物名：cmd/bridge -> bridge-linux-amd64
- 扫描脚本：scripts/scan-release-binary.sh + scripts/scan_release_binary.py
- 发布脚本：scripts/release-public-asset.sh (dry-run)

## 2. fail-first 验收
- 红（修复前）：claim 载荷缺字段/超 4KB/含凭证/url 带签名参数 → Validate/MarshalClaim 拒绝
- 绿：TestClaimBootstrapValidate PASS; TestClaimBootstrapRejectsBadURL PASS; TestBootstrapSourceDefaultTunnel PASS; TestFlipPointerRejectsMismatch PASS; TestSameTagDifferentSHA PASS
- 扫描门：植入假密钥 → rc1 且无上传（release script aborts before upload）；干净 → rc0
- PASS_TO_PASS：BOOTSTRAP_SOURCE 默认 tunnel 保持旧行为；go test ./internal/publicrelease/... PASS
- 冒烟：claim 构造打印脱敏载荷 rc0；发布脚本 dry-run rc0

## 3. 冒烟
- 命令：go test ./internal/publicrelease/ -run TestSmokeClaimBootstrap -v
- 结果：PASS (rc0)
- 命令：DRY_RUN=1 bash scripts/release-public-asset.sh
- 结果：rc0 (SCAN_OK + DRY_RUN OK)

## 4. 新问题
无。

## 5. 支头
- HEAD: 556efaf8aab32e8fd6080e7c9bed9ee28d6a66c6
- branch: fix/public-release-bootstrap-20261224
