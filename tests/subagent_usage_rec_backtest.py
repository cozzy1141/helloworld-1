#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P1 残项 D2 回测 · legacy `rec.usage` 采集补丁。

真跑 `scripts/patch_subagent_usage_rec.py`（基线 fixture → 临时产物），校验：
  1. 基线 `rec.usage=0`、补丁后恰 1 处赋值且 `node --check` 通过；
  2. 对已打补丁文件再打 → rc=2 拒绝（幂等以拒绝二次补丁表达）；
  3. 从产物中截出助手函数在 node vm 中执行：多消息求和 / billed 汇总 /
     无 usage 返回 undefined（不伪造零条目）——语义与
     `src/providers/subagentUsage.ts#sumPiUsageMessages` 一致。
退出码 0 = 全过。
"""
import json
import pathlib
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / "tests/fixtures/legacy-index/index-6b43af336f.js"
PATCH = ROOT / "scripts/patch_subagent_usage_rec.py"
BEGIN = "// __PI_SUB_USAGE_REC_BEGIN"
END = "// __PI_SUB_USAGE_REC_END"

failures = []


def check(name, ok, detail=""):
    print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" — {detail}" if detail and not ok else ""))
    if not ok:
        failures.append(name)


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def main() -> int:
    base = SRC.read_text(encoding="utf-8")
    check("baseline rec.usage absent", "rec.usage" not in base)
    check("baseline anchor unique", base.count("rec.compact = mode;") == 1)

    with tempfile.TemporaryDirectory() as td:
        out = pathlib.Path(td) / "out"
        r = run([sys.executable, str(PATCH), "--src", str(SRC), "--out", str(out)], cwd=str(ROOT))
        check("patch rc=0", r.returncode == 0, r.stderr[-500:])
        products = sorted(out.glob("index-*.js")) if out.exists() else []
        check("one product", len(products) == 1, f"{products}")
        if not products:
            return 1
        patched_path = products[0]
        text = patched_path.read_text(encoding="utf-8")
        check("rec.usage assignment exactly once", text.count("rec.usage = __piSubSumUsage(msgs);") == 1)
        check("helper present once", text.count("__piSubSumUsage") == 2)  # def + call site

        c = run(["node", "--check", str(patched_path)])
        check("node --check patched bundle", c.returncode == 0, c.stderr[-500:])

        r2 = run([sys.executable, str(PATCH), "--src", str(patched_path), "--out", str(out)], cwd=str(ROOT))
        check("re-patch refused rc=2", r2.returncode == 2, f"rc={r2.returncode} out={r2.stdout[-200:]} {r2.stderr[-200:]}")

        # Deterministic: rerun from baseline reproduces the identical product name.
        r3 = run([sys.executable, str(PATCH), "--src", str(SRC), "--out", str(out)], cwd=str(ROOT))
        check("rerun from baseline rc=0 deterministic", r3.returncode == 0 and len(list(out.glob("index-*.js"))) == 1)

        # Extract helper (between markers) and exercise it in node.
        try:
            helper = text[text.index(BEGIN): text.index(END) + len(END)]
        except ValueError:
            check("helper extractable between markers", False)
            return 1
        script = pathlib.Path(td) / "probe.mjs"
        script.write_text(
            helper
            + """
const billed = __piSubSumUsage([
  {usage:{input:1000,output:100,cacheRead:200,cacheWrite:0,cost:{total:0.002,totalFromProvider:true}}},
  {usage:{input:1500,output:200,cacheRead:0,cacheWrite:50,cost:{total:0.003,totalFromProvider:true}}},
  {role:"user",content:"go"},
]);
const estimate = __piSubSumUsage([{usage:{input:10,output:1,cost:0.005}},{usage:{input:5,cost:{totalCost:0.001}}}]);
const none = __piSubSumUsage([{role:"assistant",content:"x"}]);
console.log(JSON.stringify({billed, estimate, none: none === undefined ? "undefined" : none}));
""",
            encoding="utf-8",
        )
        n = run(["node", str(script)])
        check("helper probe rc=0", n.returncode == 0, n.stderr[-500:])
        try:
            got = json.loads(n.stdout.strip().splitlines()[-1])
        except Exception as e:  # noqa: BLE001
            check("helper probe output parses", False, str(e))
            return 1
        check(
            "billed sum keeps provider truth",
            got["billed"]["input"] == 2500 and got["billed"]["output"] == 300
            and got["billed"]["cacheRead"] == 200 and got["billed"]["cacheWrite"] == 50
            and got["billed"]["cost"] == {"total": 0.005, "totalFromProvider": True}
            and got["billed"]["meteredMessages"] == 2,
            str(got.get("billed")),
        )
        check(
            "estimate sum folds numeric + totalCost",
            got["estimate"]["input"] == 15 and abs(got["estimate"]["cost"] - 0.006) < 1e-12,
            str(got.get("estimate")),
        )
        check("no-usage returns undefined (never fabricated)", got["none"] == "undefined", str(got.get("none")))

    print(f"RESULT {'FAIL ' + str(failures) if failures else 'ALL PASS'}")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
