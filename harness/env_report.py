#!/usr/bin/env python3
"""采集 Colab（或任意主机）的运行环境证据，输出 JSON + 人读摘要。

设计约束：
  * 只用 stdlib，torch 缺失时降级而不是崩 —— 这个脚本要在"最裸的免费 runtime"上也能跑完。
  * 每条证据都带来源（哪个文件/哪条命令），方便别人复核。
  * `gpu_name` 为空即视为"没拿到 GPU"，退出码 3，让上层流水线能直接判定。

用法:
    python3 env_report.py [--out results/env.json] [--quiet]
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

SCHEMA = "colab-lab/env_report/1"


def _run(cmd: list[str], timeout: int = 20) -> tuple[int, str]:
    """跑外部命令，返回 (rc, 合并输出)。命令不存在时 rc=-1 而不是抛异常。"""
    exe = shutil.which(cmd[0])
    if exe is None:
        return -1, f"<{cmd[0]} not found>"
    try:
        p = subprocess.run(
            [exe, *cmd[1:]], capture_output=True, text=True, timeout=timeout, check=False
        )
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except subprocess.TimeoutExpired:
        return -2, f"<timeout after {timeout}s>"
    except OSError as exc:
        return -3, f"<{type(exc).__name__}: {exc}>"


def _read(path: str, limit: int = 4096) -> str | None:
    try:
        return Path(path).read_text(errors="replace")[:limit].strip()
    except OSError:
        return None


def collect_nvidia() -> dict[str, Any]:
    """nvidia-smi 是唯一可信的 GPU 事实来源；torch 视图单独记录以便交叉验证。"""
    out: dict[str, Any] = {"nvidia_smi_present": shutil.which("nvidia-smi") is not None}

    rc, txt = _run(
        [
            "nvidia-smi",
            "--query-gpu=name,driver_version,memory.total,memory.used,"
            "temperature.gpu,power.draw,clocks.sm,compute_cap",
            "--format=csv,noheader",
        ]
    )
    out["query_rc"] = rc
    out["query_raw"] = txt.strip()

    rows = []
    for line in txt.strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 8:
            rows.append(
                {
                    "name": parts[0],
                    "driver_version": parts[1],
                    "memory_total": parts[2],
                    "memory_used": parts[3],
                    "temperature_c": parts[4],
                    "power_draw": parts[5],
                    "sm_clock": parts[6],
                    "compute_cap": parts[7],
                }
            )
    out["gpus"] = rows

    rc2, txt2 = _run(["nvidia-smi", "-L"])
    out["list_rc"] = rc2
    out["list_raw"] = txt2.strip()
    return out


def collect_torch() -> dict[str, Any]:
    """torch 视图；不可用时记录原因，不当失败。"""
    try:
        import torch  # noqa: PLC0415 - 故意延迟导入，缺 torch 时也要跑完
    except Exception as exc:  # noqa: BLE001 - 任何导入错误都只是"没有 torch"
        return {"available": False, "reason": f"{type(exc).__name__}: {exc}"}

    info: dict[str, Any] = {
        "available": True,
        "version": torch.__version__,
        "cuda_available": bool(torch.cuda.is_available()),
        "cuda_version": getattr(torch.version, "cuda", None),
        "cudnn_version": (
            torch.backends.cudnn.version() if hasattr(torch.backends, "cudnn") else None
        ),
        "device_count": torch.cuda.device_count(),
        "devices": [],
    }
    for i in range(torch.cuda.device_count()):
        props = torch.cuda.get_device_properties(i)
        info["devices"].append(
            {
                "index": i,
                "name": props.name,
                "total_memory_gib": round(props.total_memory / 1024**3, 2),
                "capability": f"{props.major}.{props.minor}",
                "multi_processor_count": props.multi_processor_count,
            }
        )
    if torch.cuda.is_available():
        # 真算一次：能枚举设备不等于能算，这是最便宜的"活体"证据
        try:
            x = torch.randn(256, 256, device="cuda")
            t0 = time.perf_counter()
            y = (x @ x).sum().item()
            torch.cuda.synchronize()
            info["smoke_matmul_ok"] = True
            info["smoke_matmul_seconds"] = round(time.perf_counter() - t0, 6)
            info["smoke_matmul_sum"] = round(float(y), 3)
        except Exception as exc:  # noqa: BLE001
            info["smoke_matmul_ok"] = False
            info["smoke_matmul_error"] = f"{type(exc).__name__}: {exc}"
    return info


def collect_host() -> dict[str, Any]:
    total_ram = None
    meminfo = _read("/proc/meminfo")
    if meminfo:
        for line in meminfo.splitlines():
            if line.startswith("MemTotal:"):
                total_ram = int(line.split()[1]) // 1024  # MiB
                break

    cgroup_limit = None
    for cand in ("/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"):
        raw = _read(cand)
        if raw and raw.isdigit():
            val = int(raw)
            if val < 1 << 60:  # 未设限时是个巨大值，忽略
                cgroup_limit = val // 1024**2
                break

    cpu_model = None
    cpuinfo = _read("/proc/cpuinfo", limit=8192)
    if cpuinfo:
        for line in cpuinfo.splitlines():
            if line.startswith("model name"):
                cpu_model = line.split(":", 1)[1].strip()
                break

    du = shutil.disk_usage("/")
    return {
        "hostname": socket.gethostname(),
        "fqdn": socket.getfqdn(),
        "python": sys.version.split()[0],
        "python_impl": platform.python_implementation(),
        "platform": platform.platform(),
        "machine": platform.machine(),
        "cpu_count": os.cpu_count(),
        "cpu_model": cpu_model,
        "ram_total_mib": total_ram,
        "cgroup_memory_limit_mib": cgroup_limit,
        "disk_root_total_gib": round(du.total / 1024**3, 1),
        "disk_root_free_gib": round(du.free / 1024**3, 1),
        "is_root": (os.geteuid() == 0) if hasattr(os, "geteuid") else None,
        "colab_env": {
            k: v
            for k, v in sorted(os.environ.items())
            if k.startswith(("COLAB", "TPU", "NVIDIA", "CUDA", "LD_LIBRARY"))
        },
        "evidence_sources": {
            "ram_total_mib": "/proc/meminfo MemTotal",
            "cgroup_memory_limit_mib": "/sys/fs/cgroup/memory.max",
            "cpu_model": "/proc/cpuinfo model name",
        },
    }


def collect_runtime_quirks() -> dict[str, Any]:
    """Colab 免费档的真实约束都在这里体现：能否写 /content、有无 sudo、出网是否通。"""
    content = Path("/content")
    writable = False
    probe_err = None
    if content.is_dir():
        probe = content / ".colab_lab_write_probe"
        try:
            probe.write_text("ok")
            writable = probe.read_text() == "ok"
            probe.unlink()
        except OSError as exc:
            probe_err = f"{type(exc).__name__}: {exc}"

    rc_sudo, _ = _run(["sudo", "-n", "true"], timeout=10)
    rc_nvcc, nvcc = _run(["nvcc", "--version"], timeout=15)

    return {
        "content_dir_exists": content.is_dir(),
        "content_writable": writable,
        "content_write_error": probe_err,
        "passwordless_sudo": rc_sudo == 0,
        "nvcc_present": rc_nvcc == 0,
        "nvcc_version_line": next((ln for ln in nvcc.splitlines() if "release" in ln), None),
        "pip_freeze_count": len(_run(["pip", "freeze"], timeout=60)[1].splitlines()),
    }


def net_egress_probe() -> dict[str, Any]:
    """出网 + 带宽的粗测（1 MB 下载自 pypi，避免依赖第三方测速站）。"""
    import time
    import urllib.request

    url = "https://files.pythonhosted.org/packages/source/s/six/six-1.16.0.tar.gz"
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(url, timeout=20) as resp:  # noqa: S310 - 固定 https 常量
            data = resp.read()
        dt = max(time.perf_counter() - t0, 1e-6)
        return {
            "ok": True,
            "bytes": len(data),
            "seconds": round(dt, 3),
            "mib_per_s": round(len(data) / 1024**2 / dt, 2),
        }
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


def main() -> int:
    ap = argparse.ArgumentParser(description="collect environment evidence")
    ap.add_argument("--out", default="results/env.json")
    ap.add_argument("--quiet", action="store_true")
    ap.add_argument("--skip-net", action="store_true")
    args = ap.parse_args()

    report: dict[str, Any] = {
        "schema": SCHEMA,
        "collected_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "host": collect_host(),
        "nvidia": collect_nvidia(),
        "torch": collect_torch(),
        "runtime": collect_runtime_quirks(),
    }
    if not args.skip_net:
        report["network"] = net_egress_probe()

    gpu_name = None
    if report["torch"].get("devices"):
        gpu_name = report["torch"]["devices"][0]["name"]
    elif report["nvidia"].get("gpus"):
        gpu_name = report["nvidia"]["gpus"][0]["name"]
    report["verdict"] = {
        "gpu_name": gpu_name,
        "is_gpu_runtime": gpu_name is not None,
        "torch_cuda_ok": bool(report["torch"].get("cuda_available")),
        "usable": bool(gpu_name) and bool(report["torch"].get("smoke_matmul_ok")),
    }

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False))

    if not args.quiet:
        v = report["verdict"]
        h = report["host"]
        print(
            f"host          {h['hostname']}  ({h['machine']}, {h['cpu_count']} cpu, "
            f"{h['ram_total_mib']} MiB ram, cgroup {h['cgroup_memory_limit_mib']} MiB)"
        )
        print(f"python        {h['python']}  torch={report['torch'].get('version', 'n/a')}")
        print(
            f"gpu           {v['gpu_name'] or '(none)'}  cuda={report['torch'].get('cuda_version')}"
        )
        print(
            f"smoke matmul  {report['torch'].get('smoke_matmul_ok')} "
            f"{report['torch'].get('smoke_matmul_seconds', '')}"
        )
        print(
            f"content/{'' if report['runtime']['content_writable'] else ' NOT'} writable   "
            f"sudo={report['runtime']['passwordless_sudo']}   nvcc={report['runtime']['nvcc_present']}"
        )
        if "network" in report:
            n = report["network"]
            print(
                f"egress        {n.get('mib_per_s', 'FAIL')} MiB/s "
                f"{'' if n.get('ok') else n.get('error', '')}"
            )
        print(f"-> {out}   usable={v['usable']}")

    return 0 if report["verdict"]["is_gpu_runtime"] else 3


if __name__ == "__main__":
    sys.exit(main())
