#!/usr/bin/env python3
"""ci-merge-ingest-bridge D1/D2 影子对账入口 (keeper 影子接线).

口径 (2027-01-02 keeper 现判):
- ci.ok=True 且 head_sha == expected_head_sha 才绿, 其余红;
  workflow conclusion success 不算绿 (ci_ok UNKNOWN/null 传 None).
- 喂 CiMergeIngest.keeper_tick 与 keeper 现判逐项对账, 差分须 0.
- 回滚口径 = keeper ci_probe 为准不变.

样本来源 envelope 文件名口径:
  按 docs/session-actions.md, session artifact 名为 session-<row_id>,
  内含 envelope.json (见 .github/workflows/session.yml 上传 session-out/
  envelope.json); 即每个样本对应 session-<row_id>/envelope.json.
  下列样本表内嵌该来源口径, 字段取自各 envelope 的 ci_probe 记录:
  (row_id, head_sha, ci_ok, keeper_verdict).
"""
import hashlib
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from ci_merge_ingest import CiMergeIngest, CiObservation  # noqa: E402

ENVELOPE_FILENAME_CONVENTION = "session-<row_id>/envelope.json"

# (row_id, head_sha, ci_ok, keeper_verdict[, source_envelope])
# 真实 envelope 样本, 来源文件按上述 artifact 口径 session-<row_id>/envelope.json.
# UNKNOWN/null ci_ok 已归一为 None.
SAMPLE_TABLE = (
    ("dash-actions-single-field", "aa0d974e55a5", True, "green"),
    ("db-hub-bridge", "a04dedb0fa48", False, "red"),
    ("pipeline-gate-events-wire", "9321802824d9", None, "red"),
    ("gate-events-bridge-table", "0321c3f96de8", True, "green"),
    ("db-hub-data-api", "637488c907f0", None, "red"),
    ("provider-fallback", "a7c2db8ba1a9", True, "green"),
    ("pipeline-merge-queue", "0d65d3daeec4", True, "green"),
    ("ci-merge-ingest-bridge", "9b9ab8f8dcba", None, "red"),
)

SAMPLES = tuple({
    "row_id": row_id,
    "head_sha": head_sha,
    "ci_ok": ci_ok,
    "keeper_verdict": keeper_verdict,
    "source_envelope": "session-%s/envelope.json" % row_id,
} for row_id, head_sha, ci_ok, keeper_verdict in SAMPLE_TABLE)


def input_hash(row_id, head_sha):
    """input_hash = sha256(row_id + head_sha) 前 16 位."""
    return hashlib.sha256((row_id + head_sha).encode("utf-8")).hexdigest()[:16]


def build_observations():
    observations = []
    for sample in SAMPLES:
        row_id = sample["row_id"]
        head_sha = sample["head_sha"]
        ci_ok = sample["ci_ok"]
        if ci_ok is True:
            conclusion = "success"
        elif ci_ok is False:
            conclusion = "failure"
        else:
            conclusion = "unknown"
        observations.append(CiObservation(
            row_id=row_id,
            run_id="",  # envelope 记录未带 run_id 时留空, 对齐仅看 head_sha
            head_sha=head_sha,
            expected_head_sha=head_sha,
            ci_ok=ci_ok,
            workflow_conclusion=conclusion,
            keeper_verdict=sample["keeper_verdict"],
            input_hash=input_hash(row_id, head_sha),
            source="keeper",
        ))
    # 重复样本 1 一次 (同 input_hash) 验去重: 样本数仍 8, 差分 0.
    duplicate = observations[0]
    observations.append(CiObservation(
        row_id=duplicate.row_id,
        run_id=duplicate.run_id,
        head_sha=duplicate.head_sha,
        expected_head_sha=duplicate.expected_head_sha,
        ci_ok=duplicate.ci_ok,
        workflow_conclusion=duplicate.workflow_conclusion,
        keeper_verdict=duplicate.keeper_verdict,
        input_hash=duplicate.input_hash,
        source="keeper",
    ))
    return observations


def run_reconcile(min_samples=3):
    ing = CiMergeIngest()
    tick = ing.keeper_tick(build_observations())
    diffs = ing.shadow_compare()
    ready = ing.promote_ready(min_samples=min_samples)
    return ing, tick, diffs, ready


def main():
    ing, tick, compare, ready = run_reconcile(min_samples=3)
    samples = tick.get("sample_count")
    diff_count = tick.get("diff_count")
    ready_correct = ready is True
    ok = samples == 8 and diff_count == 0 and ready_correct

    print(ing.render_line())
    print("shadow_compare=%r" % (compare,))
    print("promote_ready(min_samples=3)=%r" % (ready,))
    if not ok:
        sys.stderr.write(
            "shadow reconcile failed: samples=%r diffs=%r "
            "promote_ready=%r (expected samples=8 diffs=0 promote_ready=True)\n"
            % (samples, diff_count, ready))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
