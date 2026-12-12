# colab-lab 管理员后台镜像：python3 -m harness admin（stdlib http.server）。
#
#   docker build -t colab-lab:local .
#   docker run --rm -p 8790:8790 \
#     -v ~/.config/colab-lab:/home/colab/.config/colab-lab \
#     -v ~/.local/state/colab-lab:/home/colab/.local/state/colab-lab \
#     -v ~/.config/bridge:/home/colab/.config/bridge \
#     -v ~/.local/state/bridge:/home/colab/.local/state/bridge:ro \
#     ghcr.io/stickland1101/colab-lab:latest \
#     admin --host 0.0.0.0 --port 8790 --trust-proxy --secure-cookie \
#       --bridge-bin /usr/local/bin/bridge \
#       --bridge-public-url https://colab.uglycat.cc \
#       --relay-token-file /home/colab/.config/bridge/colab.token \
#       --lease-state-file /home/colab/.config/bridge/colab-lease.json \
#       --lease-relay-url wss://colab.uglycat.cc/v1/tunnel/register \
#       --lease-ttl 39600 --ensure-lease primary
#
# 运行时参数（bridge-bin、token/lease 文件、ensure-lease 等）不要烘进镜像，
# 用挂载卷 + 命令行传入；cloudflared tunnel 另起（token 是秘密，不进镜像）。
#
# 最后一个挂载（:~ro）是轮转“死亡事件短路探活”的接线：relay 把
# executor-events.jsonl 写在 host 的 ~/.local/state/bridge/（不是
# ~/.config/bridge/），不挂它控制器就永远读不到事件，只能回落 4 × 60s 探活
# （L5 实测死亡确认 252s）。见 docs/LEASE-ROTATION.md §3.1.3。
# python:3.11-slim 是 Debian 12，与服务器 Python 3.11.2 / Debian 12 对齐。

FROM python:3.11-slim

ARG VERSION=dev
LABEL org.opencontainers.image.title="colab-lab" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.description="Colab GPU runtime lease manager + admin backend"

# glibc 线程 arena 固化（memfix r2）：多线程下默认每线程一个 arena 会长期占住
# 已释放的堆内存（实测 RSS 250–277MB 中约 200MB 是 arena/pymalloc 留存、活内存仅
# ~60MB）。与控制面 compose 保持一致：限制 arena 数 + 64K 回收/mmap 阈值。
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MALLOC_ARENA_MAX=2 \
    MALLOC_TRIM_THRESHOLD_=65536 \
    MALLOC_MMAP_THRESHOLD_=65536

# rclone 是 vault 备份的外部二进制依赖（不是 pip 包）；curl 供 HEALTHCHECK 用；
# openssh-client 提供 ssh/scp，供运维和远端同步通道使用（镜像里原先没有 ssh）。
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates bash rclone openssh-client \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 1000 colab \
    && useradd -m -u 1000 -g colab -s /bin/bash colab \
    && mkdir -p /app/results /home/colab/.config /home/colab/.local/state \
    && chown -R colab:colab /app /home/colab

WORKDIR /app
COPY requirements.txt pyproject.toml ./
RUN pip install --no-cache-dir -r requirements.txt \
    && kaggle --version
# executor.yaml 必须在镜像根：executor_lease.default_executor_config() 取
# harness/ 的上一级（/app/executor.yaml）。漏拷会让租约认领全部 failed
# （FileNotFoundError: /app/executor.yaml），回归见
# tests/test_executor_yaml_packaging_20261212.py。
COPY executor.yaml ./
COPY harness/ ./harness/
COPY docker/entrypoint.sh /usr/local/bin/entrypoint
RUN chmod 0755 /usr/local/bin/entrypoint

USER colab
EXPOSE 8790
# /api/session 是公开路由（无需登录），run_lab.sh 也是这么探活的。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["curl", "-f", "http://127.0.0.1:8790/api/session"]
ENTRYPOINT ["/usr/local/bin/entrypoint"]
CMD ["admin", "--host", "0.0.0.0", "--port", "8790"]
