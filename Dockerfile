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


# glibc 线程 arena 固化（memfix r2）：多线程下默认每线程一个 arena 会长期占住
# 已释放的堆内存（实测 RSS 250–277MB 中约 200MB 是 arena/pymalloc 留存、活内存仅
# ~60MB）。与控制面 compose 保持一致：限制 arena 数 + 64K 回收/mmap 阈值。
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MALLOC_ARENA_MAX=2 \
    MALLOC_TRIM_THRESHOLD_=65536 \
    MALLOC_MMAP_THRESHOLD_=65536

# rclone 是 vault 备份的外部二进制依赖（不是 pip 包）；curl 供 HEALTHCHECK 用；
# openssh-client 提供 ssh/scp，供运维和远端同步通道使用（镜像里原先没有 ssh）。
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked --mount=type=cache,target=/var/lib/apt/lists,sharing=locked apt-get update \
    && apt-get install -y --no-install-recommends curl ca-certificates bash rclone openssh-client \
    && groupadd -g 1000 colab \
    && useradd -m -u 1000 -g colab -s /bin/bash colab \
    && mkdir -p /app/results /home/colab/.config /home/colab/.local/state \
    && chown -R colab:colab /app /home/colab

# Go 工具链（镜像层预装，EXECUTOR-GO-TOOLCHAIN-1808）：与 bridge go.mod 对齐
# (要求 go 1.27)，pin 已验证补丁 1.27.5。版本单点在
# harness/provider_bootstrap.py DEFAULT_GO_VERSION；此处 ARG 默认值、双 arch
# sha、scripts/verify_go_toolchain.sh 期望版本四处必须一致，
# tests/test_executor_go_toolchain_20261215.py 钉死防漂移（改版同改四处+sha）。
# 取舍：选镜像层而非启动时 bootstrap 下载——tarball 68MB、解压后约 283MB
# 烘进镜像（ghcr.io/stickland1101/colab-lab 体积增量可接受），换取租约/容器
# 启动零下载时延、which go 立即可用、版本随镜像 digest 不可漂移；无镜像的
# Colab/Kaggle kernel 与 vm-systemd 路径没有可烘的层，改走 bootstrap 缓存
# 安装（provider_bootstrap.install_go / colab_templates.ensure_go，同版同 sha）。
# GOTOOLCHAIN=local：租约内 go.mod 高于 pin 时明确报错，不静默拉新工具链。
ARG GO_VERSION=1.27.5
ARG GO_SHA256_AMD64=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
ARG GO_SHA256_ARM64=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
RUN set -eu; arch="$(uname -m)"; \
    case "$arch" in \
      x86_64) go_arch=amd64; go_sha="$GO_SHA256_AMD64" ;; \
      aarch64|arm64) go_arch=arm64; go_sha="$GO_SHA256_ARM64" ;; \
      *) echo "unsupported arch: $arch" >&2; exit 1 ;; \
    esac; \
    tarball="go${GO_VERSION}.linux-${go_arch}.tar.gz"; \
    tmpdir="$(mktemp -d)"; \
    curl -fsSL "https://go.dev/dl/${tarball}" -o "${tmpdir}/${tarball}"; \
    if [ -n "$go_sha" ]; then echo "$go_sha  ${tmpdir}/${tarball}" | sha256sum -c -; fi; \
    mkdir -p "/usr/local/lib/go${GO_VERSION}"; \
    tar -xzf "${tmpdir}/${tarball}" -C "/usr/local/lib/go${GO_VERSION}" --strip-components=1; \
    rm -rf "${tmpdir}"; \
    ln -sfn "/usr/local/lib/go${GO_VERSION}/bin/go" /usr/local/bin/go; \
    ln -sfn "/usr/local/lib/go${GO_VERSION}/bin/gofmt" /usr/local/bin/gofmt; \
    go version | grep -q "go${GO_VERSION}"
ENV GOTOOLCHAIN=local

WORKDIR /app
COPY requirements.txt pyproject.toml ./
RUN --mount=type=cache,target=/root/.cache/pip pip install -r requirements.txt \
    && kaggle --version
# executor.yaml 必须在镜像根：executor_lease.default_executor_config() 取
# harness/ 的上一级（/app/executor.yaml）。漏拷会让租约认领全部 failed
# （FileNotFoundError: /app/executor.yaml），回归见
# tests/test_executor_yaml_packaging_20261212.py。
COPY executor.yaml ./
COPY harness/ ./harness/
# kaggle/bootstrap.py 是 KernelBuilder 的默认模板（DEFAULT_BOOTSTRAP =
# harness/../kaggle/bootstrap.py）。漏拷时容器内 push 每轮 FileNotFoundError；
# 回归见 tests/test_kaggle_push_filenotfound_20261220.py。
COPY kaggle/ ./kaggle/
COPY docker/entrypoint.sh /usr/local/bin/entrypoint
# Go 自证脚本烘进镜像（EXECUTOR-GO-TOOLCHAIN-0118）：镜像里可直接
# `verify-go-toolchain` 复验 which go / 版本 / temp-module go test，
# 不必再从仓里挂载 scripts/ 出来。
COPY scripts/verify_go_toolchain.sh /usr/local/bin/verify-go-toolchain
RUN chmod 0755 /usr/local/bin/entrypoint /usr/local/bin/verify-go-toolchain

USER colab
EXPOSE 8790
# /api/session 是公开路由（无需登录），run_lab.sh 也是这么探活的。
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["curl", "-f", "http://127.0.0.1:8790/api/session"]
ENTRYPOINT ["/usr/local/bin/entrypoint"]
CMD ["admin", "--host", "0.0.0.0", "--port", "8790"]
ARG VERSION=dev
LABEL org.opencontainers.image.title="colab-lab" org.opencontainers.image.version="${VERSION}" org.opencontainers.image.description="Colab GPU runtime lease manager + admin backend"
