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

## 发布证据（GHCR manifest，registry API 等价于 manifest inspect）

本机无 docker CLI，以 GHCR registry API 查询 manifest 并记录 digest。

### 重触发前（497bc7e）

- `bridge-control:497bc7e` ABSENT（404 MANIFEST_UNKNOWN）
- `bridge-control:sha-497bc7e` ABSENT（404 MANIFEST_UNKNOWN）
- `bridge-relay:sha-497bc7e` EXISTS
  `sha256:dd78ebfa0eb05703cd7b0e371d43e4e61db1b20d27ed69199f37f65db43c7759`
- `bridge-relay:497bc7e`（裸 tag）ABSENT；CNB 发布使用 `sha-<short7>` tag 形式。
- `bridge-control:latest` EXISTS，但 digest `sha256:d820c38c…2782d11`
  与 `sha-eaf72e0` 相同，即 latest 仍停留在 eaf72e0（ci(cnb) 提交），非 497bc7e。

### 重触发后轮询（038d515，推送后约 50 分钟，含续跑 20+ 分钟）

- `bridge-control:038d515` ABSENT（404 MANIFEST_UNKNOWN）
- `bridge-control:sha-038d515` ABSENT（404 MANIFEST_UNKNOWN）
- `bridge-relay:038d515`（裸 tag）ABSENT（404）
- `bridge-relay:sha-038d515` EXISTS（约推送后 2 分钟出现）
  `sha256:6f333d70118f90632ecf0cca6be46b71cd9d60e01f1ea2e88848dd5b68518f77`
- `bridge-relay:latest` digest 与 `sha-038d515` 相同（relay 已滚动到新头）。
- control tags/list 中含 `038d515` 的 tag：无（共 146 个 tag）。

## Actions / CNB 证据与卡点定位

### GitHub Actions（对新头无 run）

- `actions/runs?head_sha=038d515…` 返回 `total_count: 0`，无 Docker workflow run。
- 同查 `497bc7e…` 亦 `total_count: 0`：两次 main push 事件均未产生 Actions run
  （与先例 bc9376c「push produced no Actions run」的 dropped-event 类一致）。
- 邻近 run 48291054095（3100069）状态仍为 `queued`、无 jobs（已排队 4 小时以上）。
- 更早 run 48285873803 等在 3–7 秒内 failure，jobs 无日志
  （`log not found`）：指向 runner 启动层问题，而非 Dockerfile 构建失败。

### CNB（relay-only 的顺序证据）

- `.cnb.yml` 的 main push 流水线按 `relay executor control` 顺序循环构建，
  `set -eu`：前一 target 失败即中断，后续 target 不执行。
- 实测顺序结果与 497bc7e 相同：relay 的 `sha-038d515` 已发布，
  executor 的 `038d515`/`sha-038d515` 均 ABSENT，control 两 tag 均 ABSENT。
- 推论（非日志实证）：CNB 在 executor 阶段中断或超时，故 control 未被构建。
- 限制：本 lane 无 CNB 构建日志凭据（公开 API 查询 404），
  故不能给出 executor 阶段的失败日志尾部，此点须由监督/用户侧查 CNB。
- 结论类不变：partial publish 再次发生，空提交重触发本身不能修复发布侧问题。
