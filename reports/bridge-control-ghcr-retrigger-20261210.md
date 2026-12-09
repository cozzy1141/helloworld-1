# bridge-control GHCR 重触发报告 2026-12-10

## 结论（先行）

- VERDICT: BLOCKED —— 本 lane 的空提交重触发已执行，但
  `bridge-control` 镜像在新头仍未发布，paired control car 无法执行。
- 类别：CNB partial publish（relay-only）+ GitHub Actions run 缺失。
- 本 lane 未部署、未重建任何容器，未改 workflow，未本地打包镜像。

## 前提与 Gate0 核对

- 远端（不从租约文件推断）：`https://github.com/stickland1101/bridge.git`
- credstage 复制到 `~/.config/git/credentials` 后 `chmod 600`，
  `git ls-remote .../bridge.git HEAD refs/heads/main` rc=0（未打印任何密钥）。
- 克隆核对：`origin/main == 038d5150820aad7194732f61b0118d245bae8aa0`。
- 背景头：`497bc7e94f3311f416ff59ab4d14075acf8b9f6c`（main 前一头，无漂移）。

## 空提交重触发（已推送）

- 提交：`038d515 ci: retrigger bridge-control GHCR publish for 497bc7e`
- 方式：`git commit --allow-empty` 后 push origin main，ls-remote 核对新头一致。
- 零 diff 证明：`git diff 497bc7e..038d515` 输出 0 字节，`--stat` 为空。
- 即：038d515 与 497bc7e 代码树完全相同，仅触发发布流水线。
