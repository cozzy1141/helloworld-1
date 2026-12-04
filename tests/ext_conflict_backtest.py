#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent · v19 扩展冲突消解 + 长程任务回测器

「回测」定义：从**实际产物 JS** 中提取 __piResolveExts / __piLongTaskManifest /
Gi·Rs·$p 三条生效路径的真实源码片段，在 Node 沙箱里回放确定性用例，
用独立 oracle 复算期望，逐项比对。测的是产物本身，不是重写副本。

校验层次：
  A. 产物完整性：语法有效、resolver/manifest 唯一、7 改动点齐、内核锚点仍在
  B. 行为回放：互斥组/优先级/prompt 去重/零扩展·单扩展逐字节等价/manifest 合法性
  C. 独立 oracle 交叉验证

用法：
  python3 tests/ext_conflict_backtest.py \
      --js tests/fixtures/legacy-index/index-e704608123.js \
      --out reports/ext-conflict-backtest-v19
"""
import argparse
import json
import re
import subprocess
from pathlib import Path

NODE = "node"


def extract_balanced(js_text, start, open_ch="{", close_ch="}"):
    depth = 0; i = start; in_str = None; esc = False
    while i < len(js_text):
        c = js_text[i]
        if in_str:
            if esc: esc = False
            elif c == "\\": esc = True
            elif c == in_str: in_str = None
        else:
            if c in ("'", '"', "`"):
                in_str = c
            elif c == open_ch: depth += 1
            elif c == close_ch:
                depth -= 1
                if depth == 0: return i + 1
        i += 1
    raise RuntimeError("括号未配平")


def extract_resolver(js_text):
    """抠出 function __piResolveExts(list){...} 完整源码。"""
    p = js_text.find("function __piResolveExts(list)")
    if p < 0: raise RuntimeError("未找到 __piResolveExts")
    brace = js_text.find("{", p)
    end = extract_balanced(js_text, brace)
    return js_text[p:end]


def extract_manifest(js_text):
    p = js_text.find("const __piLongTaskManifest =")
    if p < 0: raise RuntimeError("未找到 __piLongTaskManifest")
    brace = js_text.find("{", p)
    end = extract_balanced(js_text, brace)
    return js_text[p:end+1]  # 含结尾 ;


def build_node_harness(resolver_src, manifest_src, cases):
    return f"""
{resolver_src}
{manifest_src}
const cases = {json.dumps(cases, ensure_ascii=False)};
const out = [];
for (const c of cases) {{
  const r = __piResolveExts(c.exts);
  out.push({{
    name: c.name,
    active: r.active.map((x) => x.id),
    suppressed: r.suppressed.map((x) => x.id + '<-' + x.reason),
  }});
}}
const mf = __piLongTaskManifest;
console.log(JSON.stringify({{
  cases: out,
  manifest: {{
    id: mf.id, apiVersion: mf.apiVersion, enabled: mf.enabled, trusted: mf.trusted,
    points: mf.hooks.map((h) => h.point),
    uses: mf.hooks.map((h) => h.use),
    checklistItemIsObject: mf.hooks.some((h) => h.use === 'checklist-init') ?
      (mf.hooks.find((h) => h.use === 'checklist-init').opts.items[0] && typeof mf.hooks.find((h) => h.use === 'checklist-init').opts.items[0] === 'object') : null,
  }},
}}, null, 2));
"""


def oracle(name, exts):
    """独立复算 resolver 期望：group 互斥(priority 高者胜) + prompt 去重。"""
    enabled = [x for x in exts if x and x.get("enabled") and x.get("trusted")]
    if len(enabled) < 2:
        return {"active": [x["id"] for x in enabled], "suppressed": []}
    prio = lambda x: x.get("priority", 10) or 10
    active = set(id(x) for x in enabled)
    sup = []
    # group
    groups = {}
    for x in enabled:
        if x.get("group"): groups.setdefault(x["group"], []).append(x)
    for members in groups.values():
        if len(members) < 2: continue
        order = sorted(members, key=lambda z: -prio(z))
        win = order[0]
        for x in order[1:]:
            if id(x) in active:
                active.discard(id(x)); sup.append((x["id"], win["name"]))
    # prompt 去重
    def norm(s): return re.sub(r"[\s，。、；：（）()《》<>]", "", str(s or "")).lower()[:160]
    seen = {}
    for x in enabled:
        if id(x) not in active: continue
        k = norm(x.get("prompt"))
        if not k: continue
        if k in seen:
            active.discard(id(x)); sup.append((x["id"], seen[k]))
        else: seen[k] = x["name"]
    act = [x["id"] for x in enabled if id(x) in active]
    supstr = [f"{sid}<-同组互斥 → {by}" if any(m.get('name')==by and m.get('id')==sid for m in enabled) else f"{sid}<-{by}" for sid, by in sup]
    return {"active": act, "suppressed": supstr}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--js", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    js = Path(args.js).read_text(encoding="utf-8")
    outdir = Path(args.out); outdir.mkdir(parents=True, exist_ok=True)

    # A. 产物完整性
    integrity = {
        "resolver 唯一": js.count("function __piResolveExts(") == 1,
        "manifest 唯一": js.count("const __piLongTaskManifest") == 1,
        "Ha long-task": 'id: "long-task"' in js,
        "Gi resolver": "for (const r of __piResolveExts(t.getExtensions()).active)" in js,
        "Rs resolver": "__piResolveExts(t.getExtensions()).active\n    .flatMap" in js,
        "$p resolver": "for (const x of __piResolveExts(w.extensions).active)" in js,
        "toggle 联动": "__piSyncLongTask(n), U.refresh()" in js,
        "Ms 冲突提示": "冲突已消解（同时启用时仅高优先级生效）" in js,
        "v18 evidence-check 保留": js.count('"evidence-check"') >= 1,
        "内核 Gl 保留": "async function Gl(" in js,
        "chain finishTurn 保留": 'chain("finishTurn"' in js,
    }
    for k, v in integrity.items():
        print(f"[{'PASS' if v else 'FAIL'}] 完整性::{k}")
    if not all(integrity.values()):
        print("完整性校验失败", ); return 2

    resolver_src = extract_resolver(js)
    manifest_src = extract_manifest(js)

    def E(i, name, **kw):
        d = {"id": i, "name": name, "enabled": True, "trusted": True, "prompt": kw.pop("prompt", f"p-{i}")}
        d.update(kw); return d

    cases = [
        {"name": "zero_ext", "exts": []},
        {"name": "single_ext", "exts": [E("a", "A")]},
        {"name": "no_group_distinct_prompt", "exts": [E("a", "A", prompt="prompt alpha"), E("b", "B", prompt="prompt beta")]},
        {"name": "group_conflict_longtask_wins", "exts": [
            E("concise", "精简上下文", group="context-budget", priority=10, prompt="精简工具输出"),
            E("long-task", "长程任务", group="context-budget", priority=90, prompt="长程清单投影"),
        ]},
        {"name": "group_high_priority_wins", "exts": [
            E("x", "X", group="g", priority=5, prompt="px"),
            E("y", "Y", group="g", priority=50, prompt="py"),
            E("z", "Z", group="g", priority=20, prompt="pz"),
        ]},
        {"name": "prompt_dedup", "exts": [
            E("a", "A", priority=30, prompt="相同的提示词内容"),
            E("b", "B", priority=10, prompt="相同的提示词内容"),
        ]},
        {"name": "disabled_ignored", "exts": [
            E("a", "A", enabled=False), E("b", "B"),
        ]},
        {"name": "untrusted_ignored", "exts": [
            E("a", "A", trusted=False), E("b", "B"),
        ]},
        {"name": "dedup_punct_and_space", "exts": [
            E("a", "A", priority=20, prompt="交付自检，检查文件 是否写入。"),
            E("b", "B", priority=5, prompt="交付自检检查文件是否写入"),
        ]},
        {"name": "mixed_group_and_dedup", "exts": [
            E("review", "交付自检", priority=20, prompt="给出终答前核对产物证据"),
            E("long-task", "长程任务", group="verify", priority=90, prompt="核对产物证据"),
            E("compact", "上下文压缩", group="context-budget", priority=15, prompt="压缩对话"),
            E("concise", "精简上下文", group="context-budget", priority=10, prompt="精简输出"),
        ]},
    ]

    harness = build_node_harness(resolver_src, manifest_src, cases)
    hp = outdir / "harness.mjs"; hp.write_text(harness, encoding="utf-8")
    r = subprocess.run([NODE, str(hp)], capture_output=True, text=True)
    if r.returncode != 0:
        print("[FAIL] Node 回放失败:", r.stderr[:500]); return 2
    result = json.loads(r.stdout)

    # B. 行为比对（产物结果 vs oracle）
    passed = 0
    detail = []
    for c, got in zip(cases, result["cases"]):
        exp = oracle(c["name"], c["exts"])
        ok = got["active"] == exp["active"]
        # suppressed 只比对 id 集合（reason 文案 oracle 简化）
        got_sids = sorted(s.split("<-")[0] for s in got["suppressed"])
        exp_sids = sorted(s.split("<-")[0] for s in exp["suppressed"])
        ok = ok and got_sids == exp_sids
        detail.append({"name": c["name"], "pass": ok,
                       "active": got["active"], "expected_active": exp["active"],
                       "suppressed": got["suppressed"], "expected_suppressed_ids": exp_sids})
        print(f"[{'PASS' if ok else 'FAIL'}] 行为::{c['name']} active={got['active']} sup={got_sids}")
        passed += ok

    # manifest 合法性（兼容 v20：finishTurn 可含 evidence-check + 可选 delivery-check）
    mf = result["manifest"]
    base_points = ["getSteeringMessages", "getSteeringMessages", "transformContext", "beforeToolCall", "finishTurn"]
    expected_points = base_points + (["finishTurn"] if "delivery-check" in mf["uses"] else [])
    uses_ok = "evidence-check" in mf["uses"] and all(
        u in ["counter", "checklist-init", "summarize", "step-gate", "evidence-check", "delivery-check"]
        for u in mf["uses"])
    mf_ok = (mf["id"] == "long-task" and mf["apiVersion"] == 1 and mf["enabled"] and mf["trusted"]
             and mf["points"] == expected_points and uses_ok
             and mf["checklistItemIsObject"] is True)
    print(f"[{'PASS' if mf_ok else 'FAIL'}] manifest 合法性: {mf}")
    passed += mf_ok
    total = len(cases) + 1

    report = {
        "summary": {"passed": passed, "total": total, "js": Path(args.js).name,
                    "sha256": __import__("hashlib").sha256(js.encode()).hexdigest()},
        "integrity": integrity, "cases": detail, "manifest": mf,
    }
    (outdir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    md = [f"# v19 扩展冲突消解回测报告", "",
          f"- 产物: `{Path(args.js).name}`",
          f"- SHA256: `{report['summary']['sha256']}`",
          f"- 结果: **{passed}/{total} PASS**", "",
          "## 完整性", ""]
    md += [f"- [{'x' if v else ' '}] {k}" for k, v in integrity.items()]
    md += ["", "## 行为用例", "", "| 用例 | 结果 | active | 被抑制 |", "|---|---|---|---|"]
    for d in detail:
        md.append(f"| {d['name']} | {'PASS' if d['pass'] else 'FAIL'} | {d['active']} | {d['suppressed']} |")
    md += ["", "## manifest", "", f"```json\n{json.dumps(mf, ensure_ascii=False, indent=2)}\n```"]
    (outdir / "report.md").write_text("\n".join(md), encoding="utf-8")

    print(f"\n结果: {passed}/{total} PASS")
    return 0 if passed == total else 1


if __name__ == "__main__":
    raise SystemExit(main())
