# U3 release CI 产物清单/版本一致性守卫（2026-12-25）

依据：PLAN §3.2「Windows命令/release CI/灵活挂载/cucloud」；历史 brief-2258 /
brief-bridge-release-ci-20261215（公开仓 stickland1101/bridge-release 已发
v0.1.0 ps1+exe+sha256，缺 CI 自动同步+GHCR；dash 命令方向已另行处理）。
本地无 bridge 源码、禁 SSH/派 session → 参考实现+回归守卫，push lane 落仓时对账。

## 内容
- `release_guard.py`：同步前守卫。查必需产物齐全非空、无杂文件、exe MZ 头、
  sha256 sidecar 与 exe 一致、release-manifest.json 版本=tag 且逐文件 size/sha256
  对账、ps1 不钉旧版本（跳注释/帮助示例）且 ReleaseBase 指公开仓、
  `--require-env` secret 缺失 fail-closed（只报名字永不打印值）。退出码 0/1，`--json` 可选。
- `test_release_guard.py`：10 tests（好包过/缺件/sha 坏/manifest 版本错/ps1 旧版/
  ps1 指错仓/杂文件/secret 缺失闭合/secret 在场不泄漏/版本格式）。
- `release-ci.yml`：参考 workflow 片段（tag 触发→secret 闭合检查→构建暂存→
  守卫→同步公开仓）；`scripts/release_manifest.py` 需 push lane 按仓内现状补/对账，
  GHCR 镜像步骤未含（原 brief 另一半，仍残余）。

## 真产物冒烟（只读）
对 ~/workspace/bridge-mirror（2026-12-14 产物）跑 `--version v0.1.0` → FAIL 两项：
缺 release-manifest.json；ps1 ReleaseBase 仍指私有仓 stickland1101/bridge。
push 前核 beta 现行 ps1 是否已改公开仓，未改则一并修（匿名下载装机依赖此项）。

## push 前必核
ls-remote 核 2258/1745 分支 ancestry 是否已入 beta/main（已入只作守卫对账勿双实现）；
CI secret BRIDGE_RELEASE_TOKEN 是否已由用户配置（未配 workflow 闭合失败，点名不代办）；
真发布一次 tag 全链（构建→守卫 PASS→公开仓资产匿名可下）未做=UNKNOWN。
unicom 只点名：停用中，本包不涉及其启用。
