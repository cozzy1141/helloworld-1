#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""one-agent P1 残项 D2 · legacy 子代理运行器采集侧补丁（rec.usage）。

输入固定为 P0 基线 `index-6b43af336f.js`（fixtures 与 public/assets 两份逐字节相同）；
每处锚点唯一校验，重复执行拒绝（标记存在即退出）。不会改 public/index.html 的
live 引用（live 入口是 wave3 TS bundle；本补丁产物供 legacy 回测面与历史 bundle
链使用，与 `patch_p1_events_compat_usage.py` 同口径）。

改动（对应 reports/oa-pi18-p1-fix-20261205.md §2.4 与复验 D2）：
  1. 在 `async function __piSubRun(...)` 前插入 `__piSubSumUsage(msgs)` 助手——
     与 src/providers/subagentUsage.ts 的 `sumPiUsageMessages` 同语义：汇总子代理
     messages 上的 Pi usage，无 usage 返回 undefined（区分「没采到」与「采到 0」），
     任一子样本 `cost.totalFromProvider === true` 则整笔保持 billed。
  2. 在 `rec.compact = mode;` 之后补 `rec.usage = __piSubSumUsage(msgs);`
     （`msgs` 即 agent.state.messages 切片，在该点已就绪且在作用域内）。
     此后结果 `details.subagent.usage` 即被 `attachSubagentUsageRecorder` 落
     `subagent:<id>:<seq>` 账（id 缺失的 legacy 直返形状由记录器合成 legacy-sub-<seq>）。

用法：
  python3 scripts/patch_subagent_usage_rec.py \
      --src tests/fixtures/legacy-index/index-6b43af336f.js --out public/assets
"""
import argparse
import hashlib
import sys
from pathlib import Path

MARK = "__piSubSumUsage"
BEGIN = "// __PI_SUB_USAGE_REC_BEGIN: subagent usage collection (P1 residual D2)"
END = "// __PI_SUB_USAGE_REC_END"

HELPER = r'''
// __PI_SUB_USAGE_REC_BEGIN: subagent usage collection (P1 residual D2)
function __piSubSumUsage(msgs) {
  if (!Array.isArray(msgs)) return undefined;
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0, billed = false, metered = 0;
  const num = (x) => (Number.isFinite(x) && x >= 0 ? x : 0);
  for (const m of msgs) {
    const u = m && m.usage;
    if (!u || typeof u !== "object") continue;
    metered += 1;
    input += num(u.input); output += num(u.output);
    cacheRead += num(u.cacheRead); cacheWrite += num(u.cacheWrite);
    const c = u.cost;
    if (typeof c === "number") cost += num(c);
    else if (c && typeof c === "object") {
      const t = num(c.total) || num(c.totalCost);
      cost += t;
      if (c.totalFromProvider === true) billed = true;
    }
  }
  if (!metered) return undefined;
  return {
    input, output, cacheRead, cacheWrite,
    cost: billed ? { total: cost, totalFromProvider: true } : cost,
    meteredMessages: metered,
  };
}
// __PI_SUB_USAGE_REC_END
'''

ANCHOR_RUN = "async function __piSubRun(args, host, toolCtx, signal, onUpdate) {"
ANCHOR_REC = "rec.compact = mode;"


def sha10(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()[:10]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="tests/fixtures/legacy-index/index-6b43af336f.js")
    ap.add_argument("--out", default="public/assets")
    args = ap.parse_args()

    src = Path(args.src)
    out = Path(args.out)
    text = src.read_text(encoding="utf-8")
    if MARK in text or BEGIN in text:
        print("[FAIL] 输入已含 rec.usage 补丁，拒绝二次打补丁", file=sys.stderr)
        return 2

    for desc, needle in [("子代理运行器入口", ANCHOR_RUN), ("rec.compact 锚点", ANCHOR_REC)]:
        found = text.count(needle)
        if found != 1:
            print(f"[FAIL] 锚点 {desc}: 期望 1 命中，实际 {found}", file=sys.stderr)
            return 2

    patched = text.replace(ANCHOR_RUN, HELPER.strip() + "\n" + ANCHOR_RUN, 1)
    patched = patched.replace(
        ANCHOR_REC,
        ANCHOR_REC + "\n  rec.usage = __piSubSumUsage(msgs);",
        1,
    )

    post = {
        "助手标记": patched.count(BEGIN) == 1 and patched.count(END) == 1,
        "rec.usage 赋值": patched.count("rec.usage = __piSubSumUsage(msgs);") == 1,
        "运行器仍在": patched.count(ANCHOR_RUN) == 1,
        "P0 标记保留": "__piV49" in patched and "__piUsageLedgerV39" in patched,
    }
    for k, v in post.items():
        print(f"[{'POST-OK' if v else 'POST-FAIL'}] {k}")
    if not all(post.values()):
        print("后置校验失败", file=sys.stderr)
        return 2

    out.mkdir(parents=True, exist_ok=True)
    new_name = f"index-{sha10(patched.encode('utf-8'))}.js"
    (out / new_name).write_text(patched, encoding="utf-8")
    print(f"[OK] src={src.name} -> {new_name}")
    print(f"  bytes={len(patched.encode('utf-8'))} sha256={hashlib.sha256(patched.encode('utf-8')).hexdigest()}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
