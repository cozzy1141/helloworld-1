#!/usr/bin/env python3
"""Phase 1 离线 probe：用 bootstrap 内嵌的 loader 跑两遍默认 profile。

不联网、不装 npm、不写真实 /work/.executor；只验证：
* 默认 profile 只解析 pi + pi-acp-pkg（codex/claude/qoder/mcp/skill 不进单元）；
* 重跑走 cached，状态/marker 写入临时目录；
* loader 证据行含 bootstrap_fatal 单元与 profile。

真机 Colab probe 仍需在执行端跑同一份 bootstrap；本脚本给控制面可复核的离线证据。
"""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402


def _defs() -> dict:
    code = el.build_bootstrap(el.LeaseConfig(), "offline-probe-no-token")
    script = code.split("\nassert_cpu()\n", 1)[0]
    ns: dict = {"__name__": "executor_phase1_probe"}
    exec(compile(script, "<executor-phase1-probe>", "exec"), ns)  # noqa: S102
    return ns


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="executor-phase1-") as td:
        state_dir = Path(td) / ".executor"
        ns = _defs()
        ns["EXECUTOR_STATE_DIR"] = str(state_dir)

        calls: list[str] = []

        def fake_npm(unit, facts):
            calls.append(unit["name"])
            return "cached:1.8.0"

        def fake_artifact(unit):
            calls.append(unit.get("name", "?"))
            return "cached"

        ns["npm_installer"] = fake_npm
        ns["ensure_artifact"] = fake_artifact

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            first = ns["run_executor_units"]("22.23.4")
            t0 = time.monotonic()
            second = ns["run_executor_units"]("22.23.4")
            rerun_ms = round((time.monotonic() - t0) * 1000, 3)

        lines = out.getvalue().splitlines()
        evidence = [line for line in lines if line.startswith("__EXECUTOR_UNITS__")]
        units = {u["name"]: u for u in second["units"]}
        report = {
            "profile": second["profile"],
            "unit_names": sorted(units),
            "only_pi_and_pkg": sorted(units) == ["pi", "pi-acp-pkg"],
            "fatal": second["fatal"],
            "states": {name: row["status"] for name, row in units.items()},
            "marker_hit": {name: row["marker_hit"] for name, row in units.items()},
            "evidence_count": len(evidence),
            "rerun_ms": rerun_ms,
            "state_file": str(state_dir / "state.json"),
            "installer_calls": calls,
            "first_fatal": first["fatal"],
        }
        # 不输出证据行全文，避免和真实 bootstrap 日志里的 marker 混淆。
        assert report["only_pi_and_pkg"], report
        assert report["fatal"] == [] and report["first_fatal"] == [], report
        assert all(row is True for row in report["marker_hit"].values()), report
        assert report["evidence_count"] == 2, report
        assert (state_dir / "state.json").exists()
        print(json.dumps(report, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
