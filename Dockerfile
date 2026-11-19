# 通用执行端镜像：任意云 / 任意机器都能跑。
#
# 设计取舍：
#   - 静态编译（CGO_ENABLED=0），运行镜像不需要 libc 匹配
#   - 非 root（uid 10001），即使被逃逸也不是 root
#   - 单一入口，只暴露 7860 一个端口，兼容 HuggingFace Space 约定
#   - 不内置 shell 服务、不内置 sshd，攻击面只有 HTTP + WS

# ---------- 构建阶段 ----------
FROM golang:1.22-bookworm AS build
WORKDIR /src
ENV GOPROXY=https://goproxy.cn,https://proxy.golang.org,direct \
    CGO_ENABLED=0
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN go build -trimpath -ldflags "-s -w -X main.Version=1.0.0" -o /out/bridge ./cmd/bridge

# ---------- 运行时 ----------
FROM python:3.12-slim-bookworm

ARG WITH_NODE=true
ARG WITH_PLAYWRIGHT=false
ARG WITH_PI=true

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    LANG=C.UTF-8

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl git jq unzip xz-utils \
        build-essential pkg-config procps tini \
        libpq5 libssl3 \
    && rm -rf /var/lib/apt/lists/*

# Node 从官方镜像拷入，避免自己装 nvm 带来的版本漂移
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && node -v && npm -v

# 浏览器依赖按需安装：默认关掉，需要时 --build-arg WITH_PLAYWRIGHT=true
RUN if [ "$WITH_PLAYWRIGHT" = "true" ]; then \
      apt-get update && apt-get install -y --no-install-recommends \
        libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
        libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 \
        fonts-liberation fonts-noto-cjk \
      && rm -rf /var/lib/apt/lists/* ; \
    fi

# pi 是可选层：不加 --build-arg WITH_PI=false 时默认装，
# 装了它这个镜像就能直接承接 agent 会话，不装则退化成通用执行端。
RUN if [ "$WITH_PI" = "true" ]; then \
      npm install -g @earendil-works/pi-coding-agent >/dev/null 2>&1 \
      && pi --version ; \
    fi

COPY --from=build /out/bridge /usr/local/bin/bridge

# 非 root 运行
RUN groupadd -g 10001 runner \
 && useradd -u 10001 -g 10001 -m -d /home/runner -s /usr/sbin/nologin runner \
 && mkdir -p /work /home/runner/.config/bridge /home/runner/.local/state/bridge \
 && chown -R runner:runner /work /home/runner

USER runner
WORKDIR /work

ENV BRIDGE_TOKEN="" \
    BRIDGE_LISTEN=":7860"

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsSk https://127.0.0.1:7860/v1/health || curl -fsS http://127.0.0.1:7860/v1/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/bridge"]
CMD ["serve", "-listen", ":7860", "-name", "generic", "-roots", "/work,/tmp,/home/runner"]
