# bridge 单二进制镜像：分发端（relay）与执行端（serve）共用同一个构建产物。
#
#   docker build --target relay    -t bridge-relay:local    -f deploy/docker/Dockerfile .
#   docker build --target executor -t bridge-executor:local -f deploy/docker/Dockerfile .
#
# 两个最终阶段都：
#   - 静态链接（CGO_ENABLED=0），运行时不依赖 libc/Go 工具链；
#   - 以非 root 用户 (uid/gid 10001) 运行；
#   - 入口脚本支持 *_TOKEN_FILE，便于用 Docker secret 注入密钥；
#   - 不带 systemd：relay/serve 本身就是单进程，信号由 PID 1 直接处理。

ARG GO_VERSION=1.22

# ---------- 编译 ----------
FROM golang:${GO_VERSION}-alpine AS build
ARG VERSION=dev
WORKDIR /src
RUN apk add --no-cache git ca-certificates
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build \
        -trimpath -ldflags "-s -w -X main.Version=${VERSION}" \
        -o /out/bridge ./cmd/bridge

# ---------- 分发端：relay ----------
FROM alpine:3.20 AS relay
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-relay" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge reverse-tunnel relay (control plane)"

RUN apk add --no-cache ca-certificates tzdata \
    && addgroup -g 10001 bridge \
    && adduser -D -u 10001 -G bridge -h /home/bridge -s /sbin/nologin bridge

COPY --from=build /out/bridge /usr/local/bin/bridge
COPY deploy/docker/entrypoint-relay.sh /usr/local/bin/entrypoint
COPY deploy/docker/healthcheck-relay.sh /usr/local/bin/healthcheck
RUN chmod 0755 /usr/local/bin/bridge /usr/local/bin/entrypoint /usr/local/bin/healthcheck

USER bridge
WORKDIR /home/bridge
# 8780: 注册端点（执行端主动连）；19001: 默认后端端口（本机 shim 连）。
EXPOSE 8780 19001
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/healthcheck"]
ENTRYPOINT ["/usr/local/bin/entrypoint"]
CMD ["relay"]

# ---------- 执行端：serve ----------
FROM alpine:3.20 AS executor
ARG VERSION=dev
LABEL org.opencontainers.image.title="bridge-executor" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="bridge executor (serve -connect, outbound only)"

# bash/git/ssh 是 agent 在 workspace 里工作的最低工具集；node/python/pi/claude
# 等运行时请按需从本镜像扩展（见 docs/docker-deploy.md "扩展执行端镜像"）。
RUN apk add --no-cache ca-certificates tzdata bash git openssh-client curl procps \
        su-exec \
    && addgroup -g 10001 bridge \
    && adduser -D -u 10001 -G bridge -h /home/bridge -s /bin/bash bridge \
    && mkdir -p /work /home/bridge/.local/state \
    && chown -R bridge:bridge /work /home/bridge

COPY --from=build /out/bridge /usr/local/bin/bridge
COPY deploy/docker/entrypoint-executor.sh /usr/local/bin/entrypoint
COPY deploy/docker/healthcheck-executor.sh /usr/local/bin/healthcheck
RUN chmod 0755 /usr/local/bin/bridge /usr/local/bin/entrypoint /usr/local/bin/healthcheck

# 默认以 bridge 运行（与 systemd 的 User=runner 一致），因此 cap_drop: ALL 下
# 仍可正常工作。若需要入口替你 chown workspace，可显式 --user root 并加回
# SETUID/SETGID/CHOWN 能力；普通部署建议直接 chown 宿主目录。
USER bridge
WORKDIR /work
EXPOSE 19001
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/healthcheck"]
ENTRYPOINT ["/usr/local/bin/entrypoint"]
CMD ["serve"]
