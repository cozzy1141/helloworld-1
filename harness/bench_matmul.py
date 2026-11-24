#!/usr/bin/env python3
"""T4 基线基准：matmul 吞吐 + 显存带宽 + 端到端延迟。

目的不是刷高分，而是**给免费 T4 一个可比的锚点**：
之后任何工具声称"在你的免费号上跑通了 GPU"，都应该能在相同数值范围内复现这份结果。
数值明显偏低（比如 fp16 matmul 只有个位数 TFLOP/s）通常意味着：
  * 拿到的是 CPU runtime（见 env_report 的 gpu_name）
  * 被降频 / 与他人共享（Colab 免费档常见）
  * 驱动或 cuDNN 版本不匹配

用法:
    python3 bench_matmul.py [--out results/bench.json] [--dtype float16] [--quick]
"""

from __future__ import annotations

import argparse
import json
import platform
import statistics
import sys
import time
from pathlib import Path
from typing import Any

SCHEMA = "colab-lab/bench_matmul/1"


def _sync(torch: Any) -> None:
    if torch.cuda.is_available():
        torch.cuda.synchronize()


def bench_matmul(torch: Any, dtype_name: str, sizes: list[int], iters: int) -> list[dict]:
    dtype = getattr(torch, dtype_name)
    results = []
    for n in sizes:
        try:
            a = torch.randn(n, n, device="cuda", dtype=dtype)
            b = torch.randn(n, n, device="cuda", dtype=dtype)
        except RuntimeError as exc:  # OOM 在 16GB 的 T4 上很常见，跳过而不是崩
            results.append({"size": n, "skipped": f"alloc failed: {exc}"})
            continue

        # warmup：首个 kernel 会吃 JIT/autotune 成本，必须排除
        for _ in range(2):
            c = a @ b
        _sync(torch)
        del c

        samples = []
        for _ in range(iters):
            t0 = time.perf_counter()
            c = a @ b
            _sync(torch)
            samples.append(time.perf_counter() - t0)
            del c
        del a, b

        best = min(samples)
        med = statistics.median(samples)
        flops = 2 * n**3  # 2*N^3 = N^3 次乘加
        results.append(
            {
                "size": n,
                "dtype": dtype_name,
                "best_ms": round(best * 1e3, 3),
                "median_ms": round(med * 1e3, 3),
                "best_tflops": round(flops / best / 1e12, 2),
                "median_tflops": round(flops / med / 1e12, 2),
                "iters": iters,
            }
        )
    return results


def bench_bandwidth(torch: Any, mib: int = 512, iters: int = 10) -> dict:
    """显存带宽：T4 理论 ~320 GB/s，实测 copy 有效带宽约为此值的 60-80%。"""
    n = mib * 1024 * 1024 // 4  # float32
    try:
        src = torch.empty(n, dtype=torch.float32, device="cuda")
        dst = torch.empty_like(src)
    except RuntimeError as exc:
        return {"skipped": f"alloc failed: {exc}"}

    samples = []
    for _ in range(iters):
        t0 = time.perf_counter()
        dst.copy_(src)
        _sync(torch)
        samples.append(time.perf_counter() - t0)
    best = min(samples)
    # copy 同时读+写 => 有效带宽 = 2 * 字节数 / 时间
    gbs = 2 * src.numel() * 4 / best / 1e9
    return {
        "size_mib": mib,
        "best_ms": round(best * 1e3, 3),
        "effective_gib_per_s": round(gbs, 1),
    }


def bench_launch_overhead(torch: Any, iters: int = 200) -> dict:
    """kernel 启动延迟：小 kernel 密集场景（数据管道、逐 batch 后处理）的真实瓶颈。

    必须预热。首次调用某个 op 会触发 CUDA kernel module 懒加载，
    实测在 Colab T4 上代价 ~30-50 ms；不预热把这一次均摊进 200 次循环，
    会把 8.8 us/launch 测成 270 us/launch（踩过这个坑）。
    """
    x = torch.zeros(1, device="cuda")
    t0 = time.perf_counter()
    x.add_(1.0)
    _sync(torch)
    first_call_ms = round((time.perf_counter() - t0) * 1e3, 2)
    for _ in range(20):
        x.add_(1.0)
    _sync(torch)

    t0 = time.perf_counter()
    for _ in range(iters):
        x.add_(1.0)
    _sync(torch)
    total = time.perf_counter() - t0
    return {
        "iters": iters,
        "total_ms": round(total * 1e3, 2),
        "us_per_launch": round(total / iters * 1e6, 2),
        "first_call_ms": first_call_ms,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="GPU baseline benchmark")
    ap.add_argument("--out", default="results/bench.json")
    ap.add_argument("--dtype", default="float16", choices=["float16", "float32", "bfloat16"])
    ap.add_argument("--sizes", default="1024,2048,4096")
    ap.add_argument("--iters", type=int, default=5)
    ap.add_argument("--quick", action="store_true", help="只跑 1024/2048，2 次迭代")
    args = ap.parse_args()

    try:
        import torch  # noqa: PLC0415
    except Exception as exc:  # noqa: BLE001
        print(
            f"torch unavailable ({type(exc).__name__}: {exc}) — 这不是基准失败，"
            f"是环境里没有 torch；先 `pip install torch --index-url "
            f"https://download.pytorch.org/whl/cu121`"
        )
        return 3

    if not torch.cuda.is_available():
        print("torch.cuda.is_available() == False：拿到的是 CPU runtime，基准无意义。")
        return 3

    sizes = [1024, 2048] if args.quick else [int(s) for s in args.sizes.split(",")]
    iters = 2 if args.quick else args.iters

    dtype_names = [args.dtype]
    if not args.quick and args.dtype != "float32":
        dtype_names.append("float32")  # 只有 fp16 数字没有参照系

    report: dict[str, Any] = {
        "schema": SCHEMA,
        "collected_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "env": {
            "hostname": platform.node(),
            "torch": torch.__version__,
            "cuda": getattr(torch.version, "cuda", None),
            "gpu": torch.cuda.get_device_name(0),
            "total_memory_gib": round(
                torch.cuda.get_device_properties(0).total_memory / 1024**3, 2
            ),
        },
        "matmul": [],
        "bandwidth": bench_bandwidth(torch) if not args.quick else None,
        "launch_overhead": bench_launch_overhead(torch) if not args.quick else None,
    }
    for name in dtype_names:
        report["matmul"].extend(bench_matmul(torch, name, sizes, iters))

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2, ensure_ascii=False))

    print(
        f"gpu    {report['env']['gpu']}  ({report['env']['total_memory_gib']} GiB, "
        f"torch {report['env']['torch']}, cuda {report['env']['cuda']})"
    )
    for row in report["matmul"]:
        if "skipped" in row:
            print(f"  {row['size']:>5} skip: {row['skipped']}")
            continue
        print(
            f"  {row['size']:>5} {row['dtype']:<9} "
            f"best {row['best_ms']:>8.3f} ms  {row['best_tflops']:>6.2f} TFLOP/s"
        )
    if report["bandwidth"] and "effective_gib_per_s" in report["bandwidth"]:
        print(f"hbm    {report['bandwidth']['effective_gib_per_s']} GiB/s effective copy")
    if report["launch_overhead"]:
        lo = report["launch_overhead"]
        print(
            f"launch {lo['us_per_launch']} us/kernel (warm)   first-call {lo['first_call_ms']} ms"
        )
    print(f"-> {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
