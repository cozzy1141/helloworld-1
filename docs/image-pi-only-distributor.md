# image pi-only + distributor 空壳 + loader manifest（2027-01-02）

行：task-table `image-pi-only-distributor`（then_hash 锚 scenarios 全表，
`scenarios/image-pi-only-distributor.scenarios.json`）。change_kind=infra，
必需类集成/验收/回归（test-writing.md）。

## 使用面核查结论（feature-bridge @10970bb，grep 全仓相关面）

claude/acp-bun 真使用面（逐处，不硬删、逐处迁移）：
1. `deploy/docker/Dockerfile` acp-base 烘 claude-agent-acp+claude（230MB 压缩层），
   executor/control FROM 该 base；docker.yml 还 pin 旧账号
   `stickland1101/bridge-acp-base@sha256:c167cd37…`，只改 Dockerfile 不去 pin
   等于没删（CI 仍拉旧 base）。本行同批去 pin，base 本地 stage 构建+GHA cache。
2. a2a-server 唯一 control 侧消费者：compose `-backend claude
   -acp-command /opt/bridge/acp-bun/claude-agent-acp` + CLAUDE_CODE_EXECUTABLE
   + glibc 挂载 + ANTHROPIC env。迁移：默认 `-backend pi
   -acp-command /opt/bridge/pi-acp-pkg/dist/index.js`（pi-acp 入共享 base，
   node shebang）；pi CLI/provider 配置由 loader manifest/部署 env 提供，
   真 turn 是部署真行（S10），healthz 不依赖 turn 凭据（与旧 claude 无
   ANTHROPIC 时同口径）。
3. executor opencode 烘入 123.6MB + entrypoint 同步 /work/opencode：
   同 claude 改 manifest 可选装载（默认关），entrypoint 改从卷同步。
4. `internal/artifact/agents.json` claude-agent-acp 已是 required:false 的
   按需 artifact（/work/acp-bun），与 manifest 模型一致，不动。
5. `cmd/bridge/claude.go`（codeg CLAUDE_CODE_EXECUTABLE shim）、
   claude-transcript-sync（同步 ~/.claude 数据）、agent-create 的 node/npm
   （control full 保留）：均非镜像 claude payload，保留。
6. session.yml（feature-bridge 与 feature-agent-pi）已 pi-only，无 claude。

## 空壳矩阵（distributor）

| target | payload | 估压缩 |
|---|---|---|
| relay（既有） | bridge | 14.7MB 实测 |
| dash | bridge + ca/tz/curl | ~16MB |
| broker | cred-broker + git | ~13MB |
| mcp | python3+pyyaml + mcp-relay/workspace 脚本 | ~20MB |
| control-slim（既有） | 12 service 共用 | 61.2MB 实测 |
| control（full） | 去 acp-bun 后 a2a/agent-create/acp-remote 提取 | ~103MB 估（330-230+pi-acp 2.8） |
| executor | 去 acp-bun+opencode，留 rclone+pi-acp | ~108MB 估（461-230-124） |

空壳是分发产物：compose/spec 现行 slim 切分不变，部署切空壳走 S10 真行
（逐容器 inspect 复刻参数、bak 回滚位、pull 增量十几MB 实测），不在本 PR
硬切生产接线。

## loader + executor.yaml manifest

- `deploy/docker/executor.yaml`：JSON 兼容 YAML（JSON 是 YAML 子集，loader
  无第三方依赖）。items[]：name/kind(agent|mcp|skill)/enabled/source/provides。
  source.type：baked（镜像内默认 pi-acp，零下载验 provides）/tarball
  （url+sha256 必填，校验后安全解压）/npm（package+pin 必填）/file（url+sha
  或本地 path，skill/mcp 配置）。
- `deploy/docker/executor_loader.py`：entrypoint 在 exec 主进程前对账到卷
  `BRIDGE_AGENT_HOME`（默认 /opt/bridge/agents，部署挂 named volume/bind）。
  staging+原子 rename，sha 不符/未知 kind/重复 name fail-closed exit 2 且
  不留半成品（image_pi_only_loader_reject）；manifest 移除/禁用项自动卸载
  回默认（image_pi_only_loader_removed）；config-hash（enabled items 规范
  JSON sha256）不变且 provides 齐则零重装；成功日志
  image_pi_only_loader_applied config_hash=…（证据关键词）。
- 生命周期四问：manifest 注册 → loader 装卷 → 移除项 loader 卸载、呈现
  中性「未装载」→ 重加项恢复。凭据不进 manifest（env 文件/卷内 0600）。
- Actions session 同 manifest：session.yml 以
  `hashFiles('deploy/docker/executor.yaml')` 为 actions/cache key 缓存 pi
  npm 安装，manifest 变才重装；feature-agent-pi 派发同口径（该分支
  session.yml 同步是部署侧一步，见报告）。

## zstd + prune Keep-2

zstd：buildx 支持 zstd+force-compression，但新端 containerd/Docker 版本
未实测且 force-compression 破坏共享层去重（image-slim P2 裁决保留 gzip）。
本行 S9：新端实测可拉 zstd 层后才启用，否则保留 gzip 并记录重开条件；
contract test 断言未验证前 docker.yml 无 compression=zstd。
prune Keep-2：deploy 同轮只删无引用且超 Keep-2 的旧 tag，白名单
（在跑+上一 bak+Keep-2）永不删（image-slim-prune 行既有口径，本行复用）。

## 真行（S10，done 门）

新端空壳部署 healthz200 + pull 增量十几MB（vnstat/eth0 字节差）+ 真装
一个 manifest agent 并调用成功 + 卸载回默认 pi + evidence_events
image_pi_only_loader_applied；keeper/dash 一行镜像段文案
image_pi_only_shell_pull_mb（S6 截图可指认）。PR merge/镜像体积/pi session verdict=done
只是蓝，L2+L3 真行才 done。

## grep 全量补充（402 文件：deploy/.github/internal-agents/a2a/actionsdispatch）

- a2a 代码已有 BackendPi（internal/a2aserver/card.go），切 pi 非新造后端；
  BackendClaude 枚举保留（manifest 启用 claude 时仍可用）。
- 宿主侧 claude 面不属镜像 payload、保留：bridge claude shim、claude-bridge/
  claude-sched、codeg adapter noresume、transcript-sync/disk-retention 的
  ~/.claude 数据面、sched.json claude 权重、executor.env.example preflight
  /opt/bridge/bin/claude（宿主挂载）、npm-claim/acp_bun_preflight.sh（宿主
  提取校验，manifest 装卷后指向卷路径即可）。
- 文档残留（不阻塞，顺手清）：README.control-compose.md a2a 段、
  .cnb.yml acp-bun 注释（CNB 已退役）、control.env.example 已随本行改。
