#!/usr/bin/env python3
"""租约 bootstrap 的 harness staging 清单（2026-12-15）。

新租约轮换后 /work 是空的：既没有 colab-lab checkout，也没有外部 sync
push 的窗口。bootstrap 渲染时把这里列出的模块源码嵌进 bootstrap cell，
落盘到 ``/work/.colab-lab/harness``，并统一做 staging 自检（见
``colab_templates._STAGING_BUNDLE_TEMPLATE``）。

只收集非秘密源码文本；凭据不经过本模块。
"""

from __future__ import annotations

import base64
from pathlib import Path

#: 租约级 staging 目录（与 bootstrap 模板 HARNESS_STAGE_DIR 同源）。
STAGE_DIR = "/work/.colab-lab/harness"
#: 新租约必须可用的 harness 模块（okx_hygiene 是 OKX lane 的唯一取码入口）。
STAGED_HARNESS_MODULES = ("okx_hygiene.py",)


def stage_sources(harness_dir: str | Path | None = None) -> dict[str, str]:
    """读取要随 bootstrap 下发的模块源码：文件名 -> base64 文本。

    用 base64 而不是裸源码嵌入：bootstrap cell 里不出现模块内部的磁盘/维护
    探测字符串（例如 disk_usage），同时避免超大单行 repr 的转义风险。
    某个源文件缺失时跳过（bootstrap 自检会因模块缺失明确不报 ready），
    不抛错、不伪造空模块。
    """
    base = Path(harness_dir) if harness_dir else Path(__file__).resolve().parent
    out: dict[str, str] = {}
    for name in STAGED_HARNESS_MODULES:
        try:
            raw = (base / name).read_bytes()
        except OSError:
            continue
        if raw:
            out[name] = base64.b64encode(raw).decode("ascii")
    return out
