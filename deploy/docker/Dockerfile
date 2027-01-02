# syntax=docker/dockerfile:1
# bridge 镜像：分发端（relay）、执行端（serve）、A2A 服务端（a2a-server）与控制面
# （control）共用同一个构建产物；build 阶段构建 cmd/bridge 与 cmd/a2a-server 两个静态二进制。
#
#   docker build --target relay    -t bridge-relay:local    -f deploy/docker/Dockerfile .
#   docker build --target executor -t bridge-executor:local -f deploy/docker/Dockerfile .
#   docker build --target a2a-server -t bridge-a2a-server:local -f deploy/docker/Dockerfile .
#   docker build --target control  -t bridge-control:local  -f deploy/docker/Dockerfile .
#   docker build --target control-slim -t bridge-control-slim:local -f deploy/docker/Dockerfile .
#   docker build --target lane     -t bridge-lane:local     -f deploy/docker/Dockerfile .
#
# lane 是租约宿主（Kaggle/Colab 执行端）镜像：与 executor 同一层，另保证
# cred-lease + cred-git-helper 两个凭据面二进制在位（默认关闭、零行为变化，
# 见 docs/cred-broker-lane-image-20261214.md）。
#
# 各最终阶段都：
#   - 静态链接（CGO_ENABLED=0），运行时不依赖 libc/Go 工具链；
#   - 以非 root 用户运行：relay 固定 collin(1000:1000) 以读宿主 0700 策略/
#     状态目录（2026-12-16 事故）；executor/lane 为 bridge(10001)，control 为
#     collin(1000)，a2a-server 为 bridge(10001)；
#   - 入口脚本支持 *_TOKEN_FILE，便于用 Docker secret 注入密钥；
#   - 不带 systemd：relay/serve 本身就是单进程，信号由 PID 1 直接处理。

ARG GO_VERSION=1.27
# acp-base（2027-01-02 pi-only）：executor/control 共享 apk+pi-acp 层。
# claude/acp-bun 与 opencode 不再烘入（230+124MB），改 executor.yaml
# manifest 按需装卷（docs/image-pi-only-distributor.md）。旧 stickland
# acp-base digest pin 已去：pin 旧 base 会把 claude 烘回来。
ARG BRIDGE_BASE_IMAGE=acp-base
# 固定时间戳保层可复现：动态值（commit 时间）会每版破缓存，须恒定 0。
ARG SOURCE_DATE_EPOCH=0

# ---------- 编译 ----------
FROM golang:${GO_VERSION}-alpine AS compile-src
# VERSION 不进 build 阶段/ldflags：每版不同会破 Go build cache 与层复用；
# 版本只保留在各最终阶段末尾的 OCI label（见文件下方）。
WORKDIR /src
RUN apk add --no-cache git ca-certificates
COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod go mod download
COPY . .
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/bridge ./cmd/bridge
# cmd/a2a-server has no main.Version symbol (see cmd/a2a-server/main.go), so it
# must NOT get -X main.Version here or the build fails; keep only -s -w.
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/a2a-server ./cmd/a2a-server
# 凭据面（lane/控制面共用的租约客户端）二进制没有 main.Version，不能用 -X main.Version。
#   cred-lease      租约引导：bootstrap/watch/renew/end，写 0600 的 lane env 文件；
#   cred-git-helper git credential helper：只从 BRIDGE_CRED_TOKEN 读能力票。
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/cred-lease ./cmd/cred-lease
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/cred-git-helper ./cmd/cred-git-helper
# 凭据面（控制面管理/数据面）两个二进制同样没有 main.Version，不能用 -X main.Version。
#   cred-key     加密 keystore CLI：init-key / import / rotate / migrate-staged；
#   cred-broker  数据面(:18996) + 管理 unix socket；默认配置全关，不自启能力面。
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/cred-key ./cmd/cred-key
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/cred-broker ./cmd/cred-broker
# ACP 远端执行器（cmd/acp-remote）：控制面镜像必须自带一份可提取的二进制。
# 2026-12-14 线上阻塞实证：pi-remote 用的 acp-remote 是 0.1.28（2026-12-07
# 构建，/data/acp-binaries 分发的 tarball），strings 里没有
# BRIDGE_CRED_DISPATCH，dispatch 注入的七值根本到不了 lane；而 relay/
# executor/control 三个已部署镜像都不含 acp-remote，没有任何入口能从镜像更新
# 它。这里把源码构建的产物装进 control 阶段，用
#   docker create + docker cp 提取 /usr/local/bin/acp-remote
# 就能发布新 tarball（见 docs/acp-remote-control-image-20261214.md）。
# 同样没有 main.Version 符号，不能用 -X main.Version。
# 只进 control：relay/executor/lane 的二进制集合保持原样（lane 的
# acp-remote 由 codeg 的 acp-binaries 分发，不在镜像里）。
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/acp-remote ./cmd/acp-remote
# audit-redact (plan-bb4cd5cb R5/R6): cmd/audit-redact + internal/auditredact
# + sessionguard were merged but never shipped, so the control container had
# no production caller ("unknown command", envelope 2245). Build it here and
# ship it in the control stage only; same no-main.Version rule as cred-*.
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/audit-redact ./cmd/audit-redact
# deploy-manifest (trunk-gate-3): canary-decide caller, control-only,
# no main.Version symbol (same rule as audit-redact above).
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/deploy-manifest ./cmd/deploy-manifest
# deploy-agent (pipeline-deploy-agent): pull-type deploy agent, control-only,
# no main.Version symbol. Extracted on the new server via docker cp and run
# on the host (it drives the host docker daemon); image is its delivery path.
RUN --mount=type=cache,target=/root/.cache/go-build,id=bridge-go-build \
    --mount=type=cache,target=/go/pkg/mod,id=bridge-go-mod \
    CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w" \
        -o /out/deploy-agent ./cmd/deploy-agent

# ---------- artifact 复用 (2026-12-27) ----------
# CI compile 单 job: target=bin-export type=local 导出 /out, upload-artifact;
# image job 以命名 context build=./bin-artifact 遮蔽同名 stage,
# COPY --from=build /out/... 不变, compile-src 被 BuildKit 剪除不重编。
# 本地无命名 context 时 build 别名 stage 兜底, 行为不变。
FROM scratch AS bin-export
COPY --from=compile-src /out /out

FROM compile-src AS build


# ---------- acp-base：apk 工具集 + pi-acp（pi-only 共享层） ----------
# executor 与 control 的 apk 并集 + pi-acp（默认唯一 agent payload）。
# claude/opencode/mcp/skill 走 executor.yaml manifest 由 loader 装卷。
FROM alpine:3.22 AS acp-base
RUN apk add --no-cache ca-certificates tzdata bash git openssh-client curl procps \
        su-exec nodejs npm python3 py3-yaml rsync wget
# pi-acp@0.0.35 + 仓内 patched dist（MCP/silent-length 补丁，sha 权威在
# deploy/pi-acp-dist-sync.json）。依赖平级包必须同拷 node_modules。
RUN mkdir -p /opt/bridge/pi-acp-pkg \
    && npm install --prefix /tmp/pi-acp-install --no-audit --no-fund "pi-acp@0.0.35" \
    && cp -r /tmp/pi-acp-install/node_modules/pi-acp/. /opt/bridge/pi-acp-pkg/ \
    && mkdir -p /opt/bridge/pi-acp-pkg/node_modules \
    && cp -r /tmp/pi-acp-install/node_modules/. /opt/bridge/pi-acp-pkg/node_modules/ \
    && rm -rf /tmp/pi-acp-install /opt/bridge/pi-acp-pkg/node_modules/pi-acp \
    && test -f /opt/bridge/pi-acp-pkg/dist/index.js \
    && node --check /opt/bridge/pi-acp-pkg/dist/index.js \
    && chmod -R a+rX /opt/bridge
ARG PI_ACP_PATCHED_DIST_SHA256=40ca1cefb779784808cb62314ff29455b9c562a508f96088a3eadf0e91bf26e9
COPY deploy/docker/pi-acp-mcp-patched-dist.js /opt/bridge/pi-acp-pkg/dist/index.js
RUN echo "${PI_ACP_PATCHED_DIST_SHA256}  /opt/bridge/pi-acp-pkg/dist/index.js" | sha256sum -c - \
    && grep -q "mcp.json" /opt/bridge/pi-acp-pkg/dist/index.js \
    && grep -q -- "--approve" /opt/bridge/pi-acp-pkg/dist/index.js \
    && grep -q "turnLength" /opt/bridge/pi-acp-pkg/dist/index.js \
    && grep -q "max_tokens" /opt/bridge/pi-acp-pkg/dist/index.js \
    && grep -q "PI_ACP_USAGE_UPDATE_MODE" /opt/bridge/pi-acp-pkg/dist/index.js \
    && node --check /opt/bridge/pi-acp-pkg/dist/index.js \
    && chmod 0755 /opt/bridge/pi-acp-pkg/dist/index.js \
    && chmod -R a+rX /opt/bridge/pi-acp-pkg
# loader + manifest：entrypoint 对账装 agent/mcp/skill 到 BRIDGE_AGENT_HOME 卷
COPY deploy/docker/executor_loader.py /usr/local/bin/executor_loader.py
COPY deploy/docker/executor.yaml /etc/bridge/executor.yaml
RUN chmod 0755 /usr/local/bin/executor_loader.py \
    && python3 /usr/local/bin/executor_loader.py --print-config-hash >/dev/null
LABEL org.opencontainers.image.title="bridge-acp-base" \
      org.opencontainers.image.description="shared apk + pi-acp base layer (pi-only)"

# ---------- 分发端：relay ----------
FROM alpine:3.22 AS relay

# 2026-12-16 事故：旧镜像默认 uid 10001，读不了宿主 0700 的 executors 策略
# 目录，入口又静默降级为单后端。镜像默认也固定为宿主属主 collin(1000:1000)，
# 并把 HOME 写进镜像默认值；deploy scripts/compose 仍显式传 user 作为冗余。
RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -g 1000 collin \
    && adduser -D -u 1000 -G collin -h /home/bridge -s /sbin/nologin collin \
    && mkdir -p /home/bridge/.local/state \
    && chown -R collin:collin /home/bridge

COPY --from=build /out/bridge /usr/local/bin/bridge
COPY deploy/docker/entrypoint-relay.sh /usr/local/bin/entrypoint
COPY deploy/docker/healthcheck-relay.sh /usr/local/bin/healthcheck
RUN chmod 0755 /usr/local/bin/bridge /usr/local/bin/entrypoint /usr/local/bin/healthcheck

ENV HOME=/home/bridge
USER 1000:1000
# ARG VERSION/LABEL 放阶段末尾：每版 VERSION 不同，LABEL 在大层之前会使
# 后续所有层 digest 逐版变化、零共享（2026-12-24 实测 unique 717MB/shared 8.3MB）。
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-relay" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge reverse-tunnel relay (control plane)"
WORKDIR /home/bridge
# 8780: 注册端点（执行端主动连）；19001: 默认后端端口（本机 shim 连）。
EXPOSE 8780 19001
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/healthcheck"]
ENTRYPOINT ["/usr/local/bin/entrypoint"]
CMD ["relay"]

# ---------- 执行端：serve ----------
FROM ${BRIDGE_BASE_IMAGE} AS executor

# bash/git/ssh 是 agent 在 workspace 里工作的最低工具集；默认 agent 只 pi，
# 其余 agent/mcp/skill 按 executor.yaml manifest 装卷。
# nodejs/npm 在此是必需的：pi-acp adapter 是 Node 包，运行时也要 node。
RUN addgroup -g 10001 bridge \
    && adduser -D -u 10001 -G bridge -h /home/bridge -s /bin/bash bridge \
    && mkdir -p /work /home/bridge/.local/state \
    && chown -R bridge:bridge /work /home/bridge

# rclone：Drive 等远端同步的外部二进制依赖，只装二进制，不烘 rclone.conf/token
# （配置仍在执行时递送）。用官方发行 zip 固定版本 + sha256，避免 current 漂移；
# unzip/sha256sum 由 alpine 基础镜像的 busybox 提供，curl 在上面的工具集里。
ARG RCLONE_VER=1.76.0
ARG RCLONE_SHA256=b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7
RUN cd /tmp \
    && curl -fsSL -o rclone.zip "https://downloads.rclone.org/v${RCLONE_VER}/rclone-v${RCLONE_VER}-linux-amd64.zip" \
    && echo "${RCLONE_SHA256}  rclone.zip" | sha256sum -c - \
    && unzip -q -o rclone.zip \
    && install -m 0755 "rclone-v${RCLONE_VER}-linux-amd64/rclone" /usr/local/bin/rclone \
    && rm -rf rclone.zip "rclone-v${RCLONE_VER}-linux-amd64" \
    && rclone --version

COPY --from=build /out/bridge /usr/local/bin/bridge
# 凭据面二进制（LANE CRED-BROKER-LANE-IMAGE）：装在执行端/租约宿主镜像里，
# 但默认不接线——不改 git config、不设 credential.helper、不读任何静态 PAT。
# cred-lease 在 BRIDGE_CRED_LEASE_BOOTSTRAP 关闭时直接打印 disabled 并 exit 0；
# cred-git-helper 只在 git 主动询问且 BRIDGE_CRED_TOKEN 存在时才输出凭据。
COPY --from=build /out/cred-lease /usr/local/bin/cred-lease
COPY --from=build /out/cred-git-helper /usr/local/bin/cred-git-helper
COPY deploy/docker/entrypoint-executor.sh /usr/local/bin/entrypoint
COPY deploy/docker/healthcheck-executor.sh /usr/local/bin/healthcheck
RUN chmod 0755 /usr/local/bin/bridge /usr/local/bin/entrypoint /usr/local/bin/healthcheck \
        /usr/local/bin/cred-lease /usr/local/bin/cred-git-helper \
    && BRIDGE_CRED_LEASE_BOOTSTRAP=on /usr/local/bin/cred-lease --help >/dev/null \
    && printf '' | /usr/local/bin/cred-git-helper get >/dev/null

# pi-acp 已在 acp-base 共享层；claude/opencode 改 manifest 装卷（executor.yaml）。
RUN test -x /opt/bridge/pi-acp-pkg/dist/index.js

# opencode 不再烘入：manifest 可选装卷，entrypoint 从卷同步 /work/opencode。

# 默认以 bridge 运行（与 systemd 的 User=runner 一致），因此 cap_drop: ALL 下
# 仍可正常工作。若需要入口替你 chown workspace，可显式 --user root 并加回
# SETUID/SETGID/CHOWN 能力；普通部署建议直接 chown 宿主目录。
USER bridge
# ARG VERSION/LABEL 放阶段末尾：每版 VERSION 不同，LABEL 在大层之前会使
# 后续所有层 digest 逐版变化、零共享（2026-12-24 实测 unique 717MB/shared 8.3MB）。
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-executor" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge executor (serve -connect, outbound only)"
WORKDIR /work
EXPOSE 19001
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/healthcheck"]
ENTRYPOINT ["/usr/local/bin/entrypoint"]
CMD ["serve"]

# ---------- 租约宿主 / lane：executor + 凭据面 ----------
# 与 executor 完全同一镜像层，只是把「lane 镜像」变成一个可 --target 的稳定名字，
# 方便部署侧（Kaggle/Colab 引导脚本）钉版本时引用，而不必知道二进制清单。
# 构建期断言两个凭据面二进制确实在镜像内且可执行：
#   - cred-lease --help 在 bootstrap 开关打开时打印 usage（默认关闭时只打印 disabled）；
#   - cred-git-helper 在无 BRIDGE_CRED_TOKEN 时对 get 不输出任何东西（降级为无凭据）。
# 两者都不落盘、不读静态 PAT；本阶段不写 git config / 不设 credential.helper。
FROM executor AS lane
RUN test -x /usr/local/bin/cred-lease \
    && test -x /usr/local/bin/cred-git-helper \
    && BRIDGE_CRED_LEASE_BOOTSTRAP=on /usr/local/bin/cred-lease --help | grep -q "usage: cred-lease" \
    && env -u BRIDGE_CRED_LEASE_BOOTSTRAP /usr/local/bin/cred-lease --help | grep -q "disabled" \
    && [ -z "$(printf '' | env -u BRIDGE_CRED_TOKEN /usr/local/bin/cred-git-helper get)" ]
# ARG VERSION/LABEL 放阶段末尾：每版 VERSION 不同，LABEL 在大层之前会使
# 后续所有层 digest 逐版变化、零共享（2026-12-24 实测 unique 717MB/shared 8.3MB）。
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-lane" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge lane / lease-host runtime: executor + cred-lease + cred-git-helper (credential plane inert by default)"

# ---------- A2A 服务端：a2a-server ----------
# 每个 (backend, runtime) 一个 A2A v1.0 JSON-RPC 端点（card + JSON-RPC + 可选 /files/）。
#   docker build --target a2a-server -t bridge-a2a-server:local -f deploy/docker/Dockerfile .
# 独立镜像仅用于单进程试跑；控制面实际由 compose.control.yml 复用 control 镜像、
# 换 entrypoint-a2a-server.sh 启动（见下方 control 阶段）。
# 注意：单进程试跑挂载 collin 的 state volume 时须加 --user 1000:1000，否则 state
# 目录（0700）与签名 key 文件（0600）对镜像默认的 uid 10001 不可读，建 a2a/ 子目录
# 会报 permission denied 退出（2026-11-28 协调员实测）；compose 服务本身以
# user: "1000:1000" 跑，不受影响。
FROM alpine:3.22 AS a2a-server

# curl 供 HEALTHCHECK 探 /healthz；tzdata/ca-certificates 与其它阶段一致。
RUN apk add --no-cache ca-certificates tzdata curl \
    && addgroup -g 10001 bridge \
    && adduser -D -u 10001 -G bridge -h /home/bridge -s /sbin/nologin bridge \
    && mkdir -p /home/bridge/.local/state \
    && chown -R bridge:bridge /home/bridge

COPY --from=build /out/a2a-server /usr/local/bin/a2a-server
COPY deploy/docker/entrypoint-a2a-server.sh /usr/local/bin/entrypoint-a2a-server.sh
RUN chmod 0755 /usr/local/bin/a2a-server /usr/local/bin/entrypoint-a2a-server.sh

USER bridge
# ARG VERSION/LABEL 放阶段末尾：每版 VERSION 不同，LABEL 在大层之前会使
# 后续所有层 digest 逐版变化、零共享（2026-12-24 实测 unique 717MB/shared 8.3MB）。
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-a2a-server" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge A2A v1.0 server for one (backend, runtime) pair"
WORKDIR /home/bridge
# 18993: 控制面 a2a-server 监听端口（与 compose.control.yml 的 a2a-server 对齐）。
EXPOSE 18993
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD curl -fsS http://127.0.0.1:18993/healthz || exit 1
ENTRYPOINT ["/usr/local/bin/entrypoint-a2a-server.sh"]

# ---------- 控制面：胶水层 ----------
# 一个镜像供 compose.control.yml 的常驻 service 与 profile 服务共用，只换 command/entrypoint。
#   docker build --target control -t bridge-control:local -f deploy/docker/Dockerfile .
# 与 relay/executor 两个 target 的区别：
# - 多了 python3（codeg-mcp-relay、claude-transcript-sync 都是 Python 脚本）、
#   py3-yaml（transcript-sync 目标解析走 executor-link.yaml，deploy/executor_target.py
#   在配置文件存在时 import yaml；镜像内缺 PyYAML 会 fail-closed 拒绝启动——V5 合入前置，
#   2026-12-07 合入刀补齐。alpine:3.22 的 PyYAML 包名为 py3-yaml（6.0.2-r0，main 仓库；
#   旧版 Alpine 的 py3-pyyaml 已更名），提供 python3 的 yaml 模块）。
#   nodejs + npm（bridge agent create 要 npm install 驱动，如 command-code 要求 Node >=22；
#   alpine:3.22 自带 node 22.23.5，满足要求）、
#   rsync + openssh-client（transcript-sync 要用；executor-link 用带自愈退避的 ssh；
#   反向 tunnel service 已于 2026-12-02 删除，控制面不再需要 autossh/SSH -R）、
#   bash + git + curl + procps（健康检查与 entrypoint 脚本要用；git 供控制面
#   gitcred_guard/凭据 helper 与仓库操作使用）；
# - 不带 systemd：每个 service 本身就是单进程，信号由 PID 1 直接处理；
# - 不设 USER：compose 里各 service 用 user: "1000:1000"（collin）跑，
#   与宿主 volume 的属主一致；镜像只保证 /home/bridge 属主是 1000，
#   并给 uid 1000 补一个 /etc/passwd 入口（collin，home /home/bridge）：
#   没有它，Go 的 user.Current() 与 ssh 的 getpwuid 都会失败，
#   dash 读不到 backends.json、executor-link 的 ssh 连不上执行端。
FROM ${BRIDGE_BASE_IMAGE} AS control

# git explicitly in control stage (cred-broker push runtime); base image
# may already carry it, apk add is then a no-op guarantee.
RUN apk add --no-cache git

RUN mkdir -p /home/bridge \
    && chown 1000:1000 /home/bridge \
    && addgroup -g 1000 collin \
    && adduser -D -u 1000 -G collin -h /home/bridge -s /bin/bash collin

COPY --from=build /out/bridge /usr/local/bin/bridge
COPY --from=build /out/a2a-server /usr/local/bin/a2a-server
# 凭据面控制工具（CRED-BROKER-CONTROL-IMAGE）：只装控制面管理/数据面二进制，
# 不装 lane 侧的 cred-git-helper（它在 lane/executor 镜像里）。
#   cred-key      keystore 管理 / migrate-staged；
#   cred-broker   数据面 + 管理 unix socket；
#   cred-lease    租约引导客户端，控制面用它向 0600 admin socket 申请能力，
#                 再把短票/环境文件交给 lane；admin socket 本身永不下发。
# 默认不接线：本镜像不 ENV 任何 BRIDGE_CRED_*、不写 git config、不烘任何
# keystore 或 master key；compose 里 cred-broker 走 profile "cred-broker"，
# 默认 `up -d` 不会启动它。
COPY --from=build /out/cred-key /usr/local/bin/cred-key
COPY --from=build /out/cred-broker /usr/local/bin/cred-broker
COPY --from=build /out/cred-lease /usr/local/bin/cred-lease
# audit-redact: retroactive audit-log credential scrubber (dry-run default,
# -write atomic 0600, value-free report), same control-only operator class.
COPY --from=build /out/audit-redact /usr/local/bin/audit-redact
COPY --from=build /out/deploy-manifest /usr/local/bin/deploy-manifest
COPY --from=build /out/deploy-agent /usr/local/bin/deploy-agent
# ACP-REMOTE-CONTROL-IMAGE (2026-12-14)：acp-remote 与上面三个 cred-* 同层
# 装进控制面镜像，成为分发端唯一的可信来源。镜像只是「带上可执行文件」，
# 不 ENV 任何 BRIDGE_CRED_*、不写 git config、不挂分发目录——发布 tarball 与
# 更新 codeg 的 pi-remote spec 仍是显式人工步骤（见
# docs/acp-remote-control-image-20261214.md）。relay/executor/lane 三个阶段
# 都不装它，保持既有二进制集合不变。
COPY --from=build /out/acp-remote /usr/local/bin/acp-remote
# A2A 默认 pi：-acp-command 指 base 层 pi-acp；claude 改 manifest 可选装卷。
# scripts were in repo but never packaged (2026-12-26 deploy probe FAIL).
COPY deploy/codeg-mcp-relay.py /usr/local/bin/codeg-mcp-relay
COPY deploy/claude-transcript-sync.py /usr/local/bin/claude-transcript-sync
# 保留非 Compose 的默认 aggregator 副本及其构建期校验。Compose 的 mcp-relay
# 使用独立的只读单文件 bind；不要把 override 目标路径烘入镜像，否则缺挂载会静默回退。
COPY deploy/codeg-mcp-workspace.py /usr/local/bin/codeg-mcp-workspace
# 上述两个脚本都 `import executor_target`（配置驱动的执行端目标解析）；脚本以
# /usr/local/bin/<script> 运行时 sys.path 含脚本目录，模块必须安装在同一目录，
# 否则镜像启动即 ModuleNotFoundError（2026-12-07 部署车实测）。
COPY deploy/executor_target.py /usr/local/bin/executor_target.py
# 控制面侧卫生工具：staged 凭据指纹声明 / 作用域化 helper / scrub
# （LANE-GITCRED-HYGIENE-20261214）。与 relay 读的声明 schema 一致，
# 容器内可直接 `gitcred_guard issue|verify|scrub|end-session`。
COPY deploy/gitcred_guard.py /usr/local/bin/gitcred_guard
RUN chmod 0755 /usr/local/bin/gitcred_guard && ln -sf /usr/local/bin/gitcred_guard \
        /usr/local/bin/gitcred_guard.py
COPY deploy/docker/entrypoint-ui-proxy.sh /usr/local/bin/entrypoint-ui-proxy.sh
COPY deploy/docker/entrypoint-dash-tasks.sh /usr/local/bin/entrypoint-dash-tasks.sh
COPY deploy/docker/entrypoint-executor-link.sh /usr/local/bin/entrypoint-executor-link.sh
COPY deploy/docker/entrypoint-a2a-server.sh /usr/local/bin/entrypoint-a2a-server.sh
COPY deploy/docker/entrypoint-laneq-owner.sh /usr/local/bin/entrypoint-laneq-owner.sh
COPY deploy/docker/entrypoint-reconciler-owner.sh /usr/local/bin/entrypoint-reconciler-owner.sh
COPY deploy/docker/healthcheck-relay.sh /usr/local/bin/healthcheck
COPY deploy/docker/healthcheck-laneq.sh /usr/local/bin/healthcheck-laneq
COPY deploy/docker/healthcheck-reconciler-owner.sh /usr/local/bin/healthcheck-reconciler-owner
COPY deploy/docker/healthcheck-tcp.sh /usr/local/bin/healthcheck-tcp
RUN chmod 0755 /usr/local/bin/bridge /usr/local/bin/a2a-server /usr/local/bin/codeg-mcp-relay \
        /usr/local/bin/codeg-mcp-workspace /usr/local/bin/claude-transcript-sync /usr/local/bin/entrypoint-ui-proxy.sh \
        /usr/local/bin/entrypoint-dash-tasks.sh /usr/local/bin/entrypoint-executor-link.sh \
        /usr/local/bin/entrypoint-a2a-server.sh /usr/local/bin/entrypoint-laneq-owner.sh \
        /usr/local/bin/entrypoint-reconciler-owner.sh \
        /usr/local/bin/healthcheck /usr/local/bin/healthcheck-tcp /usr/local/bin/healthcheck-laneq \
        /usr/local/bin/healthcheck-reconciler-owner \
        /usr/local/bin/cred-key /usr/local/bin/cred-broker /usr/local/bin/cred-lease \
        /usr/local/bin/acp-remote /usr/local/bin/audit-redact /usr/local/bin/deploy-manifest \
        /usr/local/bin/deploy-agent \
    && test -x /opt/bridge/pi-acp-pkg/dist/index.js \
    && test -x /usr/local/bin/codeg-mcp-workspace \
    && grep -q '"name": "lane_notify"' /usr/local/bin/codeg-mcp-workspace \
    && grep -q 'def lane_notify(' /usr/local/bin/codeg-mcp-workspace \
    && grep -q 'check_user_feedback' /usr/local/bin/codeg-mcp-workspace \
    && grep -q 'BROKER_TOOLS' /usr/local/bin/codeg-mcp-workspace \
    && test -x /usr/local/bin/cred-key \
    && test -x /usr/local/bin/cred-broker \
    && test -x /usr/local/bin/cred-lease \
    && test -x /usr/local/bin/acp-remote \
    && test -x /usr/local/bin/audit-redact \
    && test -x /usr/local/bin/deploy-manifest \
    && test -x /usr/local/bin/deploy-agent \
    && /usr/local/bin/cred-key --help >/dev/null 2>&1 \
    && /usr/local/bin/cred-broker --help >/dev/null 2>&1 \
    && /usr/local/bin/cred-lease --help >/dev/null 2>&1 \
    && /usr/local/bin/acp-remote --help >/dev/null 2>&1 \
    && /usr/local/bin/audit-redact --help >/dev/null 2>&1 \
    && git --version >/dev/null 2>&1

# ARG VERSION/LABEL 放阶段末尾：每版 VERSION 不同，LABEL 在大层之前会使
# 后续所有层 digest 逐版变化、零共享（2026-12-24 实测 unique 717MB/shared 8.3MB）。
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-control" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge control-plane glue: relay, dash, mcp-relay, executor-link, transcript-sync, laneq-owner, reconciler-owner"
WORKDIR /home/bridge
# 端口由 network_mode: host 直接用宿主网络，这里只作声明。
EXPOSE 18880 18881 19001 19002 8765 8767 18990 18995 18771 18993

# ---------- 控制面 slim（2027-01-02 image-slim P2） ----------
# compose.control.yml 除 a2a-server 外 12 个 service 的镜像：alpine + apk
# 子集 + 7 个 Go 二进制 + Python 脚本/entrypoint/healthcheck。完整 control
# 阶段保留给 a2a-server（唯一 ACP payload 消费者）、agent create 的一次性
# reconcile 容器（要 Node 运行时装 adapter，dash 只写 ops 队列不执行）与
# 运维二进制提取。slim 不带 Node 运行时：误用 slim 跑上述两类任务会因缺
# 运行时直接失败，而不是半可用。层序固定：apk -> 二进制（字母序）-> 脚本
# -> chmod/冒烟 -> label（末尾，防 VERSION 破层共享）。
#   docker build --target control-slim -t bridge-control-slim:local -f deploy/docker/Dockerfile .
FROM alpine:3.22 AS control-slim
RUN apk add --no-cache ca-certificates tzdata bash git openssh-client curl procps \
        su-exec python3 py3-yaml rsync wget
RUN mkdir -p /home/bridge \
    && chown 1000:1000 /home/bridge \
    && addgroup -g 1000 collin \
    && adduser -D -u 1000 -G collin -h /home/bridge -s /bin/bash collin
COPY --from=build /out/audit-redact /usr/local/bin/audit-redact
COPY --from=build /out/bridge /usr/local/bin/bridge
COPY --from=build /out/cred-broker /usr/local/bin/cred-broker
COPY --from=build /out/cred-key /usr/local/bin/cred-key
COPY --from=build /out/cred-lease /usr/local/bin/cred-lease
COPY --from=build /out/deploy-agent /usr/local/bin/deploy-agent
COPY --from=build /out/deploy-manifest /usr/local/bin/deploy-manifest
COPY deploy/codeg-mcp-relay.py /usr/local/bin/codeg-mcp-relay
COPY deploy/claude-transcript-sync.py /usr/local/bin/claude-transcript-sync
COPY deploy/codeg-mcp-workspace.py /usr/local/bin/codeg-mcp-workspace
COPY deploy/executor_target.py /usr/local/bin/executor_target.py
COPY deploy/gitcred_guard.py /usr/local/bin/gitcred_guard
COPY deploy/docker/entrypoint-ui-proxy.sh /usr/local/bin/entrypoint-ui-proxy.sh
COPY deploy/docker/entrypoint-dash-tasks.sh /usr/local/bin/entrypoint-dash-tasks.sh
COPY deploy/docker/entrypoint-executor-link.sh /usr/local/bin/entrypoint-executor-link.sh
COPY deploy/docker/entrypoint-laneq-owner.sh /usr/local/bin/entrypoint-laneq-owner.sh
COPY deploy/docker/entrypoint-reconciler-owner.sh /usr/local/bin/entrypoint-reconciler-owner.sh
COPY deploy/docker/healthcheck-relay.sh /usr/local/bin/healthcheck
COPY deploy/docker/healthcheck-laneq.sh /usr/local/bin/healthcheck-laneq
COPY deploy/docker/healthcheck-reconciler-owner.sh /usr/local/bin/healthcheck-reconciler-owner
COPY deploy/docker/healthcheck-tcp.sh /usr/local/bin/healthcheck-tcp
RUN chmod 0755 /usr/local/bin/audit-redact /usr/local/bin/bridge \
        /usr/local/bin/cred-broker /usr/local/bin/cred-key /usr/local/bin/cred-lease \
        /usr/local/bin/deploy-agent /usr/local/bin/deploy-manifest \
        /usr/local/bin/codeg-mcp-relay /usr/local/bin/codeg-mcp-workspace \
        /usr/local/bin/claude-transcript-sync /usr/local/bin/gitcred_guard \
        /usr/local/bin/entrypoint-ui-proxy.sh /usr/local/bin/entrypoint-dash-tasks.sh \
        /usr/local/bin/entrypoint-executor-link.sh /usr/local/bin/entrypoint-laneq-owner.sh \
        /usr/local/bin/entrypoint-reconciler-owner.sh \
        /usr/local/bin/healthcheck /usr/local/bin/healthcheck-tcp \
        /usr/local/bin/healthcheck-laneq /usr/local/bin/healthcheck-reconciler-owner \
    && ln -sf /usr/local/bin/gitcred_guard /usr/local/bin/gitcred_guard.py \
    && test -x /usr/local/bin/audit-redact \
    && test -x /usr/local/bin/bridge \
    && test -x /usr/local/bin/cred-broker \
    && test -x /usr/local/bin/cred-key \
    && test -x /usr/local/bin/cred-lease \
    && test -x /usr/local/bin/deploy-agent \
    && test -x /usr/local/bin/deploy-manifest \
    && test -x /usr/local/bin/codeg-mcp-workspace \
    && grep -q '"name": "lane_notify"' /usr/local/bin/codeg-mcp-workspace \
    && grep -q 'def lane_notify(' /usr/local/bin/codeg-mcp-workspace \
    && grep -q 'check_user_feedback' /usr/local/bin/codeg-mcp-workspace \
    && grep -q 'BROKER_TOOLS' /usr/local/bin/codeg-mcp-workspace \
    && /usr/local/bin/cred-key --help >/dev/null 2>&1 \
    && /usr/local/bin/cred-broker --help >/dev/null 2>&1 \
    && /usr/local/bin/cred-lease --help >/dev/null 2>&1 \
    && /usr/local/bin/audit-redact --help >/dev/null 2>&1 \
    && git --version >/dev/null 2>&1 \
    && python3 -c 'import yaml'
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-control-slim" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge control-plane slim: relay, dash, mcp-relay, executor-link, transcript-sync, laneq-owner, reconciler-owner, cred-broker"
WORKDIR /home/bridge
EXPOSE 18880 18881 19001 19002 8765 8767 18990 18995 18771

# ---------- distributor 空壳矩阵（2027-01-02 pi-only） ----------
# dash/broker/mcp/relay 各单 payload 壳，pull 十几MB；compose 现行 slim
# 切分不变，部署切空壳走真行逐容器复刻+bak 回滚（S10）。
FROM alpine:3.22 AS dash
RUN apk add --no-cache ca-certificates tzdata curl \
    && addgroup -g 1000 collin \
    && adduser -D -u 1000 -G collin -h /home/bridge -s /sbin/nologin collin \
    && mkdir -p /home/bridge/.local/state && chown -R collin:collin /home/bridge
COPY --from=build /out/bridge /usr/local/bin/bridge
COPY deploy/docker/healthcheck-relay.sh /usr/local/bin/healthcheck
RUN chmod 0755 /usr/local/bin/bridge /usr/local/bin/healthcheck
ENV HOME=/home/bridge
USER 1000:1000
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-dash" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge dash shell (single binary)"
WORKDIR /home/bridge
EXPOSE 8765 8767
ENTRYPOINT ["/usr/local/bin/bridge"]

FROM alpine:3.22 AS broker
RUN apk add --no-cache ca-certificates tzdata git \
    && addgroup -g 1000 collin \
    && adduser -D -u 1000 -G collin -h /home/bridge -s /sbin/nologin collin \
    && mkdir -p /home/bridge/.local/state && chown -R collin:collin /home/bridge
COPY --from=build /out/cred-broker /usr/local/bin/cred-broker
RUN chmod 0755 /usr/local/bin/cred-broker && git --version >/dev/null
ENV HOME=/home/bridge
USER 1000:1000
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-broker" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge cred-broker shell (single binary + git)"
WORKDIR /home/bridge
EXPOSE 18996
ENTRYPOINT ["/usr/local/bin/cred-broker"]

FROM alpine:3.22 AS mcp
RUN apk add --no-cache ca-certificates tzdata python3 py3-yaml \
    && addgroup -g 1000 collin \
    && adduser -D -u 1000 -G collin -h /home/bridge -s /sbin/nologin collin \
    && mkdir -p /home/bridge/.local/state && chown -R collin:collin /home/bridge
COPY deploy/codeg-mcp-relay.py /usr/local/bin/codeg-mcp-relay
COPY deploy/codeg-mcp-workspace.py /usr/local/bin/codeg-mcp-workspace
COPY deploy/executor_target.py /usr/local/bin/executor_target.py
RUN chmod 0755 /usr/local/bin/codeg-mcp-relay /usr/local/bin/codeg-mcp-workspace \
    && python3 -c 'import yaml'
ENV HOME=/home/bridge
USER 1000:1000
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-mcp" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge mcp shell (python relay/workspace)"
WORKDIR /home/bridge
EXPOSE 18990 18995
ENTRYPOINT ["python3", "/usr/local/bin/codeg-mcp-relay"]
