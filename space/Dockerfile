# HuggingFace Space 专用镜像。
#
# 与通用 Dockerfile 的差异：
#   - 直接用预编译二进制，构建不依赖 Go 工具链与模块代理（HF 构建环境不可控）
#   - 固定监听 7860（HF 唯一允许的端口）
#   - 根目录只读友好：所有可写路径集中在 /work 与 /tmp
FROM python:3.12-slim-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    LANG=C.UTF-8 \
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

EXPOSE 7860

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsSk https://127.0.0.1:7860/v1/health || curl -fsS http://127.0.0.1:7860/v1/health || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/bridge"]
CMD ["serve", "-listen", ":7860", "-name", "hf", "-roots", "/work,/tmp,/home/runner", \
     "-max-jobs", "4", "-timeout", "20m", "-max-output", "8388608"]
