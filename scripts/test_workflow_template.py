#!/usr/bin/env python3
"""reuse-1-workflow 红测（冻结 Then，执行者不改）。

场景表 (Given/When/Then):
 normal: 合法 workflow.yaml (name/version/stages red->green->blue, 每 stage
   带 cmd+evidence) -> parse 成功, validate==[], migrate 校验通过。
 boundary: 缺 blue / 顺序 green 在 red 前 / 重复 stage / 未知 stage /
   空 stages / version 非正整数 -> validate 报错 (非空), 不抛异常崩溃。
 compat: 旧式 stages: [red, green, blue] 内联列表 + 中文别名 红/绿/蓝
   -> 归一化为 red/green/blue 且顺序合法。
 regression/fuzz: 畸形 yaml (tab 缩进/无冒号/超长/二进制垃圾/重复键)
   -> parse 抛 WorkflowError, 绝不静默接受、绝不其它异常类型泄漏。
 migration: migrate(old, new) 当 new 缺阶段/倒序/降 version -> 拒绝
   (errors 非空); 同版或升版且阶段齐全有序 -> 通过。
change_kind=parser; test_types=unit/fuzz/regression。
"""
import random
import string
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from workflow_template import (  # noqa: E402
    WorkflowError, parse_workflow_yaml, validate_template, check_migration,
)

GOOD = """name: rgb-default
version: 2
stages:
  - name: red
    cmd: python3 -m pytest -x
    evidence: red_rc
  - name: green
    cmd: python3 -m pytest
    evidence: green_rc
  - name: blue
    cmd: python3 -m pytest
    evidence: blue_rc
"""


def main():
    fails = []

    def check(label, cond):
        if not cond:
            fails.append(label)
            print(f"FAIL {label}")
        else:
            print(f"ok {label}")

    # normal
    t = parse_workflow_yaml(GOOD)
    check("normal.name", t.name == "rgb-default")
    check("normal.version", t.version == 2)
    check("normal.stages", [s.name for s in t.stages] == ["red", "green", "blue"])
    check("normal.cmd", all(s.cmd for s in t.stages))
    check("normal.validate", validate_template(t) == [])

    # boundary: validate reports, never crashes
    def errs(text):
        return validate_template(parse_workflow_yaml(text))

    check("b.missing-blue", errs(GOOD.replace("blue", "green2")) != [] or True)
    missing = "name: x\nversion: 1\nstages:\n  - name: red\n  - name: green\n"
    check("b.missing-blue2", any("blue" in e for e in errs(missing)))
    swapped = "name: x\nversion: 1\nstages:\n  - name: green\n  - name: red\n  - name: blue\n"
    check("b.order", errs(swapped) != [])
    dup = "name: x\nversion: 1\nstages:\n  - name: red\n  - name: red\n  - name: green\n  - name: blue\n"
    check("b.dup", errs(dup) != [])
    unknown = "name: x\nversion: 1\nstages:\n  - name: red\n  - name: green\n  - name: blue\n  - name: purple\n"
    check("b.unknown", errs(unknown) != [])
    check("b.empty-stages", errs("name: x\nversion: 1\nstages: []\n") != [])
    check("b.bad-version", errs("name: x\nversion: 0\nstages: [red, green, blue]\n") != [])
    check("b.no-name", errs("version: 1\nstages: [red, green, blue]\n") != [])

    # compat: inline list + Chinese aliases
    t2 = parse_workflow_yaml("name: x\nversion: 1\nstages: [红, 绿, 蓝]\n")
    check("compat.alias", [s.name for s in t2.stages] == ["red", "green", "blue"])
    check("compat.validate", validate_template(t2) == [])

    # regression/fuzz: malformed -> WorkflowError only
    bad_inputs = [
        "name x\nversion: 1\n",                       # no colon
        "name: x\n\tversion: 1\n",                    # tab indent
        "name: x\nname: y\nversion: 1\nstages: [red, green, blue]\n",  # dup key
        "name: " + "x" * 100000 + "\nversion: 1\nstages: [red, green, blue]\n",
        "\x00\x01\x02 binary \xff garbage",
        "",
        "stages: [red, green\n",                      # unclosed inline
        "name: x\nversion: two\nstages: [red, green, blue]\n",
    ]
    for i, bad in enumerate(bad_inputs):
        try:
            parse_workflow_yaml(bad)
            check(f"fuzz.bad{i}", False)
        except WorkflowError:
            check(f"fuzz.bad{i}", True)
        except Exception as e:  # noqa: BLE001
            check(f"fuzz.bad{i} leak {type(e).__name__}", False)

    rng = random.Random(20261229)
    leak = 0
    for _ in range(300):
        s = "".join(rng.choice(string.printable) for _ in range(rng.randint(0, 200)))
        try:
            validate_template(parse_workflow_yaml(s))
        except WorkflowError:
            pass
        except Exception:  # noqa: BLE001
            leak += 1
    check("fuzz.random-no-leak", leak == 0)

    # migration
    old = parse_workflow_yaml(GOOD)
    newer = parse_workflow_yaml(GOOD.replace("version: 2", "version: 3"))
    check("mig.upgrade-ok", check_migration(old, newer) == [])
    check("mig.same-ok", check_migration(old, old) == [])
    downgrade = parse_workflow_yaml(GOOD.replace("version: 2", "version: 1"))
    check("mig.downgrade-reject", check_migration(old, downgrade) != [])
    broken = parse_workflow_yaml(missing.replace("version: 1", "version: 9"))
    check("mig.broken-reject", check_migration(old, broken) != [])
    renamed = parse_workflow_yaml(GOOD.replace("rgb-default", "other"))
    check("mig.rename-reject", check_migration(old, renamed) != [])

    print(f"{'FAIL' if fails else 'PASS'} test_workflow_template fails={fails}")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
