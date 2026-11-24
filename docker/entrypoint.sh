#!/usr/bin/env bash
# colab-lab 容器入口：把参数原样交给统一入口 `python3 -m harness`。
# 默认跑 admin 后台（见 Dockerfile CMD）；`docker run` 后面的命令会替换 CMD，
# 也可以直接跑别的工具，例如：docker run ... colab-lab env-report。
set -euo pipefail
cd /app
if [ "$#" -eq 0 ]; then
  set -- admin --host 0.0.0.0 --port 8790
fi
exec python3 -m harness "$@"
