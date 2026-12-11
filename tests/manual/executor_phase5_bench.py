#!/usr/bin/env python3
"""Phase 5 实测脚本：bootstrap 渲染耗时 + 单元装载冷/热 + 跨租约 npm 缓存复用。

两种模式，同一份脚本可在基线/改动分支上各跑一次做前后对比：

* ``--mode render``：只量 ``build_bootstrap`` 渲染耗时（基线只有这个能力）。
* ``--mode all``   ：渲染 + loader 冷/热装载 + 跨租约 npm 缓存 + 离线复用 + skills 索引。

输出 JSON 到 stdout（或 ``--out``），不写任何凭据，不启动 bridge。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import executor_loader as ex  # noqa: E402


def _render_time(lease: el.LeaseConfig, token: str, rounds: int) -> dict:
    """控制面渲染 bootstrap 的耗时（不含 Colab 侧执行）。"""
    el.build_bootstrap(lease, token)  # 预热 import/清单读取
    samples = []
    for _ in range(rounds):
        started = time.perf_counter()
        code = el.build_bootstrap(lease, token)
        samples.append((time.perf_counter() - started) * 1000.0)
    samples.sort()
    return {
        "rounds": rounds,
        "cell_bytes": len(code),
        "median_ms": round(samples[len(samples) // 2], 2),
        "best_ms": round(samples[0], 2),
        "worst_ms": round(samples[-1], 2),
    }


def _bootstrap_unit_ns(state_dir: Path, artifacts: bool = False) -> dict:
    """取 bootstrap 内嵌的 loader + installer（与租约上跑的完全同一份代码）。"""
    lease = el.LeaseConfig(artifacts_enabled=artifacts)
    code = el.build_bootstrap(lease, "bench-no-token")
    script = code.split("\nassert_cpu()\n", 1)[0]
    ns: dict = {"__name__": "executor_phase5_bench"}
    exec(compile(script, "<executor-phase5-bench>", "exec"), ns)  # noqa: S102
    ns["EXECUTOR_STATE_DIR"] = str(state_dir)
    return ns


def _load(ns: dict, state_dir: Path, profile: str = "mcp", *,
          warmup: bool = False) -> dict:
    """跑一次装载，返回耗时 + state + 证据行。"""
    state_path = state_dir / "state.json"
    lines: list[str] = []
    loader = ns["ExecutorLoader"](
        ns["EXECUTOR_CONFIG"], config_dir=str(state_dir), manifests=ns["EXECUTOR_MANIFESTS"]
    )
    facts = {"node_version": "22.23.5", "npm_cache": ns["npm_cache_dir"]()}
    skip = () if ns["EXECUTOR_ARTIFACTS_ENABLED"] else ("artifacts",)
    started = time.perf_counter()
    if warmup:
        result = loader.warmup(
            installers=ns["executor_installers"](), facts=facts,
            state_path=state_path, emit=lines.append, skip_sections=skip,
        )
    else:
        result = loader.install(
            profile, installers=ns["executor_installers"](), facts=facts,
            state_path=state_path, emit=lines.append, skip_sections=skip,
        )
    elapsed = (time.perf_counter() - started) * 1000.0
    doc = json.loads(state_path.read_text())
    return {
        "profile": result["profile"],
        "ms": round(elapsed, 1),
        "units": {r["name"]: {"status": r["status"], "cache": r.get("cache"),
                              "detail": r.get("detail", "")} for r in result["units"]},
        "cache": result["cache"],
        "fatal": result["fatal"],
        "evidence": {
            "units": any(ln.startswith(ex.EVIDENCE_MARKER) for ln in lines),
            "cache": any(ln.startswith(ex.CACHE_EVIDENCE_MARKER) for ln in lines),
            "warmup": any(ln.startswith(ex.WARMUP_EVIDENCE_MARKER) for ln in lines),
        },
        "state_cache": doc.get("cache"),
    }


def _offline_reuse(ns: dict, cache_dir: str, pkg: str) -> dict:
    """同 cache 目录 + `npm_config_offline=true` 再装到一个全新 prefix。"""
    prefix = Path(cache_dir).parent / "offline-probe"
    shutil.rmtree(prefix, ignore_errors=True)
    env_cmd = ns["npm_env"](cache_dir).replace(
        "npm_config_prefer_offline=true", "npm_config_offline=true"
    )
    started = time.perf_counter()
    r = ns["sh"](
        f"{env_cmd} /usr/local/bin/npm install --prefix {prefix} --no-audit --no-fund {pkg}",
        timeout=900,
    )
    elapsed = (time.perf_counter() - started) * 1000.0
    return {
        "rc": r.returncode,
        "ms": round(elapsed, 1),
        "offline_ok": r.returncode == 0,
        "stderr_tail": (r.stderr or "").strip()[-200:],
    }


def _default_load(ns: dict, state_dir: Path, rounds: int = 2) -> dict:
    """跑模板自带的 ``run_executor_units``（基线/改动分支都存在这个入口）。

    同一份代码路径，量的是“租约上 default profile 装载”的端到端耗时：
    第一轮冷装载，后续轮带本单元缓存。
    """
    samples = []
    rows = []
    for _ in range(rounds):
        started = time.perf_counter()
        result = ns["run_executor_units"]("22.23.5")
        samples.append(round((time.perf_counter() - started) * 1000.0, 1))
        rows.append({r["name"]: (r["status"], r.get("detail", "")[:40], r.get("cache"))
                     for r in result.get("units", [])})
    state = json.loads((state_dir / "state.json").read_text())
    return {
        "rounds": samples,
        "units_per_round": rows,
        "cache": state.get("cache"),
        "state_bytes": (state_dir / "state.json").stat().st_size,
    }


def _legacy_pi(ns: dict, rounds: int = 3) -> dict:
    """单独量 pi 单元的物质化耗时（`install_pi` 兼容入口）。

    基线/改动分支都有这个入口、都收字符串 node 版本，可做真正的前后对比；
    不进 loader，不写 state。
    """
    samples = []
    results = []
    for _ in range(rounds):
        started = time.perf_counter()
        results.append(ns["install_pi"]("22.23.5"))
        samples.append(round((time.perf_counter() - started) * 1000.0, 1))
    env = ns.get("npm_env")
    return {"results": results, "rounds": samples, "npm_env": env("") if env else ""}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=("render", "legacy-pi", "default-load", "all"),
                    default="all")
    ap.add_argument("--rounds", type=int, default=7)
    ap.add_argument("--work", default="/tmp/lane-units-cache-p5/bench")
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    work = Path(args.work)
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True, exist_ok=True)

    report: dict = {
        "mode": args.mode,
        "repo": str(ROOT),
        "head": os.popen(f"git -C {ROOT} rev-parse --short HEAD").read().strip(),
        "render_lease_default": _render_time(el.LeaseConfig(), "bench", args.rounds),
        "render_lease_artifacts_off": _render_time(
            el.LeaseConfig(artifacts_enabled=False), "bench", args.rounds
        ),
    }
    if args.mode in ("default-load", "all"):
        lease_d = work / "default-load"
        start_d = lease_d / ".executor"
        start_d.mkdir(parents=True)
        os.environ.pop("EXECUTOR_NPM_CACHE", None)
        ns_d = _bootstrap_unit_ns(start_d, artifacts=False)
        report["default_load"] = _default_load(ns_d, start_d)

    if args.mode in ("legacy-pi", "all"):
        spin = work / "legacy-pi"
        spin.mkdir(parents=True, exist_ok=True)
        ns_pi = _bootstrap_unit_ns(spin / ".executor", artifacts=False)
        report["legacy_pi"] = _legacy_pi(ns_pi)

    if args.mode != "all":
        print(json.dumps(report, indent=2, sort_keys=True))
        if args.out:
            Path(args.out).write_text(json.dumps(report, indent=2, sort_keys=True) + "\n")
        return 0

    # ── loader 冷/热装载（真 installers，但只装 mcp profile；artifact 关掉）──
    shared_cache = work / "shared-npm"
    os.environ["EXECUTOR_NPM_CACHE"] = str(shared_cache)

    lease_a = work / "lease-a"
    start_a = lease_a / ".executor"
    start_a.mkdir(parents=True)
    ns = _bootstrap_unit_ns(start_a)
    cold = _load(ns, start_a, "mcp")
    warm = _load(ns, start_a, "mcp")

    # ── 跨租约：全新 state 目录、共用 npm cache ─────────────────────────────
    lease_b = work / "lease-b"
    start_b = lease_b / ".executor"
    start_b.mkdir(parents=True)
    ns_b = _bootstrap_unit_ns(start_b)
    cross = _load(ns_b, start_b, "mcp")

    # ── 换配置 → 换键，但旧 cache 仍可能命中 ───────────────────────────────
    cfg = ns_b["ExecutorLoader"](
        ns_b["EXECUTOR_CONFIG"], config_dir=str(start_b), manifests=ns_b["EXECUTOR_MANIFESTS"]
    )
    key_before = cfg.cache_key("mcp", ("artifacts",))
    units = cfg.resolve(cfg.select("mcp"), ("artifacts",))
    bumped = [dict(u) for u in units]
    for u in bumped:
        if u.get("kind") == "mcp":
            u["version"] = "2.4.4"
    key_after = ex.unit_cache_key(cfg.select("mcp"), bumped)

    # ── 离线复用：同 cache 装到全新 prefix ─────────────────────────────────
    offline = _offline_reuse(
        ns_b, str(shared_cache), "@modelcontextprotocol/server-filesystem@2.4.3"
    )

    # ── skills：三级渐进披露的体积对比 ─────────────────────────────────────
    lease_s = work / "lease-skills"
    start_s = lease_s / ".executor"
    start_s.mkdir(parents=True)
    ns_s = _bootstrap_unit_ns(start_s)
    skills_load = _load(ns_s, start_s, "skills")
    index = ex.read_skill_index(start_s)
    cache_stats = json.loads(Path(warm["cache"]["stats_path"]).read_text())

    report.update({
        "npm_cache": str(shared_cache),
        "lease_a_cold": cold,
        "lease_a_warm": warm,
        "lease_b_cross_lease": cross,
        "cache_key": {"before": key_before, "after_version_bump": key_after,
                      "changed": key_before != key_after},
        "offline_reuse": offline,
        "skills": {
            "load": skills_load,
            "index": index,
            "startup_tokens": sum(e["estimated_tokens"] for e in index["skills"]),
            "full_body_tokens": sum(e["body_tokens"] for e in index["skills"]),
        },
        "cache_stats": cache_stats,
    })
    text = json.dumps(report, indent=2, sort_keys=True)
    print(text)
    if args.out:
        Path(args.out).write_text(text + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
