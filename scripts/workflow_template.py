#!/usr/bin/env python3
"""workflow.yaml 声明式红绿蓝模板引擎 (reuse-1-workflow, clean-room 自写)。

声明式模板: name/version/stages(red->green->blue 强制顺序, 每 stage 可带
cmd/evidence)。解析为严格 YAML 子集 (stdlib only, 不依赖 PyYAML):
顶层键仅 name/version/stages, stages 支持块列表与内联列表, 中文别名
红/绿/蓝归一化。畸形输入一律 WorkflowError, 不静默接受。
迁移校验 check_migration: 同名、版本不降、新模板 validate 全过才放行。

CLI: workflow_template.py validate <file> | migrate <old> <new>
     rc0=通过, rc1=校验失败, rc2=解析/用法错误。
"""
from __future__ import annotations

import sys
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

MAX_BYTES = 65536
STAGE_ORDER = ("red", "green", "blue")
ALIASES = {"红": "red", "绿": "green", "蓝": "blue",
           "red": "red", "green": "green", "blue": "blue"}
TOP_KEYS = {"name", "version", "stages"}
STAGE_KEYS = {"name", "cmd", "evidence"}


class WorkflowError(ValueError):
    """声明式模板解析错误 (唯一对外异常类型)。"""


@dataclass
class Stage:
    name: str
    cmd: str = ""
    evidence: str = ""


@dataclass
class WorkflowTemplate:
    name: str = ""
    version: int = 0
    stages: list = field(default_factory=list)


def _scalar(v: str) -> str:
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        return v[1:-1]
    return v


def parse_workflow_yaml(text: str) -> WorkflowTemplate:
    if not isinstance(text, str) or not text.strip():
        raise WorkflowError("empty template")
    if len(text.encode("utf-8", "surrogatepass")) > MAX_BYTES:
        raise WorkflowError(f"template exceeds {MAX_BYTES} bytes")
    if any(ord(c) < 32 and c not in "\n\r" for c in text):
        raise WorkflowError("control characters not allowed")
    if "\t" in text:
        raise WorkflowError("tab indentation not allowed")

    tpl = WorkflowTemplate()
    seen: set = set()
    lines = text.splitlines()
    i = 0
    while i < len(lines):
        raw = lines[i]
        i += 1
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        if raw[0] == " ":
            raise WorkflowError(f"unexpected indent: {raw!r}")
        if ":" not in raw:
            raise WorkflowError(f"expected 'key: value': {raw!r}")
        key, _, val = raw.partition(":")
        key, val = key.strip(), val.strip()
        if key not in TOP_KEYS:
            raise WorkflowError(f"unknown top-level key: {key!r}")
        if key in seen:
            raise WorkflowError(f"duplicate key: {key}")
        seen.add(key)
        if key == "name":
            tpl.name = _scalar(val)
        elif key == "version":
            try:
                tpl.version = int(_scalar(val))
            except ValueError:
                raise WorkflowError(f"version not an integer: {val!r}") from None
        else:  # stages
            if val:
                tpl.stages = _parse_inline_stages(val)
            else:
                tpl.stages, i = _parse_block_stages(lines, i)
    return tpl


def _stage_name(raw: str) -> str:
    name = _scalar(raw)
    return ALIASES.get(name, name)


def _parse_inline_stages(val: str) -> list:
    if not (val.startswith("[") and val.endswith("]")):
        raise WorkflowError(f"stages must be a list: {val!r}")
    inner = val[1:-1].strip()
    if not inner:
        return []
    return [Stage(name=_stage_name(p)) for p in inner.split(",") if p.strip()]


def _parse_block_stages(lines: list, i: int):
    stages: list = []
    cur = None
    while i < len(lines):
        raw = lines[i]
        if not raw.strip() or raw.lstrip().startswith("#"):
            i += 1
            continue
        stripped = raw.lstrip(" ")
        indent = len(raw) - len(stripped)
        if indent == 0:
            break
        i += 1
        if stripped.startswith("- "):
            item = stripped[2:].strip()
            if ":" in item:
                k, _, v = item.partition(":")
                if k.strip() != "name":
                    raise WorkflowError(f"stage item must start with name: {item!r}")
                cur = Stage(name=_stage_name(v))
            else:
                cur = Stage(name=_stage_name(item))
            stages.append(cur)
        elif ":" in stripped and cur is not None:
            k, _, v = stripped.partition(":")
            k = k.strip()
            if k not in STAGE_KEYS or k == "name":
                raise WorkflowError(f"unknown stage key: {k!r}")
            setattr(cur, k, _scalar(v))
        else:
            raise WorkflowError(f"malformed stage line: {raw!r}")
    return stages, i


def validate_template(tpl: WorkflowTemplate) -> list:
    """红绿蓝强制顺序校验; 返回错误列表, 空=合法。永不抛异常。"""
    errors = []
    if not tpl.name:
        errors.append("name is required")
    if not isinstance(tpl.version, int) or tpl.version < 1:
        errors.append(f"version must be a positive integer, got {tpl.version!r}")
    names = [s.name for s in tpl.stages]
    counts = Counter(names)
    errors += [f"unknown stage: {n!r} (allowed: {list(STAGE_ORDER)})"
               for n in counts if n not in STAGE_ORDER]
    errors += [f"missing stage: {n}" for n in STAGE_ORDER if not counts[n]]
    errors += [f"duplicate stage: {n}" for n in STAGE_ORDER if counts[n] > 1]
    if names != list(STAGE_ORDER) and not errors:
        errors.append(f"stage order must be red->green->blue, got {names}")
    elif [n for n in names if n in STAGE_ORDER] != sorted(
            (n for n in names if n in STAGE_ORDER), key=STAGE_ORDER.index):
        errors.append(f"stage order must be red->green->blue, got {names}")
    return errors


def check_migration(old: WorkflowTemplate, new: WorkflowTemplate) -> list:
    """强制迁移校验: 同名、版本不降、新模板合法, 否则拒绝迁移。"""
    errors = [f"new template invalid: {e}" for e in validate_template(new)]
    if old.name != new.name:
        errors.append(f"template rename not allowed: {old.name!r} -> {new.name!r}")
    if new.version < old.version:
        errors.append(f"version downgrade not allowed: {old.version} -> {new.version}")
    return errors


def main(argv: list) -> int:
    try:
        if len(argv) == 3 and argv[1] == "validate":
            tpl = parse_workflow_yaml(Path(argv[2]).read_text(encoding="utf-8"))
            errors = validate_template(tpl)
        elif len(argv) == 4 and argv[1] == "migrate":
            old = parse_workflow_yaml(Path(argv[2]).read_text(encoding="utf-8"))
            new = parse_workflow_yaml(Path(argv[3]).read_text(encoding="utf-8"))
            errors = check_migration(old, new)
        else:
            print(__doc__)
            return 2
    except (WorkflowError, OSError) as e:
        print(f"ERROR {e}")
        return 2
    for e in errors:
        print(f"FAIL {e}")
    print("PASS" if not errors else f"FAIL {len(errors)} error(s)")
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
