# Render 专用执行端镜像。
#
# 与 HF/ECS 镜像的差异只有三点：
#   1. 不固定端口，监听 $PORT（Render 注入，默认 10000），必须绑 0.0.0.0
#   2. 不做 TLS —— Render 在边缘终止 TLS 并托管证书，容器内跑明文 HTTP
#   3. 默认 max-jobs 2 —— 免费实例只有 512MB / 0.1 CPU，开 4 会互相拖死
#
# 安全边界不变：HMAC 签名 + 只读根 + 非 root + 路径白名单。
FROM python:3.12-slim-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    LANG=C.UTF-8 \
    PORT=10000 \
    HOME=/home/runner

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl git jq unzip xz-utils build-essential procps tini \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

ARG WITH_PI=true
RUN if [ "$WITH_PI" = "true" ]; then \
      npm install -g @earendil-works/pi-coding-agent >/dev/null 2>&1 \
      && pi --version ; \
    fi

COPY bridge /usr/local/bin/bridge
RUN chmod 0755 /usr/local/bin/bridge

RUN groupadd -g 10001 runner \
 && useradd -u 10001 -g 10001 -m -d /home/runner -s /usr/sbin/nologin runner \
 && mkdir -p /work /home/runner/.config/bridge /home/runner/.local/state/bridge \
 && chown -R runner:runner /work /home/runner

USER runner
WORKDIR /work

EXPOSE 10000

# 容器内没有证书，走 http；Render 侧健康检查同样打这个路径。
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/v1/health" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/bridge"]
# 不传 -listen：由 serve 自己读 $PORT 并绑 0.0.0.0。
CMD ["serve", "-name", "render", "-roots", "/work,/tmp,/home/runner", \
     "-max-jobs", "2", "-max-sessions", "3", "-session-idle", "45m", \
     "-timeout", "20m", "-max-output", "8388608"]
