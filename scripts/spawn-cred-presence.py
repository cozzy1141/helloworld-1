#!/usr/bin/env python3
"""cred 五键 env presence-only 真行核法件（§1.1 spawn）。

只报键存在性，绝不读值、绝不打印值/长度/哈希：
- 默认模式只迭代 os.environ.keys() 取键名集合，不取任何 value。
- --present 只接受键名清单（外部 presence 采集结果），不接受值。
判定与 spawn-credenv 口径一致：
  五键齐            -> injection_ok       (PASS, exit 0)
  五键全缺          -> injection_missing  (FAIL, exit 1) 未注入
  部分缺            -> injection_partial  (FAIL, exit 1) 接线 bug
  presence 未知     -> injection_unknown  (UNKNOWN, exit 3) 不填 0
用法（真 session 内核法）:
  python3 scripts/spawn-cred-presence.py            # 核本进程 env 五键
  python3 scripts/spawn-cred-presence.py --present BRIDGE_CRED_TOKEN,...  # 核外部键名清单
  python3 scripts/spawn-cred-presence.py --selftest
"""
import json
import os
import subprocess
import sys

KEYS = [
    "BRIDGE_CRED_TOKEN",
    "BRIDGE_CRED_ID",
    "BRIDGE_CRED_LANE",
    "BRIDGE_CRED_URL",
    "BRIDGE_CRED_LEASE",
]

EXIT = {"PASS": 0, "FAIL": 1, "UNKNOWN": 3}


def judge(present):
    """present: 键名集合，或 None 表示 presence 未知。只看键名，不看值。"""
    if present is None:
        return {
            "verdict": "UNKNOWN",
            "classification": "injection_unknown",
            "keys": {k: None for k in KEYS},
            "missing": None,
        }
    keys = {k: (k in present) for k in KEYS}
    missing = [k for k in KEYS if not keys[k]]
    if not missing:
        verdict, classification = "PASS", "injection_ok"
    elif len(missing) == len(KEYS):
        verdict, classification = "FAIL", "injection_missing"
    else:
        verdict, classification = "FAIL", "injection_partial"
    return {
        "verdict": verdict,
        "classification": classification,
        "keys": keys,
        "missing": missing,
    }


def selftest():
    cases = []

    def check(name, got, want_verdict, want_class):
        ok = got["verdict"] == want_verdict and got["classification"] == want_class
        cases.append((name, ok, got["verdict"], got["classification"]))
        return ok

    check("all_present", judge(set(KEYS)), "PASS", "injection_ok")
    check("none_present", judge(set()), "FAIL", "injection_missing")
    check("partial", judge({KEYS[0], KEYS[2]}), "FAIL", "injection_partial")
    check("unknown", judge(None), "UNKNOWN", "injection_unknown")
    # 无关键不充数：只有无关键 = 全缺
    check("unrelated_only", judge({"PATH", "HOME"}), "FAIL", "injection_missing")

    # 值泄漏守卫：子进程 env 带 sentinel 值，输出绝不能含 sentinel，
    # 且五键齐时判 PASS（证明只看键名、不需要读值）。
    sentinel = "SENTINEL-VALUE-MUST-NOT-LEAK-9f3a"
    env = {k: sentinel for k in KEYS}
    env["PATH"] = os.environ.get("PATH", "/usr/bin:/bin")
    p = subprocess.run(
        [sys.executable, os.path.abspath(__file__)],
        env=env, capture_output=True, text=True,
    )
    leak_ok = sentinel not in p.stdout and sentinel not in p.stderr
    cases.append(("no_value_leak", leak_ok and p.returncode == 0,
                  f"rc={p.returncode}", "leak" if not leak_ok else "clean"))

    # 子进程全缺：env 无五键 -> FAIL exit 1，输出只含键名
    p2 = subprocess.run(
        [sys.executable, os.path.abspath(__file__)],
        env={"PATH": env["PATH"]}, capture_output=True, text=True,
    )
    cases.append(("subproc_missing_exit1", p2.returncode == 1,
                  f"rc={p2.returncode}", "injection_missing"))

    all_ok = all(ok for _, ok, _, _ in cases)
    for name, ok, verdict, classification in cases:
        print(f"{'PASS' if ok else 'FAIL'} {name} verdict={verdict} class={classification}")
    print(f"SELFTEST {'PASS' if all_ok else 'FAIL'} {sum(ok for _, ok, _, _ in cases)}/{len(cases)}")
    return 0 if all_ok else 1


def main(argv):
    if "--selftest" in argv:
        return selftest()
    if "--present" in argv:
        i = argv.index("--present")
        if i + 1 >= len(argv):
            # 清单缺失 = presence 未知，不猜全缺
            result = judge(None)
        else:
            names = {n.strip() for n in argv[i + 1].split(",") if n.strip()}
            result = judge(names)
    else:
        # 只取键名集合，绝不取 value
        result = judge(set(os.environ.keys()))
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return EXIT[result["verdict"]]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
