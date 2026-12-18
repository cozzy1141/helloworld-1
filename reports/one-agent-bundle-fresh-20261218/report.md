# one-agent bundle 落后源码根治（2026-12-18）

- 分支：`fix/one-agent-bundle-fresh-20261218`
- 基线：`beta=bcccab4cf3110093e0a90771e1a18cc5ecbce491`
- 状态：checkpoint（方案已定并接线；bundle 重建、测试与冒烟随后增量提交）

## 现状与根因

- `public/index.html` 的 module 入口为 `/assets/wave3-app-CHuEiZOY.js`（`9ac1ef3` 构建）。
- beta 后续合入 `c0e6c73`（compaction context token 计数修正）等源码改动，但从未重新生成并提交 bundle，导致仓内 live bundle 落后源码。
- 既有 `scripts/build-wave3-release.sh` 只在 CI 工作区构建并切换，未校验“仓内已提交入口是否与源码构建一致”，因此陈旧状态可长期存在。

## 方案

- 复用单一构建入口 `scripts/build-wave3-release.sh`，新增 `--check` 模式：隔离构建源码，用 `wave3_entry.py select` 取唯一新入口，与 `public/index.html` 当前入口及其文件逐字节比较；不一致即非零退出并提示重建，不修改工作区。
- CI（GitHub `.github/workflows/deploy.yml` 与 CNB `.cnb.yml`）在发布构建前增加 `--check` 门；`package.json` 增加 `npm run check:bundle-fresh`。
- 重新运行 `bash scripts/build-wave3-release.sh` 将当前源码 bundle 写入 `public/assets/` 并切换 `public/index.html`；不删除任何既有资产，保留 live+rollback 闭包。
